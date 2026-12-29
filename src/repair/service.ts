import { randomUUID } from "node:crypto";
import type { Task } from "../domain/task.js";
import type { WorktreeBinding } from "../git/index.js";
import { loadConfig } from "../knowledge/config.js";
import { ProjectFiles } from "../storage/project-files.js";
import { TaskStore } from "../storage/task-store.js";
import { RuntimeSettings } from "../runtime/config.js";
import { PluginSettings } from "../plugin-settings.js";
import { currentInteraction, type InteractionContext } from "../workflow/interaction.js";
import { ParticipationStore } from "../workflow/participation.js";
import type { NativeHookInput } from "../hooks/contracts.js";
import { GuidedRepairRequest, GuidedRepairUpdate, type RepairIntent } from "./contracts.js";
import { Advice, hash, requireEvidence, verifyEvidence } from "./evidence.js";
import { available, readLedger, summary } from "./ledger.js";

const advice = (message: string) => ({ state: "advice", message });
const stamp = (id: string, revision: number, turn: string, request: GuidedRepairRequest) =>
  hash(id, revision, turn, GuidedRepairRequest.parse(request));
const mainOnly = "缺少可信的主会话、原生工具或本轮身份，仅给建议，不自动修改。";

/** 只在显式申请时签发一次性关联。工具参数里的 interaction 或角色标签本身不能证明宿主身份。 */
export async function linkRepairRequest(input: NativeHookInput, args: Record<string, unknown>, actor: InteractionContext, home: string) {
  if (!input.tool_use_id || input.agent_id !== "main" || !input.turn_id || typeof args.project !== "string"
    || typeof args.task_id !== "string" || typeof args.expected_revision !== "number") return;
  const request = GuidedRepairUpdate.parse(args.guided_repair);
  const binding = await new PluginSettings(home).bind(args.project);
  const { config } = await loadConfig(new ProjectFiles(binding.root));
  if (config.assistance?.guided_repair !== true || (await new RuntimeSettings(home).status(binding.root, false)).mode !== "auto") return;
  const operation_id = randomUUID();
  const fingerprint = stamp(args.task_id, args.expected_revision, input.turn_id,
    request.action === "cancel" ? request : { ...request, expected_revision: args.expected_revision });
  await new ParticipationStore(home).change(binding.root, actor, binding.branch, state => {
    // 锁内检查旧状态再签发。未续接或错误任务抛出后不落盘，不能刷新 last_turn。
    requireEvidence(state.task_id === args.task_id && state.last_turn === input.turn_id && state.phase === "active", mainOnly);
    state.repair_probe = { operation_id, request: fingerprint, issued: Date.now() };
  });
  return operation_id;
}

export function verifyOwner(task: Task, actor: InteractionContext | undefined): asserts actor is InteractionContext & { turn_id: string } {
  requireEvidence(actor?.actor_id === "main" && !!actor.turn_id && task.owner?.actor_id === "main"
    && task.owner.session_id === actor.session_id, mainOnly);
}

/** status 仅展示保存结果。prepare 只登记精确意图，尚未执行补丁，不占实际修复次数。 */
export async function guidedRepair(binding: WorktreeBinding, task: Task, request: GuidedRepairRequest, home?: string) {
  try {
    const files = new ProjectFiles(binding.root);
    if ((await loadConfig(files)).config.assistance?.guided_repair !== true)
      return advice("项目未启用辅助修复。请核对目标、复现条件和失败原因，保留原验证要求。");
    // 撤销只撤下参与状态中的意图。即使额度记录损坏也能恢复普通开发，绝不重建账本。
    if (request.action === "status") return summary((await readLedger(binding, task.id)).ledger);
    const actor = currentInteraction();
    verifyOwner(task, actor);
    const store = new ParticipationStore(home);
    const state = await store.read(binding.root, actor, binding.branch);
    const probe = state?.repair_probe;
    requireEvidence(probe && probe.operation_id === actor.operation_id && Date.now() - probe.issued < 60_000
      && probe.request === stamp(task.id, task.revision, actor.turn_id, request), mainOnly);
    let intent: RepairIntent | undefined, saved: ReturnType<typeof summary> | undefined;
    if (request.action === "prepare") {
      const { ledger } = await readLedger(binding, task.id);
      saved = summary(ledger);
      if (ledger.pending || ledger.completed.length >= 2) return saved;
      requireEvidence(state.context_ready && state.context_at && Date.now() - state.context_at <= 30 * 60_000
        && !state.pending_tools.length && state.failed_write_at === undefined && state.last_turn === actor.turn_id,
      state.failed_write_at !== undefined ? "写入失败后先用完整 task_check 核对当前改动。" : "请先核对本轮实施依据并等待在途写入结束。");
      const source = { revision: request.expected_revision, run_id: request.run_id, scenario_id: request.scenario_id };
      intent = { task_id: task.id, ...source, ...await verifyEvidence(binding, task, source, request, ledger.completed.at(-1)),
        turn: hash(actor.turn_id), issued: Date.now() };
      available(ledger, intent);
    }
    await new TaskStore(binding.root).inspectLocked(task.id, async current => {
      verifyOwner(current, actor);
      requireEvidence(current.phase === "active" && current.revision === task.revision, "任务已变化，请核对最新修订。");
      if (intent) available((await readLedger(binding, task.id)).ledger, intent);
      await store.change(binding.root, actor, binding.branch, next => {
        requireEvidence(next.task_id === task.id && next.last_turn === actor.turn_id && next.repair_probe?.operation_id === probe.operation_id, mainOnly);
        delete next.repair_probe;
        // 撤下意图不销毁原生在途回执，也不释放未核验的预留，普通写入仍可按原规则继续。
        if (!intent) { delete next.repair_intent; return; }
        requireEvidence(!next.pending_tools.length && next.failed_write_at === undefined && !next.repair_pending, "尚有在途或待核对的写入，暂停修复。");
        requireEvidence(!next.repair_intent || next.repair_intent.patch === intent.patch, "已有待执行意图，先撤下再申请。");
        next.repair_intent = intent;
      });
    });
    return intent ? { ...saved, state: "prepared", run_id: intent.run_id, check_id: intent.check_id, scenario_id: intent.scenario_id,
      message: "仅在本轮用 apply_patch 提交已核对的单文件整行替换，格式为一个 Update File 和一个 @@，不附上下文。未执行可用 cancel 撤下。先复测原失败项，再核对所有必需项。" }
      : { ...saved, state: "cancelled", message: "已撤下尚未执行的意图。已发生的修改、历史额度和未确认的预留均保留。" };
  } catch (error) {
    return advice(error instanceof Advice ? error.message : "修复资料不可读、已有并发操作或证据不足。保留原记录，暂停自动修改。");
  }
}
