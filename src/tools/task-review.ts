import { compactAcceptanceCoverage } from "../quality/acceptance-coverage.js";
import type { ToolResult } from "../domain/result.js";

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const rows = (value: unknown): Fields[] => Array.isArray(value) ? value.map(object) : [];
const pick = (value: unknown, keys: string[]) => {
  const record = object(value);
  return Object.fromEntries(keys.filter(key => record[key] !== undefined).map(key => [key, record[key]]));
};

/** 只缩减传输。保留可恢复步骤、真实运行 ID 和待核验场景，避免把完整任务及历史原文重复送给模型。 */
export function compactReview(result: ToolResult): ToolResult {
  const data = object(result.data);
  if (result.outcome === "error" || !data.task_id || data.mode === "resume") return result;
  const quality = object(data.quality), execution = object(quality.execution), checks = object(quality.business_checks);
  const coverage = compactAcceptanceCoverage(quality.acceptance_coverage);
  const strict = object(quality.strict_acceptance);
  const strictGaps = quality.strict_acceptance ? rows(strict.items).filter(item => item.state !== "checked") : undefined;
  const scenarios = rows(checks.scenarios), delta = object(quality.business_delta);
  const focus = scenarios.filter(item => item.adopted_rule && item.coverage !== "checked");
  return { ...result, data: {
    view: "compact", ...pick(data, ["task_id", "revision", "phase", "collaboration", "review_snapshot", "merge_recovery",
      "changed_paths", "unexpected_changes", "pending_items", "pending_acceptance", "unresolved_validations", "stale_evidence",
      "next_actions", "recovery_actions", "retry_same_input", "retry_state", "structurally_reviewed", "evaluation"]),
    blockers: rows(data.blockers).map(item => pick(item, ["code", "stage", "action", "tool", "details"])),
    ...(data.quality ? { quality: {
      ...(coverage ? { acceptance_coverage: coverage } : {}),
      ...(strictGaps ? { strict_acceptance: {
        ...pick(strict, ["version", "state", "total", "gap_count", "limitation"]),
        gaps: strictGaps.slice(0, 3), omitted_gaps: Math.max(0, strictGaps.length - 3),
      } } : {}),
      ...pick(quality, ["counterexample_review", "state", "index_state", "model_review_pending", "business_plan", "next_step", "message"]),
      ...Object.fromEntries(["implementation", "feedback", "business_assessment", "requirements", "reuse"].map(key =>
        [key, pick(quality[key], ["state", "required", "issues", "violations"])])),
      execution: { ...pick(execution, ["state", "required", "plan_version", "truncated", "active_check_id", "run_limit_reached", "reason"]),
        checks: rows(execution.checks).map(check => pick(check, ["id", "state", "run_id", "exit_code", "acceptance_ids",
          "stale_reason", "source_plan_version", "execution_reused", "business_binding_changed"])) },
      business_delta: { state: delta.state, items: rows(delta.items).map(item =>
        pick(item, ["id", "model_id", "rule_id", "state", "acceptance_ids", "recovery_pending"])) },
      ...(quality.business_checks ? { business_checks: {
        ...pick(checks, ["total", "pending_adopted_ids", "obsolete_acceptance_ids"]),
        checked_count: scenarios.filter(item => item.coverage === "checked").length,
        scenarios: focus, truncated: checks.truncated === true || focus.length < scenarios.length,
      } } : {}),
    } } : {}),
    details_request: { task_id: data.task_id, mode: "review", response_view: "full" },
  } };
}

/** 更新已经提交。后置核验失败或遇到新的修订时只要求重新读取，绝不提示重放写入。 */
export async function withUpdateReview(saved: ToolResult, check: (id: string) => Promise<ToolResult>): Promise<ToolResult> {
  const task = object(saved.data);
  if (saved.outcome !== "ok" || task.phase !== "active" || typeof task.id !== "string") return saved;
  let review: ToolResult;
  try {
    const result = await check(task.id), data = object(result.data);
    if (result.outcome === "error") review = result;
    else if (data.task_id !== task.id || data.revision !== task.revision || data.phase !== "active")
      review = { outcome: "incomplete", code: "REVIEW_REVISION_CHANGED", diagnostics: [
        { code: "REVIEW_REVISION_CHANGED", message: "保存后任务已变化，请重新读取最新修订。" }] };
    else review = compactReview(result);
  } catch {
    review = { outcome: "error", code: "UPDATE_REVIEW_UNAVAILABLE", diagnostics: [
      { code: "UPDATE_REVIEW_UNAVAILABLE", message: "核验暂时不可用，请单独调用 task_check。" }] };
  }
  const warning = !object(review.data).review_snapshot
    ? [{ code: review.code, message: "更新已保存，未取得本次修订的核验快照。请查看 review 并单独核对，勿重复更新。" }] : [];
  return { ...saved, data: { ...task, review }, diagnostics: [...saved.diagnostics, ...warning].slice(-100) };
}
