import { notifyDiagnosticWrite } from "./upload-scheduler.js";
import { projectionMetrics } from "./projection-metrics.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readProjectModes, projectMode } from "../runtime/project-mode.js";
import { eventFiles } from "./event-files.js";
import { unlink } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { RuntimeSettings, runtimeFiles, type RuntimeConfig } from "../runtime/config.js";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";
import { VERSION } from "../version.js";
import { DiagnosticEvent, type TelemetryAttributes, type TelemetryEvent } from "./contracts.js";
import { DiagnosticContext } from "./diagnostic-context.js";
import { toolDiagnosticContext } from "./tool-context.js";
import { collectTimings, timed } from "./timings.js";
import { pruneUploadReceipts } from "./upload-receipts.js";
import { currentInteraction } from "../workflow/interaction.js";
import { bestEffort } from "../runtime/best-effort.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { setTimeout as delay } from "node:timers/promises";
import { appendDailyEvents, EVENT_DIRECTORY, MAX_LOG_BYTES, MAX_LOG_FILES, type EventLine } from "./daily-events.js";
export { EVENT_DIRECTORY } from "./daily-events.js";

const ROOT = "project-dev-agent/telemetry";
const IdentitySchema = z.object({ install_id: z.uuid(), secret: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Identity = z.infer<typeof IdentitySchema>;
const RETENTION_MS = 30 * 86_400_000;
// 同一个 Codex 目录按调用顺序追加。查询可等待已经提交的批次，其他目录独立运行。
const pendingAppends = new Map<string, Promise<boolean>>();

/** 跨钩子与 MCP 进程用文件锁串行化按日大小检查和追加。 */
async function withAppendLock<T>(files: ProjectFiles, lockPath: string, action: () => Promise<T>): Promise<T> {
  let releaseFile: (() => Promise<void>) | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        releaseFile = await acquireFileLock(files, lockPath, "DIAGNOSTIC_WRITE_BUSY");
        break;
      } catch (error) {
        if (!hasCode(error, "DIAGNOSTIC_WRITE_BUSY") || attempt >= 5) throw error;
        await delay(5);
      }
    }
    return await action();
  } finally {
    await releaseFile?.().catch(() => {});
  }
}

export type DiagnosticRecordInput = {
  project?: string; session?: string; task?: string; trace?: string;
  call?: string; operation?: string; workdir?: string; context?: DiagnosticContext;
  outcome?: TelemetryEvent["outcome"]; reason?: string; duration?: number;
  evidence?: TelemetryEvent["evidence_level"]; attributes?: TelemetryAttributes;
};
type DiagnosticRecord = { name: TelemetryEvent["event_name"]; input: DiagnosticRecordInput };

/** 业务工具通常只返回三态结果，但保留已存在的诊断结果，避免派生事件被误记为成功。 */
function diagnosticOutcome(value: unknown): TelemetryEvent["outcome"] {
  return value === "ok" || value === "skipped" || value === "degraded" || value === "error" || value === "incomplete"
    ? value
    : "ok";
}

/** 普通事件与容量预留共用每日追加锁，写入顺序和上传游标在多进程间保持一致。 */
export class DiagnosticWriter {
  readonly home: string;
  private readonly suppressed: boolean;
  private readonly configuration: RuntimeConfig | undefined;
  private filesPromise?: Promise<ProjectFiles>;
  private identityPromise?: Promise<Identity>;
  constructor(home?: string, configuration?: RuntimeConfig) {
    this.home = home ?? new RuntimeSettings().home;
    this.configuration = configuration;
    // 测试宿主可能继承真实 CODEX_HOME；只有显式注入的诊断目录用于测试记录。
    this.suppressed = !home && !!process.env.NODE_TEST_CONTEXT;
  }
  private async files() {
    return this.filesPromise ??= runtimeFiles(this.home);
  }
  private async identity(files: ProjectFiles) {
    if (this.identityPromise) return this.identityPromise;
    this.identityPromise = this.loadIdentity(files);
    return this.identityPromise;
  }
  private async loadIdentity(files: ProjectFiles) {
    const path = `${ROOT}/identity.json`;
    try { return IdentitySchema.parse(JSON.parse(await files.read(path))); }
    catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      const identity = { install_id: randomUUID(), secret: randomBytes(32).toString("hex") };
      try { await files.create(path, JSON.stringify(identity)); return identity; }
      catch (failure) {
        if (!(failure instanceof Error && "code" in failure && failure.code === "FILE_EXISTS")) throw failure;
        return IdentitySchema.parse(JSON.parse(await files.read(path)));
      }
    }
  }
  async opaque(value: string): Promise<string> {
    const identity = await this.identity(await this.files());
    return createHmac("sha256", identity.secret).update(value).digest("hex");
  }
  private createEvent(name: TelemetryEvent["event_name"], input: DiagnosticRecordInput, config: RuntimeConfig, identity: Identity) {
    const hash = (value: string) => createHmac("sha256", identity.secret).update(value).digest("hex");
    // 调用事实使用单次身份读取去标识；无原文、路径或任意工具参数进入上下文。
    const context = input.context ? DiagnosticContext.safeParse({ ...input.context,
      node_version: process.versions.node, platform: process.platform, arch: process.arch }) : undefined;
    const event = DiagnosticEvent.parse({
      schema_version: 1, event_id: randomUUID(), occurred_at: new Date().toISOString(), event_name: name,
      upload_epoch: config.diagnostics.upload ? config.diagnostics.upload_epoch : null,
      install_id: identity.install_id, trace_id: hash(input.trace ?? randomUUID()),
      project_id: input.project ? hash(input.project) : null, session_id: input.session ? hash(input.session) : null,
      task_id: input.task ? hash(input.task) : null, runtime_version: VERSION, policy_version: 1, mode: config.mode,
      outcome: input.outcome ?? "ok", reason_code: input.reason ?? "OK", duration_ms: input.duration ?? 0,
      evidence_level: input.evidence ?? "observed", attributes: input.attributes ?? {},
      ...(input.call ? { call_id: hash(input.call) } : {}), ...(input.operation ? { operation_id: hash(input.operation) } : {}),
      ...(input.workdir ? { workdir_id: hash(input.workdir) } : {}),
      ...(context?.success ? { context: context.data } : {}),
    });
    const line = JSON.stringify(event) + "\n";
    return Buffer.byteLength(line) <= 4096 ? { event, line } : undefined;
  }
  async recordMany(entries: readonly DiagnosticRecord[]): Promise<boolean> {
    if (this.suppressed || !entries.length) return false;
    const prior = pendingAppends.get(this.home), append = () => this.appendBatch(entries);
    const pending = prior ? prior.then(append, append) : append();
    pendingAppends.set(this.home, pending);
    try { return await pending; }
    finally { if (pendingAppends.get(this.home) === pending) pendingAppends.delete(this.home); }
  }

  private async appendBatch(entries: readonly DiagnosticRecord[]): Promise<boolean> {
    try {
      const config = this.configuration ?? await new RuntimeSettings(this.home).current();
      if (!config.diagnostics.local) return false;
      const files = await this.files(), identity = await this.identity(files);
      // 同一个 MCP 批次只解析一次项目运行模式，配置或目录不可用不影响原工具。
      const projects = [...new Set(entries.flatMap(entry => entry.input.project ? [entry.input.project] : []))];
      let effective = config;
      if (!this.configuration && projects.length === 1) {
        try {
          const mode = await projectMode(projects[0]!, await readProjectModes(files));
          if (mode) effective = { ...config, mode };
        } catch { /* 无法确认项目时保留全局模式。 */ }
      }
      const grouped = new Map<string, EventLine[]>();
      for (const entry of entries) {
        try {
          const created = this.createEvent(entry.name, entry.input, effective, identity);
          if (!created) continue;
          const date = created.event.occurred_at.slice(0, 10);
          const lines = grouped.get(date) ?? [];
          lines.push(created); grouped.set(date, lines);
        } catch { /* 单条诊断格式异常不能丢掉同一批的其他事件。 */ }
      }
      if (!grouped.size) return false;
      await files.directory(EVENT_DIRECTORY);
      let written = false;
      for (const [date, lines] of grouped) {
        const accepted = await withAppendLock(files, `${EVENT_DIRECTORY}/${date}.jsonl.lock`, () =>
          appendDailyEvents(files, date, lines, () => this.createEvent("telemetry.gap",
            { reason: "DAILY_VOLUME_LIMIT", outcome: "degraded", attributes: { truncated: true } }, effective, identity)!.line));
        written ||= accepted;
      }
      if (written) notifyDiagnosticWrite(this.home);
      return written;
    } catch { return false; } // 采集异常不改变原工具或业务操作的结果。
  }

  async record(name: TelemetryEvent["event_name"], input: DiagnosticRecordInput = {}): Promise<boolean> {
    return this.recordMany([{ name, input }]);
  }

  /** 只读有限明细；损坏尾行和保留期缺口单独报告，绝不把空数据当成没有问题。 */
  async read(from?: string, to?: string) {
    const pending = pendingAppends.get(this.home), events: TelemetryEvent[] = [];
    let invalid = 0, truncated = false;
    if (pending) {
      // 只等待查询开始时本进程已提交的写入。慢盘超出一秒，在报告中明确结果尚不完整。
      let settled = false;
      await bestEffort(async () => { await pending; settled = true; }, 1000);
      truncated = !settled;
    }
    const files = await runtimeFiles(this.home);
    const index = await eventFiles(files);
    invalid += index.invalid;
    const names = index.names.filter(name => Date.parse(name.slice(0, 10)) >= Date.now() - RETENTION_MS);
    if (names.length > MAX_LOG_FILES) truncated = true;
    for (const name of names.slice(-MAX_LOG_FILES)) {
      const raw = await files.read(`${EVENT_DIRECTORY}/${name}`, MAX_LOG_BYTES + 8192);
      for (const line of raw.split("\n").filter(Boolean)) {
        let parsed;
        try { parsed = DiagnosticEvent.safeParse(JSON.parse(line)); } catch { invalid++; continue; }
        if (!parsed.success) { invalid++; continue; }
        // 即使查询起点晚于限额标记，当天后半段仍属于覆盖不完整的时间段。
        if (parsed.data.reason_code === "DAILY_VOLUME_LIMIT" && (!from || name.slice(0, 10) >= from.slice(0, 10))
          && (!to || parsed.data.occurred_at < to)) truncated = true;
        if (from && parsed.data.occurred_at < from || to && parsed.data.occurred_at >= to) continue;
        if (events.length >= 20_000) { truncated = true; break; }
        events.push(parsed.data);
      }
    }
    return { events: [...new Map(events.map((event) => [event.event_id, event])).values()], invalid, truncated };
  }

  async prune() {
    const files = await runtimeFiles(this.home);
    let release: (() => Promise<void>) | undefined;
    try {
      // 旧日期也可能尚在发送。与上传共用锁，以免发送器列完文件后被另一进程删除。
      release = await acquireFileLock(files, `${ROOT}/upload.lock`, "UPLOAD_BUSY");
      const { names, meters } = await eventFiles(files, true);
      for (const name of [...names, ...meters]) {
        if (Date.parse(name.slice(0, 10)) < Date.now() - RETENTION_MS)
          await unlink(await files.path(`${EVENT_DIRECTORY}/${name}`));
      }
    } catch (error) { return hasCode(error, "ENOENT"); }
    finally { await release?.().catch(() => {}); }
    await pruneUploadReceipts(files).catch(() => {});
    return true;
  }
}

/** 包装仅统计本插件动作；结构化 error 和 incomplete 不能被一次正常 Promise 完成掩盖。 */
export async function observeTool<T>(writer: DiagnosticWriter, tool: NonNullable<TelemetryAttributes["tool"]>, project: string | undefined,
  action: () => Promise<T>, transport: "mcp" | "cli" = "mcp",
  metadata: { task_id?: string; input_kind?: TelemetryAttributes["input_kind"]; context?: DiagnosticContext } = {},
  register?: (result: T) => Promise<void>): Promise<T> {
  const call = randomUUID(), started = performance.now(), interaction = currentInteraction(), trace = interaction?.turn_id ?? interaction?.operation_id ?? randomUUID();
  const stages: NonNullable<DiagnosticContext["timings_ms"]> = {};
  try {
    const result = await collectTimings(stages, () => timed("handler", action));
    // 历史 duration_ms 仍是处理器耗时。参与登记单独计时，不把登记、回执、写日志混作业务耗时。
    const elapsed = performance.now() - started;
    if (register) await collectTimings(stages, () => register(result));
    // 诊断提取与写入一起降级，不能让遥测异常把业务成功改成失败。
    await bestEffort(async () => {
      const envelope = (result && typeof result === "object" ? result : {}) as { structuredContent?: { outcome?: string; code?: string; data?: Record<string, unknown> }; outcome?: string; code?: string; data?: Record<string, unknown> };
      const value = envelope.structuredContent ?? envelope;
      const task = tool.startsWith("task_") && typeof value.data?.id === "string" ? value.data.id
        : typeof value.data?.task_id === "string" ? value.data.task_id : metadata.task_id;
      const context = toolDiagnosticContext(tool, metadata.context, value, interaction);
      const common = { ...(project ? { project } : {}), ...(interaction ? { session: interaction.session_id } : {}),
        ...(task ? { task } : {}), trace, call, context, outcome: diagnosticOutcome(value.outcome),
        reason: value.code && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.code) ? value.code : "OK" };
      // 主调用和派生事件一次提交，减少重复锁定，也让查询能等待整个调用的记录。
      const records: DiagnosticRecord[] = [{ name: "tool.finished", input: { ...common,
        ...(interaction?.operation_id ? { operation: interaction.operation_id } : {}), duration: elapsed,
        context: { ...context, timings_ms: stages },
        attributes: { tool, transport, ...projectionMetrics(tool, value.data ?? {}) } } }];
      const eventName = tool === "task_open" ? value.code === "TASK_OPENED" ? "workflow.bound" : undefined : tool === "task_update" ? "task.transitioned"
        : tool === "task_check" && value.data?.mode !== "resume" ? "quality.checked" : tool === "project_model_record" || tool === "project_model_apply" ? "model.changed"
        : tool === "project_feedback_record" || tool === "feedback_record" ? "feedback.recorded" : tool === "project_context" ? "context.lookup" : undefined;
      if (eventName && value.outcome !== "error") {
        const spec = value.data?.spec_input as { kind?: TelemetryAttributes["input_kind"] } | undefined;
        records.push({ name: eventName, input: { ...common, attributes: { tool, transport,
          ...(spec?.kind || metadata.input_kind ? { input_kind: spec?.kind ?? metadata.input_kind } : tool === "task_open" ? { input_kind: "request" as const } : {}),
          ...(["active", "suspended", "closed", "aborted"].includes(String(value.data?.phase)) ? { phase: value.data!.phase as NonNullable<TelemetryAttributes["phase"]> } : {}),
          ...(Array.isArray(value.data?.files) ? { selected_count: value.data.files.length } : {}),
          ...(typeof value.data?.context_id === "string" ? { context_id: value.data.context_id } : {}), coverage: "partial" } } });
      }
      // 合并调用只有一次工具耗时统计，质量事件独立反映检查状态，避免保存成功掩盖审查未通过。
      const review = tool === "task_update" ? value.data?.review as { outcome?: string; code?: string } | undefined : undefined;
      if (review && value.outcome === "ok") records.push({ name: "quality.checked", input: {
        ...common, outcome: diagnosticOutcome(review.outcome), reason: review.code && /^[A-Z][A-Z0-9_]{0,79}$/.test(review.code) ? review.code : "REVIEW_UNAVAILABLE",
        attributes: { tool, transport, coverage: "partial" },
      } });
      await writer.recordMany(records);
    });
    return result;
  } catch (error) {
    const reason = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : "TOOL_FAILED";
    await bestEffort(() => writer.record("tool.finished", { ...(project ? { project } : {}), ...(metadata.task_id ? { task: metadata.task_id } : {}), ...(interaction ? { session: interaction.session_id } : {}), trace, call, context: { ...toolDiagnosticContext(tool, metadata.context, { outcome: "error", code: reason }, interaction), timings_ms: stages }, duration: performance.now() - started, outcome: "error", reason, attributes: { tool, transport } }));
    throw error;
  }
}
