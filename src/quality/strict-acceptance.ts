import { digest } from "../domain/digest.js";
import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import type { businessPlanReview } from "./business-plan-review.js";
import type { requirementReview } from "./requirement-review.js";
import type { ValidationRun } from "./validation-contracts.js";
import type { validationReview } from "./validation-review.js";

/**
 * 检查计划已包含验收定义，但忽略目录内的原型和 PRD 内容不在 Git 快照中。
 * 只给有自动化承诺的检查绑定实际来源、修订序号和业务场景。原文改回旧值也要重验，
 * 修改无关验收或补充审查者则不影响该检查。执行和关闭都只取已读取的当前任务。
 */
export function strictCheckFingerprints(task: Task) {
  const sources = new Map(task.requirement_sources?.map((source, index) =>
    [source.input.id, [index, source.fingerprint]]));
  const revisions = new Map<string, number>();
  task.acceptance_revisions?.forEach((revision, index) => {
    for (const item of revision.after) revisions.set(item.id, index);
  });
  const groups = new Map<string, string[]>();
  for (const item of task.acceptance_criteria) {
    const check = item.requirement_check, required = check?.required_evidence;
    if (!check || !required || required.kind === "manual") continue;
    const entries = groups.get(required.check_id) ?? [];
    entries.push(digest(JSON.stringify([item.id, item.description, check, item.business_check, item.business_delta_check,
      revisions.get(item.id), check.source_ids.map(id => sources.get(id))])));
    groups.set(required.check_id, entries);
  }
  const proofs = new Map<string, string>();
  for (const [id, entries] of groups)
    proofs.set(id, digest(JSON.stringify(["strict-run-v1", task.id, id, entries.sort()])));
  return proofs;
}

type Execution = Awaited<ReturnType<typeof validationReview>>;
type Business = Awaited<ReturnType<typeof businessPlanReview>>;
type Requirements = Awaited<ReturnType<typeof requirementReview>>;
const instructions = {
  check_required: "在 validation_plan 中用约定的 check_id 关联该验收。命名测试还须配置 behavior_report 和具体测试文件。",
  execution_required: "先处理 quality.execution 中未完成或失效的检查，保留现有运行记录，不能用文字补报通过。",
  run_limit_reached: "已达到任务运行上限。保留当前记录，核对尚未满足的验收并确认后续范围，勿重复运行或删除记录。",
  stale_run: "核对变更的验收定义、原文版本和业务绑定，待依据稳定后重新执行对应检查。",
  named_test_required: "核对业务计划中该验收与命名测试的映射、报告和指纹。已有实现缺少计划时按原任务事后复核条件处理。",
  manual_required: "实际对照当前原型和页面后，提交 manual 证据。复核已完成项时在 reviewed_ids 中列出该项。",
  review_required: "核对当前需求来源与业务规则，在当前快照完成该项验收。",
} as const;
type State = keyof typeof instructions | "checked";

/** 命名用例的唯一性、报告、快照、业务指纹和共享断言由本轮业务审查验证。此处仅认对应检查的同次运行。 */
function verifiedScenarios(task: Task, snapshot: string, business: Business) {
  const scenarios = new Map<string, Set<string>>();
  const add = (id: string, run: string) => {
    const runs = scenarios.get(id) ?? new Set<string>();
    runs.add(run);
    scenarios.set(id, runs);
  };
  const plan = task.business_plans?.at(-1), receipt = task.business_plan_recoveries?.at(-1);
  if (plan && "plan_fingerprint" in business && business.plan_fingerprint === plan.fingerprint
      && !business.issues.length && business.boundary.state === "checked") {
    // 同项所需的场景必须全部通过。其他验收的失败由原业务计划阻塞，不抹掉该项已有的成功。
    const incomplete = new Set<string>();
    for (const item of business.scenarios) {
      if (item.state === "passed" && item.run_id) add(item.acceptance_id, item.run_id);
      else incomplete.add(item.acceptance_id);
    }
    for (const id of incomplete) scenarios.delete(id);
  } else if (!plan && receipt && receipt.review_snapshot === snapshot && business.state === "checked"
      && business.recovery?.fingerprint === receipt.fingerprint) {
    for (const item of receipt.scenarios) add(item.acceptance_id, item.run_id);
  }
  return scenarios;
}

/** 与提示性的覆盖摘要独立。只有创建时明确约定的验收项参与正式关闭核验。 */
export function strictAcceptanceReview(task: Task, snapshot: string, execution: Execution, business: Business,
  requirements: Requirements, selected: ReadonlyMap<string, ValidationRun> | undefined, staleBusiness: string[] = []) {
  if (!task.strict_acceptance_fingerprint) return undefined;
  const checks = new Map(execution.checks.map(check => [check.id, { ...check, acceptance: new Set(check.acceptance_ids) }]));
  const expected = new Map(task.validation_plans?.at(-1)?.plan.checks.map(check => [check.id, check]));
  const current = new Set(requirements.items.filter(item => item.state === "checked").map(item => item.id));
  const stale = new Set(staleBusiness), proofs = strictCheckFingerprints(task);
  const verified = verifiedScenarios(task, snapshot, business);
  const items = [];
  for (const item of task.acceptance_criteria) {
    const required = item.requirement_check?.required_evidence;
    if (!required) continue;
    const check = required.kind !== "manual" ? checks.get(required.check_id) : undefined;
    const run = check?.run_id ? selected?.get(check.run_id) : undefined;
    const target = check && expected.get(check.id);
    const reviewed = item.status === "checked" && item.review_snapshot === snapshot && current.has(item.id)
      && !stale.has(item.id) && !!item.reviewed_by && item.evidence.length > 0;
    let state: State = "checked";
    if (required.kind === "manual") {
      if (!item.evidence.some(e => e.kind === "manual")) state = "manual_required";
    } else if (!check || !target || !check.acceptance.has(item.id)
        || required.kind === "named_test" && !target.behavior_report) {
      state = "check_required";
    } else if (("truncated" in execution && execution.truncated) || check.state !== "passed" || !check.run_id) {
      state = "execution_required";
    } else if (!run || run.id !== check.run_id || run.task_id !== task.id || run.repo_identity !== task.repo_identity
        || run.worktree_path !== task.worktree_path || run.check_id !== check.id || run.exit_code !== 0 || run.signal !== null
        || run.state !== "passed" || run.start_snapshot !== snapshot || run.end_snapshot !== snapshot
        || run.plan_version !== (check.source_plan_version ?? execution.plan_version) || check.business_binding_changed
        || !run.strict_evidence_fingerprint || run.strict_evidence_fingerprint !== proofs.get(check.id)) {
      state = "run_limit_reached" in execution && execution.run_limit_reached ? "run_limit_reached" : "stale_run";
    } else if (required.kind === "named_test" && (!run.behavior?.complete || run.behavior.adapter !== target.behavior_report
        || !verified.get(item.id)?.has(run.id))) {
      state = "named_test_required";
    }
    if (state === "checked" && !reviewed) state = "review_required";
    items.push({ acceptance_id: item.id, ...required, state, ...(check?.run_id ? { run_id: check.run_id } : {}) });
  }
  const gaps = items.filter(item => item.state !== "checked");
  return { version: 1, state: gaps.length ? "pending" : "checked", total: items.length, gap_count: gaps.length, items,
    limitation: "命名用例的通过记录只证明实际执行结果，断言含义仍须复核。人工视觉核验按记录单列。" } as const;
}

type Review = ReturnType<typeof strictAcceptanceReview>;
export function strictAcceptanceBlocker(review: Review) {
  if (!review || review.state === "checked") return;
  const gap = review.items.find(item => item.state !== "checked");
  return { code: "STRICT_ACCEPTANCE_REQUIRED", stage: "acceptance", action: "review_strict_acceptance",
    message: gap && gap.state !== "checked" ? instructions[gap.state] : "无法确定已承诺的证据状态，请重新核对原任务。",
    details: { ...gap, gap_count: review.gap_count } };
}

export function assertStrictAcceptance(review: Review) {
  const blocker = strictAcceptanceBlocker(review);
  if (blocker) throw new AppError(blocker.code, blocker.message, blocker.details);
}
