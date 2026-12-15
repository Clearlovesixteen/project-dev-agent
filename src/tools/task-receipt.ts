import type { ToolResult } from "../domain/result.js";
import type { Task } from "../domain/task.js";
import { declaredBusinessPlanRequired } from "../quality/business-plan-policy.js";
import { recoveryReference } from "../quality/business-recovery-contracts.js";

/** 保存成功后给 Codex 小回执。原始任务、诊断、权限判断与验收数据仍由领域服务维护。 */
export function compactTaskReceipt(result: ToolResult, submittedBusinessPlan = false): ToolResult {
  if (result.outcome !== "ok" || !result.data || typeof result.data !== "object") return result;
  const task = result.data as Partial<Task> & { closure_receipt_v1?: Record<string, unknown>; review?: ToolResult };
  if (typeof task.id !== "string" || typeof task.revision !== "number" || !task.phase) return result;
  return { ...result, data: {
    view: "compact", id: task.id, revision: task.revision, phase: task.phase,
    requirement_group_id: task.requirement_group_id,
    parallel_state: task.parallel_state,
    change_count: task.change_items?.length ?? 0,
    acceptance_count: task.acceptance_criteria?.length ?? 0,
    validation_plan_version: task.validation_plans?.at(-1)?.version,
    // 其他字段保存成功时，明确本轮是否登记业务计划，并给出实际保留的版本。
    business_plan_status: task.business_plans?.length ? (submittedBusinessPlan ? "saved" : "retained") : "not_recorded",
    business_plan_fingerprint: task.business_plans?.at(-1)?.fingerprint,
    ...(task.business_plan_recoveries?.length ? { last_business_plan_recovery: recoveryReference(task.business_plan_recoveries.at(-1)!) }
      : !task.business_plans?.length && declaredBusinessPlanRequired(task) ? { business_plan_next_step: "开工前登记业务计划；若已有本轮改动，按完整 task_check 的恢复步骤处理。" } : {}),
    // 仅在这次关闭事务已保存后展示真实检查结果，旧任务和普通更新均不推算。
    ...(task.closure_receipt_v1 ? { closure_receipt_v1: task.closure_receipt_v1 } : {}),
    ...(task.review ? { review: task.review } : {}),
    // 恢复与读取详情使用已有工具；成功回执本身不触发额外查询。
    details_request: { task_id: task.id, mode: "review" },
  } };
}
