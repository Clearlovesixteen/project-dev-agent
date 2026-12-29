import { z } from "zod";
import { RepairIntent, RepairProbe } from "../repair/contracts.js";
import { randomUUID } from "node:crypto";
import { RuntimeSettings, runtimeFiles } from "../runtime/config.js";
import { DiagnosticWriter } from "../observability/writer.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { hasCode } from "../storage/project-files.js";
import { interactionOwner, isTaskCollaborator, type InteractionContext } from "./interaction.js";
import { setTimeout as delay } from "node:timers/promises";
import { bindWorktree } from "../git/index.js";
import { implementationContextReady, isImplementationQuery } from "../context/implementation-status.js";
import { takeRefresh, RefreshProof } from "../context/refresh-input.js";

const ROOT = "project-dev-agent/participation";
const State = z.object({
  schema_version: z.literal(1), generation: z.uuid(), updated_at: z.number(),
  branch: z.string().nullable(), guard_seen: z.boolean(),
  context_id: z.string().regex(/^[a-f0-9]{64}$/).nullable(), context_at: z.number().nullable(),
  context_proof: RefreshProof.optional(), context_task: z.string().optional(),
  basis_receipt: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
  context_ready: z.boolean(), context_turn: z.string().nullable(), task_id: z.string().nullable(), phase: z.string().nullable(),
  write_calls: z.number().int().nonnegative(), checked_calls: z.number().int().nonnegative(),
  repair_probe: RepairProbe.optional(), repair_intent: RepairIntent.optional(),
  repair_pending: z.object({ tool: z.string().min(1).max(300), intent: RepairIntent }).strict().optional(),
  check_outcome: z.enum(["ok", "incomplete"]).nullable(),
  // 明确失败可能已经部分写入。只保留最近一次失败的时间，直到之后发起的真实快照审查完成。
  failed_write_at: z.number().int().nonnegative().optional(),
  pending_tools: z.array(z.string().max(300)).max(40), completed_tools: z.array(z.string().max(300)).max(40), last_turn: z.string().nullable(),
}).strict();
type ParticipationState = z.infer<typeof State>;

/** 只查看由插件产生的结果类型。纯详情和历史回看不会写参与记录，无须为归档再绑定一次。
 * 开发查询即使资料过期也要保留归档，用来撤下旧依据。未携带查询类型的旧版结果同样需要处理。
 */
export function needsParticipation(tool: string, data?: Record<string, unknown>): data is Record<string, unknown> {
  if (!data) return false;
  if (tool === "project_context") return isImplementationQuery(data);
  if (tool === "task_check" || tool === "task_open") return data.phase === "active";
  // 申请辅助修复（包括失败后建议）没有更新任务，不能借此获得本轮续接资格。
  return tool === "task_update" && !data.guided_repair;
}

/**
 * 本地运行状态与诊断开关分开：关闭上报仍保留修改前检查。
 * 路径使用项目/会话/执行者的 HMAC；不保存需求、源码、命令或真实路径。
 * 记录证明工具调用经过流程，不能证明模型理解或代码业务正确。
 */
export class ParticipationStore {
  private readonly home: string;
  private readonly diagnostics: DiagnosticWriter;
  private filesPromise?: Promise<Awaited<ReturnType<typeof runtimeFiles>>>;
  constructor(home?: string) {
    this.home = new RuntimeSettings(home).home;
    // 同一钩子内的 read/change 共用安装身份和用户目录解析，避免每次状态读写重复初始化诊断文件。
    this.diagnostics = new DiagnosticWriter(this.home);
  }
  private async files() {
    return this.filesPromise ??= runtimeFiles(this.home);
  }
  private async path(project: string, interaction: InteractionContext, branch: string | null) {
    const id = await this.diagnostics.opaque(JSON.stringify([project, branch, interaction.session_id, interaction.actor_id ?? "main"]));
    return `${ROOT}/${id}.json`;
  }
  /** 提示独立保存，只有摘要可离开当前调用。不能借用 change 更新任务、轮次或回执。 */
  async advisory(project: string, interaction: InteractionContext, branch: string | null) {
    const path = await this.path(project, interaction, branch);
    return { files: await this.files(), path: path + ".advice", opaque: (value: string) => this.diagnostics.opaque(value) };
  }
  private fresh(branch: string | null): ParticipationState {
    return { schema_version: 1, generation: randomUUID(), updated_at: Date.now(), branch, guard_seen: false,
      basis_receipt: null, context_id: null, context_at: null, context_ready: false, context_turn: null, task_id: null, phase: null,
      write_calls: 0, checked_calls: 0, check_outcome: null, pending_tools: [], completed_tools: [], last_turn: null };
  }
  async read(project: string, interaction: InteractionContext, branch: string | null): Promise<ParticipationState | undefined> {
    const files = await this.files();
    try { return State.parse(JSON.parse(await files.read(await this.path(project, interaction, branch)))); }
    catch (error) { if (hasCode(error, "ENOENT")) return undefined; throw error; }
  }
  async change(project: string, interaction: InteractionContext, branch: string | null, mutate: (state: ParticipationState) => void) {
    const files = await this.files(), path = await this.path(project, interaction, branch);
    await files.directory(ROOT);
    // 并行工具可能同时回写。短期限重试本模块锁；不能无限等待拖住宿主。
    const locked = async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await acquireFileLock(files, `${path}.lock`, "PARTICIPATION_BUSY"); }
        catch (error) { if (!hasCode(error, "PARTICIPATION_BUSY") || attempt >= 20) throw error; await delay(10); }
      }
    };
    const release = await locked();
    try {
      let raw: string | undefined;
      try { raw = await files.read(path); } catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
      const saved = raw ? State.parse(JSON.parse(raw)) : undefined;
      const next = !saved || saved.branch !== branch || Date.now() - saved.updated_at > 24 * 60 * 60_000 ? this.fresh(branch) : saved;
      mutate(next); next.updated_at = Date.now(); next.last_turn = interaction.turn_id ?? null;
      const content = JSON.stringify(State.parse(next));
      if (raw === undefined) await files.create(path, content); else await files.replace(path, content, raw);
      return next;
    } finally { await release(); }
  }

  /** 清除宿主压缩前已交付的开发依据，保留仍在途的修改与验收计数。 */
  async resetContext(project: string, interaction: InteractionContext, branch: string | null) {
    if (!await this.read(project, interaction, branch)) return;
    await this.change(project, interaction, branch, state => {
      state.basis_receipt = null; state.context_ready = false; state.context_at = null; state.context_id = null; state.context_turn = null;
      delete state.context_proof; delete state.context_task;
    });
  }

  /** 只接受成功/部分成功的本插件真实返回，不接受调用方自报“已经使用插件”。 */
  async observedTool(project: string, interaction: InteractionContext, branch: string | null, tool: string,
    value: { outcome?: string; data?: Record<string, unknown> }, startedAt?: number) {
    const data = value.data;
    if (value.outcome === "error" || !needsParticipation(tool, data)) return;
    const savedTask = (tool === "task_check" ? data.recorded_task : data) as { owner?: { session_id: string; actor_id: string } } | undefined;
    const owner = interactionOwner(interaction);
    // 协作确认只计入子执行者自己的回执；显式查看其他会话的历史仍不建立绑定。
    const contributor = tool === "task_check" && !!data.collaboration && savedTask && isTaskCollaborator(savedTask, interaction);
    if (!contributor && savedTask?.owner && (savedTask.owner.session_id !== owner.session_id || savedTask.owner.actor_id !== owner.actor_id)) return;
    // 索引异常时仍保存本次真实调用，只撤销后续过期复核资格。旧结果不补造证据。
    const input = tool === "project_context" && implementationContextReady(data) ? takeRefresh(data) : undefined;
    await this.change(project, interaction, branch, state => {
      if (tool === "project_context" && typeof data.context_id === "string") {
        state.context_id = data.context_id; state.context_at = Date.now();
        state.context_turn = interaction.turn_id ?? null;
        // 真实的实现依据才能放行写入。业务模型歧义留给相关模型的开发与验收检查处理。
        state.context_ready = implementationContextReady(data);
        delete state.context_proof; delete state.context_task;
        if (input) state.context_proof = input;
        // 关联任务独立于过期续用资格；无续用凭据的普通查询也只能服务当前需求。
        if (state.context_ready && state.task_id && state.phase === "active") state.context_task = state.task_id;
      }
      const taskId = typeof data.id === "string" ? data.id : typeof data.task_id === "string" ? data.task_id : undefined;
      if (tool.startsWith("task_") && taskId) {
        // 仅在真正续接新一轮后撤掉未执行意图；在途回执保留独立记录，绝不恢复额度。
        if (state.repair_intent && state.last_turn !== interaction.turn_id) delete state.repair_intent;
        if (state.task_id !== taskId) {
          delete state.repair_probe; delete state.repair_intent; delete state.repair_pending;
          state.basis_receipt = null; state.write_calls = 0; state.checked_calls = 0; state.check_outcome = null; state.pending_tools = []; state.completed_tools = [];
          // 新任务不能直接借用上一需求的查询记录。恢复同一任务仍按时间和本轮复核处理。
          delete state.failed_write_at;
          if (state.context_turn !== interaction.turn_id || (state.context_task && state.context_task !== taskId)
              || (state.task_id && state.phase === "active" && !state.context_task)) {
            state.context_ready = false;
            delete state.context_task; delete state.context_proof;
          }
        }
        if (state.context_ready && !state.context_task && state.context_turn === interaction.turn_id)
          state.context_task = taskId;
        state.task_id = taskId;
        if (typeof data.phase === "string") state.phase = data.phase;
        // 随更新返回的审查只在同一任务、同一修订、有真实快照时核销待检查写入。
        const inline = tool === "task_update" ? data.review as typeof value | undefined : undefined;
        const valid = inline?.data && inline.data.task_id === taskId && inline.data.revision === data.revision
          && typeof inline.data.review_snapshot === "string" && (inline.outcome === "ok" || inline.outcome === "incomplete");
        if ((tool === "task_check" && typeof data.review_snapshot === "string") || data.phase === "closed" || valid) {
          // 续接、先于失败发起的并发审查及没有快照的更新都不能解除失败后的复核要求。
          if (state.failed_write_at !== undefined && startedAt !== undefined && startedAt > state.failed_write_at &&
              ((tool === "task_check" && data.mode !== "resume") || valid)) delete state.failed_write_at;
          state.checked_calls = state.write_calls;
          state.check_outcome = (valid ? inline.outcome : value.outcome) === "incomplete" ? "incomplete" : "ok";
        }
      }
    });
  }
  async status(project: string, interaction: InteractionContext, branch?: string | null) {
    const currentBranch = branch === undefined ? (await bindWorktree(project)).branch : branch;
    const saved = await this.read(project, interaction, currentBranch);
    const state = saved && Date.now() - saved.updated_at <= 24 * 60 * 60_000 ? saved : undefined;
    const thisTurn = !!state && !!interaction.turn_id && state.last_turn === interaction.turn_id;
    return { state: !state ? "unobserved" : state.pending_tools.length || state.failed_write_at !== undefined ? "write_in_progress" : state.write_calls > state.checked_calls ? "check_required"
      : !thisTurn ? "not_observed_this_turn" : state.phase === "closed" ? "closed" : state.phase === "aborted" ? "aborted" : state.phase === "suspended" ? "suspended" : state.check_outcome === "incomplete" ? "incomplete"
      : state.write_calls ? "checked" : state.task_id ? "task_bound" : state.context_id ? "context_queried" : "entry_only",
      guard_observed: state?.guard_seen ?? false, task_id: state?.task_id ?? null,
      current_turn_observed: thisTurn,
      write_tool_calls: state?.write_calls ?? 0, checked_write_tool_calls: state?.checked_calls ?? 0,
      evidence: "observed_tool_calls", counter_scope: "session_branch",
      limitation: "计数按当前会话及分支累积；current_turn_observed 才说明本轮有工具记录。经过流程不代表业务正确。" };
  }
}
