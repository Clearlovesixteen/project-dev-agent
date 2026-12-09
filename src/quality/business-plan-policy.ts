import type { Task } from "../domain/task.js";
import type { WorktreeBinding } from "../git/index.js";
import { loadWorktreeModels } from "../project-knowledge/worktree-models.js";
import { enhancedBusinessDelta } from "./business-delta-contracts.js";
import { activeBusinessDeltas } from "./business-plan-targets.js";

/** 开工、写前检查和验收采用同一判断。已声明变更而尚无草案时先安排计划；
 * 已明确属于旧版非语义规则的草案仍沿用原有验收流程。 */
export function declaredBusinessPlanRequired(task: Partial<Task>): boolean {
  if (task.workspace_baseline?.merge_recovery) return false;
  const deltas = activeBusinessDeltas(task);
  return !!task.business_model_policy || !!task.business_plans?.length || !!task.business_plan_recoveries?.length
    || (task.business_assessment?.state === "changed" && !deltas.length)
    || deltas.some(delta => enhancedBusinessDelta(delta.input) || !!(delta.before_rule && "semantics" in delta.before_rule && delta.before_rule.semantics));
}

/** 普通任务走本地快速路径；只有显式引用既有规则的验收才读取模型。 */
export async function businessPlanRequired(binding: WorktreeBinding, task: Task): Promise<boolean> {
  if (declaredBusinessPlanRequired(task)) return true;
  if (task.workspace_baseline?.merge_recovery || !task.acceptance_criteria.some(item => item.business_check)) return false;
  const view = await loadWorktreeModels(binding);
  return task.acceptance_criteria.some(({ business_check: ref }) => ref && [...view.models, ...view.reviewCandidates].some(model =>
    model.id === ref.model_id && model.schema_version === 3 && model.rules.some(rule => rule.id === ref.rule_id && !!rule.semantics)));
}
