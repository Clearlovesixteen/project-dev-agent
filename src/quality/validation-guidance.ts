import { repeatedStaleHint } from "./validation-changes.js";
import { validationNextStep, type ValidationStaleReason } from "./validation-freshness.js";
import type { ValidationRun } from "./validation-contracts.js";
import type { validationReview } from "./validation-review.js";

/** 事后只取运行记录能证明的事实，快照相同但已过期时不倒推任务变更。 */
export function reviewStaleReason(run: ValidationRun, snapshot: string, exact: boolean): ValidationStaleReason {
  if (!exact) return "check_invalid";
  if (run.stale_reason) return run.stale_reason;
  if (run.end_snapshot === null) return "unreadable";
  if (run.start_snapshot !== run.end_snapshot || run.end_snapshot !== snapshot) return "snapshot_changed";
  return "unknown";
}

type Review = Awaited<ReturnType<typeof validationReview>>;
type Recommendation = { action: string; tool?: string; message: string; details?: Record<string, unknown> };

/** 优先解决阻塞运行的前提。仅提供下一步，不发起命令，不改变关闭或发布条件。 */
export function validationGuidance(review: Review): Recommendation {
  if (review.state === "missing") return { action: "record_validation_plan", tool: "task_update",
    message: "当前任务没有可执行的验证计划，先保存 validation_plan。" };
  if ("truncated" in review && review.truncated) return { action: "inspect_validation_history",
    message: "运行目录的读取已截断。先核对历史和未结束记录，保留证据，不追加检查或删除历史。" };
  const checks = review.checks;
  if ("active_check_id" in review && review.active_check_id) return {
    action: "inspect_running_validation", details: { check_id: review.active_check_id },
    message: "存在未结束或未归档的运行。先核对当前任务的进程与记录，等待已有运行结束，勿并发重启或终止不明进程。" };
  if ("run_limit_reached" in review && review.run_limit_reached) return { action: "review_validation_limit",
    message: "已达任务运行上限，保留原任务和证据，核对未通过项并确认后续范围，不重复执行或删除记录。" };
  const target = checks.find(item => item.state === "plan_stale")
    ?? checks.find(item => item.state === "stale")
    ?? checks.find(item => item.state !== "passed" && item.state !== "not_run");
  // 没有仍存活的进程时，未结束的记录代表上次中断，单纯等待不会生成结果。
  if (target?.state === "unfinished") return { action: "recover_interrupted_validation", details: { check_id: target.id },
    message: "上次验证中断。确认写入已停止、计划仍有效后，仅重验中断项一次，保留原记录。同因再现时停止重跑。" };
  if (!target) return { action: "run_validation", tool: "terminal",
    message: "待相关写入结束后，只运行当前计划中缺失的检查，保留仍有效的结果。", details: {
      check_ids: checks.filter(item => item.state === "not_run").map(item => item.id) } };
  const details = { check_id: target.id, state: target.state, ...(target.run_id ? { run_id: target.run_id } : {}) };
  if (target.state === "plan_stale") return { action: "repair_validation_plan", tool: "task_update", details,
    message: validationNextStep("check_invalid") };
  if (target.state === "stale" && target.repeat_of) return { action: "inspect_stale_validation",
    details: { ...details, repeat_of: target.repeat_of, retry_same_input: false }, message: repeatedStaleHint };
  if (target.state === "stale") return { action: "inspect_stale_validation", details,
    message: validationNextStep(target.stale_reason ?? "unknown") };
  return { action: "inspect_validation_result", details, message: target.state === "failed"
    ? "核对当前失败日志与复现条件，确认是否与目标有关。未定位原因前不要改代码或反复重跑。"
    : "先核对超时、启动条件或中断原因。环境未恢复前不重跑，不按业务缺陷改代码。" };
}
