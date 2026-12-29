import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import type { WorktreeBinding } from "../git/index.js";
import { digest } from "../knowledge/document.js";
import { loadConfig } from "../knowledge/config.js";
import { ProjectFiles } from "../storage/project-files.js";
import { ModelEvidence } from "../understanding/model-evidence.js";
import { CodeBindingResolver } from "../understanding/code-bindings.js";
import { mapFiles } from "../understanding/store.js";
import { activeBusinessDeltas } from "./business-plan-targets.js";
import { businessDeltaReview, businessDeltaScenarios } from "./business-deltas.js";
import { assertRequirementReview } from "./requirement-review.js";
import { assertBusinessAcceptance } from "./review.js";
import { behaviorFiles } from "./behavior-execution.js";
import type { ValidationRun } from "./validation-contracts.js";
import { reviewRunReader } from "./validation-store.js";
import type { validationReview } from "./validation-review.js";
import { BusinessRecoveryRecord, type BusinessRecoveryInput } from "./business-recovery-contracts.js";
import { reviewRecoveryBoundary } from "./business-recovery-boundary.js";
import { claimPassedScenario } from "./business-recovery-tests.js";

type Execution = Awaited<ReturnType<typeof validationReview>>;
const hash = (value: unknown) => digest(JSON.stringify(value));
function pending(message: string, details: Record<string, unknown> = {}): never {
  throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", message, details);
}

/** 工作树接入前已有的改动已由 reviewSnapshot 排除。单独列出超出起始范围的实际差异供逐项复核。 */
export function additionalReviewPaths(task: Task, changed: string[]) {
  return task.scope_paths?.length ? changed.filter(path => !task.scope_paths!.some(root => path === root || path.startsWith(root + "/"))).sort() : [];
}

/** 原任务的草案指纹及需求来源必须仍有效。逐项核对规则对应的验收，而非取整套测试的退出码。 */
async function scenarioAcceptances(binding: WorktreeBinding, task: Task, snapshot: string) {
  const deltas = activeBusinessDeltas(task);
  const ids = new Set(task.acceptance_criteria.filter(item => item.business_check).map(item => item.id));
  const files = new ProjectFiles(binding.root), { config } = await loadConfig(files);
  const evidence = new ModelEvidence(files, config, new Map((await mapFiles(files)).map(item => [item.path, item])),
    binding.repo_identity, new Map([[task.id, task]]));
  const resolver = new CodeBindingResolver(files, config);
  for (const delta of deltas) {
    for (const source of delta.input.sources) if (await evidence.sourceState(source) !== "current")
      pending("业务草案的需求来源已变化，请核对原文并修订草案。", { delta_id: delta.input.id });
    const rule = delta.input.proposed_rule, before = delta.before_rule;
    const semantics = rule?.semantics ?? (!rule && before && "semantics" in before ? before.semantics : undefined);
    if (!semantics || !semantics.cases.some(item => item.expected === "allowed") || !semantics.cases.some(item => item.expected === "denied"))
      pending("规则需要覆盖允许及拒绝场景。", { delta_id: delta.input.id });
    if (!rule?.bindings?.length && !(before && "bindings" in before && before.bindings?.length))
      pending("请为业务草案补充可核验的实现绑定。", { delta_id: delta.input.id });
    for (const bound of rule?.bindings ?? []) if ((await resolver.resolve(bound)).resolution !== "resolved")
      pending("实现中的规则绑定需要唯一且可读取。", { delta_id: delta.input.id, binding_id: bound.id });
    for (const scenario of businessDeltaScenarios(delta)) {
      const matches = task.acceptance_criteria.filter(item => delta.input.acceptance_ids.includes(item.id)
        && item.business_delta_check?.delta_id === delta.input.id && item.business_delta_check.delta_fingerprint === delta.fingerprint
        && item.business_delta_check.scenario_id === scenario.business_delta_check.scenario_id);
      if (!matches.length) pending("草案场景缺少指向当前草案版本的验收项。", { delta_id: delta.input.id, scenario_id: scenario.business_delta_check.scenario_id });
      for (const item of matches) ids.add(item.id);
    }
  }
  if (!ids.size) pending("先在原任务登记业务规则、草案场景和对应验收项。");
  await assertBusinessAcceptance(binding, task, snapshot, true);
  const review = await businessDeltaReview(binding, task, snapshot);
  const conflicts = review.items.filter(item => item.state === "conflict");
  if (conflicts.length) pending("业务规则的当前版本与原草案冲突，先复核并追加草案修订。", { delta_ids: conflicts.map(item => item.id) });
  return ids;
}

/** 每个映射必须命中本任务、本工作树、当前快照上的唯一命名测试；不接受调用方填报的运行结果。 */
async function scenarioProofs(binding: WorktreeBinding, task: Task, snapshot: string, execution: Execution, input: BusinessRecoveryInput, required: Set<string>, selected?: ReadonlyMap<string, ValidationRun>) {
  const plan = task.validation_plans?.at(-1), files = new ProjectFiles(binding.root);
  const loadRun = reviewRunReader(files, task.id, selected);
  const seen = new Set<string>(), tests = new Map<string, Set<number | undefined>>(), proofs = [];
  for (const scenario of input.scenarios) {
    const { acceptance_id, test_file, test_name, check_id } = scenario;
    const check = plan?.plan.checks.find(item => item.id === check_id);
    const runId = execution.checks.find(item => item.id === check_id && item.state === "passed")?.run_id;
    if (!required.has(acceptance_id) || seen.has(acceptance_id) || !runId || !check?.behavior_report
      || !check.acceptance_ids.includes(acceptance_id) || !behaviorFiles(check).includes(test_file))
      pending("每个业务场景须关联已通过的命名检查，检查计划应包含对应验收项和测试文件。", { acceptance_id, check_id });
    seen.add(acceptance_id);
    const run = await loadRun(runId);
    if (run.task_id !== task.id || run.repo_identity !== binding.repo_identity || run.worktree_path !== binding.root || run.id !== runId
      || run.check_id !== check_id || run.state !== "passed" || run.start_snapshot !== snapshot || run.end_snapshot !== snapshot
      || !run.behavior || run.behavior.adapter !== check.behavior_report)
      pending("指定测试缺少当前快照的有效运行记录。", { acceptance_id, check_id, test_file, test_name });
    claimPassedScenario(run.behavior, scenario, tests);
    proofs.push({ ...scenario, run_id: runId });
  }
  const missing = [...required].filter(id => !seen.has(id));
  if (missing.length) pending("还有业务场景缺少真实测试映射。", { acceptance_ids: missing });
  return proofs.sort((a, b) => a.acceptance_id.localeCompare(b.acceptance_id));
}

/** 事后复核只证明原任务当前差异、来源与验收。它不会产生写权限，也不会补写开工计划。 */
export async function verifyBusinessRecovery(binding: WorktreeBinding, task: Task, snapshot: string, changed: string[],
  execution: Execution, input: BusinessRecoveryInput, previous?: BusinessRecoveryRecord, selected?: ReadonlyMap<string, ValidationRun>) {
  if (task.business_plans?.length || !changed.length || task.workspace_baseline?.merge_recovery)
    throw new AppError("BUSINESS_RECOVERY_NOT_APPLICABLE", "事后复核用于原工作树已有实现差异且首次计划缺失的开发任务。");
  if (execution.state !== "checked" || !execution.checks.length) pending("先在当前快照通过保存的验证计划。");
  const missing = task.acceptance_criteria.filter(item => item.status !== "checked" || item.review_snapshot !== snapshot || !item.evidence.length);
  if (missing.length) pending("先在当前快照核对原任务的验收项。", { acceptance_ids: missing.map(item => item.id) });
  const reviewed = new Set(task.change_items.filter(item => item.action === "modify" && item.status === "checked"
    && item.review_snapshot === snapshot && item.evidence.length).map(item => item.target_path));
  const unchecked = changed.filter(path => !reviewed.has(path));
  if (unchecked.length) pending("实际改动须逐项在原任务中完成审查。", { paths: unchecked });
  const additional = additionalReviewPaths(task, changed);
  if (JSON.stringify([...input.additional_paths].sort()) !== JSON.stringify(additional))
    pending("逐项核对接入范围以外的已改文件，用 additional_paths 确认这些已审查的差异。", { additional_paths: additional });
  const boundary = await reviewRecoveryBoundary(binding, task, changed);
  const supporting = [...input.supporting_edits].sort((a, b) => a.path.localeCompare(b.path));
  const acceptedIds = new Set(task.acceptance_criteria.map(item => item.id));
  if (supporting.length !== boundary.supporting.length || supporting.some((edit, index) => {
    const actual = boundary.supporting[index];
    return !actual || edit.path !== actual.path || edit.before_fingerprint !== actual.before_fingerprint || edit.after_fingerprint !== actual.after_fingerprint
      || !reviewed.has(edit.path) || edit.acceptance_ids.some(id => !acceptedIds.has(id));
  })) pending("请阅读符号外的实际差异，逐项填写 supporting_edits 的两端指纹、理由及对应验收。", { supporting_edits_required: boundary.supporting });
  await assertRequirementReview(binding, task, boundary.verifiedBases);
  const scenarios = await scenarioProofs(binding, task, snapshot, execution, input, await scenarioAcceptances(binding, task, snapshot), selected);
  const evidence_fingerprint = hash([task.id, task.repo_identity, task.worktree_path, task.baseline_head, task.workspace_baseline?.snapshot,
    snapshot, changed, task.requirement_sources, task.business_assessment, task.acceptance_criteria, task.change_items,
    activeBusinessDeltas(task).map(delta => delta.fingerprint), execution.plan_version, execution.checks.map(item => [item.id, item.run_id]), scenarios, additional, supporting]);
  const body = { kind: "retrospective" as const, review_snapshot: snapshot, baseline_head: task.baseline_head,
    ...(task.workspace_baseline ? { workspace_baseline: task.workspace_baseline.snapshot } : {}), evidence_fingerprint, additional_paths: additional, supporting_edits: supporting, scenarios };
  const same = previous?.evidence_fingerprint === evidence_fingerprint;
  const stamp = { ...body, reviewed_at: same ? previous.reviewed_at : new Date().toISOString(), task_revision: same ? previous.task_revision : task.revision };
  return BusinessRecoveryRecord.parse({ ...stamp, fingerprint: hash(["business-recovery-v1", stamp]) });
}
