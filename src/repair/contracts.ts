import { z } from "zod";
import { IdSchema, RelativePathSchema, ReviewSnapshotSchema as Hash } from "../domain/common.js";

const line = z.string().min(1).max(500).regex(/^[^\r\n\0]*\S[^\r\n\0]*$/u);
const Cancel = z.object({ action: z.literal("cancel") }).strict();
const Prepare = z.object({
  action: z.literal("prepare"), run_id: IdSchema, scenario_id: IdSchema, path: RelativePathSchema,
  cause: z.string().trim().min(6).max(500), expected_result: z.string().trim().min(4).max(500),
  old_line: line, new_line: line,
}).strict();
export const GuidedRepairUpdate = z.discriminatedUnion("action", [Cancel, Prepare])
  .describe("仅供主会话单独请求。cancel 撤下未执行意图，prepare 核对已复现断言及待替换的唯一整行。仅 prepared 可进入原生补丁检查。");
export const GuidedRepairStatus = z.object({ action: z.literal("status") }).strict();
export const GuidedRepairRequest = z.discriminatedUnion("action", [
  GuidedRepairStatus, Cancel, Prepare.extend({ expected_revision: z.number().int().nonnegative() }),
]);
export type GuidedRepairRequest = z.infer<typeof GuidedRepairRequest>;
export type Change = Pick<Extract<GuidedRepairRequest, { action: "prepare" }>, "path" | "old_line" | "new_line">;

// 宿主的参与记录只保存摘要和关联 ID，不复制补丁、文件路径、失败日志或原因原文。
export const RepairProbe = z.object({
  operation_id: z.uuid(), request: Hash, issued: z.number().int(),
}).strict();
export const RepairIntent = z.object({
  task_id: IdSchema, revision: z.number().int().nonnegative(), check_id: IdSchema,
  run_id: IdSchema, scenario_id: IdSchema, evidence: Hash, failure: Hash, turn: Hash,
  patch: Hash, before: Hash, after: Hash, snapshot: Hash, issued: z.number().int(),
}).strict();
export type RepairIntent = z.infer<typeof RepairIntent>;
