import { z } from "zod";
import { IdSchema, ReviewSnapshotSchema as Hash } from "../domain/common.js";
import type { WorktreeBinding } from "../git/index.js";
import { hasCode, ProjectFiles } from "../storage/project-files.js";
import { hash, requireEvidence } from "./evidence.js";
import { RepairIntent } from "./contracts.js";

// 每个任务只保留两次真实修改和至多一个在途预留。改计划、改会话都不创建另一份额度。
const Reservation = RepairIntent.extend({ event: Hash, round: z.union([z.literal(1), z.literal(2)]) });
const Ledger = z.object({
  schema_version: z.literal(1), task_id: IdSchema, worktree: Hash,
  completed: z.array(Reservation.extend({ after_snapshot: Hash })).max(2),
  pending: Reservation.optional(),
}).strict().refine(value => {
  const events = [...value.completed, ...(value.pending ? [value.pending] : [])];
  return events.length <= 2 && events.every((item, index) => item.round === index + 1 && item.task_id === value.task_id
    && item.before !== item.after) && new Set(events.map(item => item.event)).size === events.length
    && value.completed.every(item => item.after_snapshot !== item.snapshot);
});
export type Ledger = z.infer<typeof Ledger>;

export async function readLedger(binding: WorktreeBinding, task_id: string) {
  const files = new ProjectFiles(binding.root);
  const path = `.project-dev/local/repairs/${IdSchema.parse(task_id)}.json`;
  const worktree = hash(binding.repo_identity, binding.root);
  let raw: string | undefined;
  try { raw = await files.read(path); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
  const ledger = Ledger.parse(raw === undefined ? { schema_version: 1, task_id, worktree, completed: [] } : JSON.parse(raw));
  requireEvidence(ledger.task_id === task_id && ledger.worktree === worktree, "修复记录与任务或工作树不符，保留原件并核对。");
  // 只允许原任务锁内调用。原子发布还会比较之前读取到的原文，损坏或并发变化一律保留。
  return { ledger, async save() {
    const content = JSON.stringify(Ledger.parse(ledger));
    if (raw === undefined) await files.create(path, content);
    else await files.replace(path, content, raw);
  } };
}

export function summary(ledger: Ledger) {
  const used = ledger.completed.length, last = ledger.pending ?? ledger.completed.at(-1);
  const message = ledger.pending ? "在途预留缺少可信结果，暂停追加修复。核对原工具回执与实际变更，不能凭口述解锁。"
    : used >= 2 ? "已用完两轮。按原检查和场景复现，说明未通过行为及剩余风险，停止自动修改。"
    : used ? "先复测失败项，恢复后再核对所有必需项。同一场景无新证据时停止修改。" : "尚未记录实际修复。";
  return { state: ledger.pending ? "paused" : used >= 2 ? "exhausted" : "status",
    used, remaining: ledger.pending ? 0 : 2 - used, pending: !!ledger.pending,
    ...(last ? { check_id: last.check_id, run_id: last.run_id, scenario_id: last.scenario_id } : {}), message };
}

export function available(ledger: Ledger, intent: Pick<RepairIntent, "run_id" | "failure">) {
  requireEvidence(!ledger.pending && ledger.completed.length < 2, summary(ledger).message);
  requireEvidence(!ledger.completed.some(item => item.run_id === intent.run_id || item.failure === intent.failure),
    "原失败已经修复过，本次没有独立的新场景证据。停止自动修改，保留原场景和剩余风险。");
}
