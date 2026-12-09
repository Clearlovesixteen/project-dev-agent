import { z } from "zod";
import type { Task } from "../domain/task.js";
import { IdSchema, RelativePathSchema, ReviewSnapshotSchema } from "../domain/common.js";

/** 调用方只关联测试；执行结果、时间、快照和运行 ID 都由服务独立取得。 */
const Scenario = z.object({ acceptance_id: IdSchema, check_id: IdSchema, test_file: RelativePathSchema,
  test_name: z.string().trim().min(1).max(300), assertion_line: z.number().int().positive().optional() }).strict();
/** 关联导入等声明外的差异用两端内容指纹固定；理由和验收归属由当前任务的复核者填写。 */
const SupportingEdit = z.object({ path: RelativePathSchema, before_fingerprint: ReviewSnapshotSchema, after_fingerprint: ReviewSnapshotSchema,
  reason: z.string().trim().min(10).max(1000), acceptance_ids: z.array(IdSchema).min(1).max(20) }).strict();
export const BusinessRecoveryInput = z.object({ scenarios: z.array(Scenario).min(1).max(100),
  additional_paths: z.array(RelativePathSchema).max(500).default([]), supporting_edits: z.array(SupportingEdit).max(100).default([]) }).strict();
export type BusinessRecoveryInput = z.infer<typeof BusinessRecoveryInput>;
export const BusinessRecoveryRecord = z.object({
  kind: z.literal("retrospective"), reviewed_at: z.string().datetime({ offset: true }), review_snapshot: ReviewSnapshotSchema,
  baseline_head: z.string().nullable(), workspace_baseline: ReviewSnapshotSchema.optional(),
  task_revision: z.number().int().nonnegative(), evidence_fingerprint: ReviewSnapshotSchema, fingerprint: ReviewSnapshotSchema,
  additional_paths: z.array(RelativePathSchema).max(500),
  supporting_edits: z.array(SupportingEdit).max(100),
  scenarios: z.array(Scenario.extend({ run_id: IdSchema })).min(1).max(100),
}).strict();
export type BusinessRecoveryRecord = z.infer<typeof BusinessRecoveryRecord>;
/** 模型发布日志与关闭回执仅携带可指回原任务复核记录的摘要。 */
export const RecoveryReference = BusinessRecoveryRecord.pick({ kind: true, reviewed_at: true, fingerprint: true });
export function recoveryReference(record: BusinessRecoveryRecord) {
  return { kind: record.kind, reviewed_at: record.reviewed_at, fingerprint: record.fingerprint };
}

/** 关闭后的共享模型只认本次快照实际核验的草案。模型中的其余规则继续由完整覆盖检查把关。 */
export function recoveredDeltaRules(task: Task, snapshot: string) {
  const receipt = task.business_plan_recoveries?.at(-1);
  if (task.business_plans?.length || !receipt || receipt.review_snapshot !== snapshot) return [];
  const ids = new Set(receipt.scenarios.map(item => item.acceptance_id));
  const checked = new Set(task.acceptance_criteria.filter(item => ids.has(item.id) && item.status === "checked" && item.review_snapshot === snapshot)
    .map(item => item.business_delta_check?.delta_fingerprint));
  return (task.business_deltas ?? []).filter(delta => checked.has(delta.fingerprint)
    && !task.business_deltas?.some(other => other.input.supersedes_id === delta.input.id));
}
