import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import type { WorktreeBinding } from "../git/index.js";
import { ProjectFiles } from "../storage/project-files.js";
import { dependencyFingerprint, ruleFingerprint } from "../understanding/model-evidence.js";
import { loadWorktreeModels } from "../project-knowledge/worktree-models.js";
import { behaviorFiles } from "./behavior-execution.js";
import { businessBoundary } from "./business-boundary.js";
import { businessInputsCurrent, modificationScope, planFingerprint } from "./business-plan.js";
import type { BusinessPlanRecord } from "./business-plan-contracts.js";
import { activeBusinessDeltas, planRule, relatedPaths, ruleKey } from "./business-plan-targets.js";
import type { ValidationRun } from "./validation-contracts.js";
import { reviewRunReader } from "./validation-store.js";
import type { validationReview } from "./validation-review.js";
import { businessPlanRequired } from "./business-plan-policy.js";
import { additionalReviewPaths, verifyBusinessRecovery } from "./business-plan-recovery.js";
import { recoveryReference } from "./business-recovery-contracts.js";
import { reviewRecoveryBoundary } from "./business-recovery-boundary.js";

type Execution = Awaited<ReturnType<typeof validationReview>>;

/** 只接受当前计划和代码快照上，插件报告器记录的唯一命名测试通过。 */
async function behaviorReview(files: ProjectFiles, task: Task, record: BusinessPlanRecord, execution: Execution, snapshot: string, selected?: ReadonlyMap<string, ValidationRun>) {
  const plan = task.validation_plans?.at(-1);
  const loadRun = reviewRunReader(files, task.id, selected);
  const cases = [];
  for (const scenario of record.input.scenarios) {
    const check = plan?.plan.checks.find(item => item.id === scenario.check_id);
    const summary = execution.checks.find(item => item.id === scenario.check_id);
    let state = "missing_check";
    if (check?.behavior_report && check.acceptance_ids.includes(scenario.acceptance_id) && behaviorFiles(check).includes(scenario.test_file)) {
      state = summary?.state ?? "not_run";
      if (summary?.state === "passed" && summary.run_id) {
        const run = await loadRun(summary.run_id);
        const matches = run.behavior?.cases.filter(item => item.file === scenario.test_file && item.name === scenario.test_name) ?? [];
        // 运行结果即便可复用，也必须命中当前业务计划指纹和唯一命名测试。
        const current = run.plan_version === (summary.source_plan_version ?? plan?.version)
          && run.task_id === task.id && run.id === summary.run_id && run.check_id === check.id && run.start_snapshot === snapshot && run.end_snapshot === snapshot
          && run.state === "passed" && run.repo_identity === task.repo_identity && run.worktree_path === files.root;
        state = !current || !run.behavior?.complete || run.behavior.business_plan_fingerprint !== record.fingerprint ? "incomplete_report"
          : matches.length !== 1 ? matches.length ? "ambiguous_test" : "missing_test" : matches[0]!.state;
      }
    }
    cases.push({ id: scenario.id, acceptance_id: scenario.acceptance_id, test_file: scenario.test_file,
      test_name: scenario.test_name, state, ...(summary?.run_id ? { run_id: summary.run_id } : {}) });
  }
  return cases;
}

/** 查询中的已登记范围与最终验收使用相同的来源、规则修订和依赖检查。 */
export async function businessPlanIssues(binding: WorktreeBinding, task: Task, record: BusinessPlanRecord,
  knowledge: Awaited<ReturnType<typeof loadWorktreeModels>>["knowledge"],
  all: Awaited<ReturnType<typeof loadWorktreeModels>>["models"]) {
  const deltas = activeBusinessDeltas(task);
  const issues: string[] = [];
  const referencedModels = new Set(record.input.rules.map(rule => rule.model_id));
  const newModelIds = new Set(activeBusinessDeltas(task).filter(delta => !!delta.input.new_model).map(delta => delta.input.model_id));
  const existingModelIds = new Set([...referencedModels].filter(id => !newModelIds.has(id)));
  const relevantModules = knowledge.modules?.filter(item => existingModelIds.has(item.model_id)) ?? [];
  if (knowledge.state === "unavailable" || existingModelIds.size > 0 && (!relevantModules.length || relevantModules.some(item => item.state === "partial")))
    issues.push("project_knowledge_unavailable");
  const scope = modificationScope(record);
  const expectedPath = (path: string) => scope.has(path);
  const moduleReviews = relevantModules.filter(item => item.state !== "matched");
  if (moduleReviews.some(item => item.state === "ambiguous" || item.state === "partial" || !item.reasons.length
    || item.reasons.some(reason => !reason.startsWith("source_changed:") || !expectedPath(reason.slice("source_changed:".length)))))
    issues.push("project_model_review_required");
  if (existingModelIds.size && knowledge.state === "needs_review" && !knowledge.modules?.length)
    issues.push("project_model_review_required");
  const focusedRules = new Set(record.input.rules.map(rule => `${rule.model_id}/${rule.rule_id}`));
  const unplannedReviews = knowledge.rule_reviews?.items.filter(item => focusedRules.has(`${item.model_id}/${item.rule_id}`)
    && (!expectedPath(item.path) || ["configuration", "evidence_revision"].includes(item.kind))) ?? [];
  if (unplannedReviews.length)
    issues.push("project_model_rule_review_required");
  if (record.fingerprint !== planFingerprint(record)) issues.push("plan_corrupt");
  if (!await businessInputsCurrent(binding, task, record)) issues.push("input_changed");
  if (record.input.input_items.some(item => item.kind === "unresolved")) issues.push("unresolved_requirement");
  if (deltas.some(delta => !record.input.rules.some(ref => ref.delta_id === delta.input.id))) issues.push("delta_uncovered");
  const modeled = new Set(record.targets.flatMap(target => target.bindings.map(item => item.input.path)));
  if (relatedPaths(all, record.input.rules).some(path => !modeled.has(path) && !record.input.related_checks.some(item => item.path === path))) issues.push("relation_uncovered");
  for (const ref of record.input.rules) {
    try {
      const { rule, delta, current } = planRule(all, task, ref);
      const saved = record.targets.find(item => ruleKey(item) === ruleKey(ref));
      if (!saved || saved.rule_fingerprint !== ruleFingerprint(rule) || saved.delta_fingerprint !== delta?.fingerprint
        || !delta && current && saved.dependency_fingerprint !== dependencyFingerprint(current)) issues.push(`rule_changed:${ruleKey(ref)}`);
    } catch { issues.push(`rule_unavailable:${ruleKey(ref)}`); }
  }
  return issues;
}

/** 已验证的模型可以回写草案。范围、来源或真实行为不通过时，关闭和模型发布共用同一门槛。 */
export async function businessPlanReview(binding: WorktreeBinding, task: Task, snapshot: string, changed: string[], execution: Execution, selected?: ReadonlyMap<string, ValidationRun>) {
  const record = task.business_plans?.at(-1);
  if (!record) {
    if (!await businessPlanRequired(binding, task)) return { state: "not_applicable" as const, required: false };
    const recovered = task.business_plan_recoveries?.at(-1);
    const describeRecovery = async () => {
      const info = { mode: "retrospective" as const, additional_paths: additionalReviewPaths(task, changed) };
      try { return { ...info, supporting_edits_required: (await reviewRecoveryBoundary(binding, task, changed)).supporting }; }
      catch (error) { return { ...info, reason: error instanceof Error ? error.message : "请核对业务规则范围。", ...(error instanceof AppError ? error.data : {}) }; }
    };
    if (recovered) {
      // 每次发布、关闭都重新核对运行结果及来源，旧回执不能代表新快照或新规则。
      if (recovered.review_snapshot === snapshot) try {
        const verified = await verifyBusinessRecovery(binding, task, snapshot, changed, execution, {
          scenarios: recovered.scenarios.map(({ run_id, ...mapping }) => mapping), additional_paths: recovered.additional_paths, supporting_edits: recovered.supporting_edits,
        }, recovered, selected);
        if (verified.fingerprint === recovered.fingerprint) return { state: "checked" as const, required: true, recovery: recoveryReference(recovered) };
      } catch (error) {
        return { state: "missing" as const, required: true, recovery: { ...await describeRecovery(),
          ...(error instanceof AppError ? error.data : {}), reason: error instanceof Error ? error.message : "请重新核对原任务证据。" } };
      }
    }
    return { state: "missing" as const, required: true, ...(changed.length ? { recovery: await describeRecovery() } : {}) };
  }
  const files = new ProjectFiles(binding.root);
  const focusRules = new Set(record?.input.rules.map(rule => rule.model_id + "/" + rule.rule_id));
  const loaded = await loadWorktreeModels(binding, files, focusRules);
  const { knowledge } = loaded;
  const all = [...loaded.models, ...loaded.reviewCandidates];
  const issues = await businessPlanIssues(binding, task, record, knowledge, all);
  const boundary = await businessBoundary(binding, task, record, changed);
  const scenarios = await behaviorReview(files, task, record, execution, snapshot, selected);
  const passed = !issues.length && boundary.state === "checked" && scenarios.every(item => item.state === "passed");
  // 业务计划会主动修改部分依据；给出排障入口即可，实际门槛继续使用已有计划和命名测试。
  const pending = knowledge.rule_reviews;
  const relevant = pending?.items.filter(item => focusRules.has(item.model_id + "/" + item.rule_id)) ?? [];
  return { ...(pending ? { advisory: { rule_reviews: {
    current_task: relevant.map(({ review_id, model_id, rule_id, kind, path }) => ({ review_id, model_id, rule_id, kind, path })),
    remaining: pending.items.length + pending.omitted - relevant.length,
  } } } : {}), state: passed ? "checked" as const : "pending" as const, required: true, issues, boundary, scenarios,
    plan_fingerprint: record.fingerprint, input_items: record.input.input_items.map(({ id, kind, source_id, acceptance_ids }) => ({ id, kind, source_id, acceptance_ids })),
    limitation: "范围检查覆盖任务基线与已绑定代码位置。场景结果以当前快照上的命名测试为依据，断言是否完整仍需核对。" };
}

export function assertBusinessPlan(review: Awaited<ReturnType<typeof businessPlanReview>>) {
  if (!review.required || review.state === "checked") return;
  if (review.state === "missing" && review.recovery)
    throw new AppError("BUSINESS_PLAN_RECOVERY_REQUIRED", "原任务已有实现，读取 task_check 的当前快照，在 task_update 单独提交 business_plan_recovery。", { recovery: review.recovery });
  throw new AppError(review.state === "missing" ? "BUSINESS_PLAN_REQUIRED" : "BUSINESS_PLAN_INCOMPLETE",
    "先核对业务计划的原文、影响与修改范围，再执行关联的命名场景测试。详情见 task_check 的 quality.business_plan。");
}
