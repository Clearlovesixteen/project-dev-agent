import type { Task } from "../domain/task.js";
import { digest } from "../domain/digest.js";
import { assertBaseline, type WorktreeBinding } from "../git/index.js";
import { reviewSnapshot } from "../git/review-snapshot.js";
import type { NativeHookInput } from "../hooks/contracts.js";
import { toolArguments } from "../hooks/tool-policy.js";
import { loadConfig } from "../knowledge/config.js";
import { readValidationRun } from "../quality/validation-store.js";
import { ProjectFiles } from "../storage/project-files.js";
import { TaskStore } from "../storage/task-store.js";
import type { InteractionContext } from "../workflow/interaction.js";
import type { ParticipationStore } from "../workflow/participation.js";
import type { RepairIntent } from "./contracts.js";
import { Advice, hash, patchHash, requireEvidence, runGeneration, verifyEvidence } from "./evidence.js";
import { available, readLedger } from "./ledger.js";
import { verifyOwner } from "./service.js";

const unknown = "修复意图与宿主身份、补丁或回执不符。暂停自动修改，先核对原写入。";
function match(input: NativeHookInput, actor: InteractionContext, targets: readonly string[], intent: RepairIntent) {
  const args = toolArguments(input);
  const text = typeof input.tool_input === "string" ? input.tool_input : args?.patch ?? args?.command;
  requireEvidence(input.agent_id === "main" && input.session_id === actor.session_id && input.turn_id === actor.turn_id
    && intent.turn === hash(input.turn_id) && input.tool_use_id && input.tool_name === "apply_patch" && targets.length === 1
    && typeof text === "string" && !(args?.command && args.patch && args.command !== args.patch), unknown);
  const patch = /^\*\*\* Begin Patch\n\*\*\* Update File: ([^\r\n]+)\n@@\n-([^\r\n]+)\n\+([^\r\n]+)\n\*\*\* End Patch\n?$/.exec(text);
  requireEvidence(patch && patch[1] === targets[0], unknown);
  const change = { path: patch[1]!, old_line: patch[2]!, new_line: patch[3]! };
  requireEvidence(patchHash(change) === intent.patch, unknown);
  return { change, event: hash(intent.task_id, actor.session_id, actor.actor_id, input.turn_id, input.tool_use_id) };
}

export async function reserveRepair(input: NativeHookInput, binding: WorktreeBinding, actor: InteractionContext,
  targets: readonly string[], task: Task, intent: RepairIntent, store: ParticipationStore, basis: string | null) {
  try {
    const files = new ProjectFiles(binding.root);
    if ((await loadConfig(files)).config.assistance?.guided_repair !== true) return { disabled: true };
    verifyOwner(task, actor);
    const { change, event } = match(input, actor, targets, intent);
    requireEvidence(task.id === intent.task_id && Date.now() - intent.issued <= 300_000, "待修复意图已过期，请撤下并重新核对。");
    const before = (await readLedger(binding, task.id)).ledger;
    available(before, intent);
    const verified = await verifyEvidence(binding, task, intent, change, before.completed.at(-1));
    requireEvidence(verified.evidence === intent.evidence && verified.before === intent.before && verified.after === intent.after
      && verified.snapshot === intent.snapshot && verified.failure === intent.failure, "运行依据或文件已变化，请重新核对。");
    await new TaskStore(binding.root).inspectLocked(task.id, async current => {
      verifyOwner(current, actor);
      requireEvidence(current.revision === intent.revision && current.phase === "active"
        && current.parallel_state !== "scope_overlap_review", "任务或并行范围已经变化。");
      const { ledger, save } = await readLedger(binding, current.id);
      available(ledger, intent);
      const state = await store.read(binding.root, actor, binding.branch);
      requireEvidence(state?.repair_intent?.issued === intent.issued && state.repair_intent.patch === intent.patch
        && state.task_id === task.id && !state.pending_tools.length && state.failed_write_at === undefined && !state.completed_tools.includes(input.tool_use_id!)
        && !ledger.completed.some(item => item.event === event), "已有在途或重复工具调用，暂停自动修改。");
      // 锁内重读原运行，避免在锁外的来源和语法检查期间切换、删除或替换运行记录。
      const run = await readValidationRun(files, task.id, intent.run_id);
      requireEvidence(hash(run, await runGeneration(files, task.id)) === intent.evidence && ledger.completed.length === before.completed.length
        && digest(await files.read(change.path, 512_000)) === intent.before, "原运行或目标已变化。");
      ledger.pending = { ...intent, event, round: ledger.completed.length ? 2 : 1 };
      await save();
      // 仍在任务锁内登记配对事件，撤销、下一项申请和并发回执不能挤入两步之间。
      await store.change(binding.root, actor, binding.branch, next => {
        requireEvidence(next.repair_intent?.issued === intent.issued && !next.pending_tools.length && next.failed_write_at === undefined && !next.repair_pending, unknown);
        next.repair_pending = { tool: input.tool_use_id!, intent };
        next.guard_seen = true; next.basis_receipt = basis;
        next.pending_tools.push(input.tool_use_id!);
      });
    });
    return { disabled: false };
  } catch (error) {
    return { denied: error instanceof Advice ? error.message : "无法安全预留修复额度，暂停自动修改，保留已有记录。" };
  }
}

function succeeded(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (result.success === true || result.status === "success")
    && (result.exit_code === undefined || result.exit_code === 0);
}

/** 仅 PostToolUse 可以核销。缺回执时保留预留，恢复后仍可用相同宿主事件重试提交。 */
export async function finishRepair(input: NativeHookInput, binding: WorktreeBinding, actor: InteractionContext,
  targets: readonly string[], intent: RepairIntent, failed: boolean) {
  const { change, event } = match(input, actor, targets, intent);
  // 基线和快照放在锁外读取，避免大型工作树霸占任务写锁。锁内再核对修订、事件和实际内容。
  const tasks = new TaskStore(binding.root);
  const previous = await tasks.load(intent.task_id);
  verifyOwner(previous, actor);
  await assertBaseline(binding, previous);
  const after = await reviewSnapshot(binding, previous.baseline_head, previous.workspace_baseline);
  await tasks.inspectLocked(intent.task_id, async task => {
    verifyOwner(task, actor);
    const { ledger, save } = await readLedger(binding, task.id);
    if (ledger.completed.some(item => item.event === event && item.patch === intent.patch)) return;
    const pending = ledger.pending;
    requireEvidence(pending && pending.event === event && pending.patch === intent.patch && pending.run_id === intent.run_id
      && task.revision === pending.revision && task.phase === "active" && (failed || succeeded(input.tool_response)), unknown);
    requireEvidence(previous.revision === task.revision, unknown);
    const actual = digest(await new ProjectFiles(binding.root).read(change.path, 512_000));
    if (failed) {
      // 仅当宿主明确失败且文件与整个快照均未变化才释放预留。普通失败仍沿用原有待确认处理。
      requireEvidence(after.hash === pending.snapshot && actual === pending.before, unknown);
    } else {
      requireEvidence(after.hash !== pending.snapshot && actual === pending.after && actual !== pending.before, unknown);
      ledger.completed.push({ ...pending, after_snapshot: after.hash });
    }
    delete ledger.pending;
    await save();
  });
}
