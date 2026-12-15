import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { AppError } from "../domain/error.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { hasCode, ProjectFiles } from "../storage/project-files.js";
import { PUBLISHED_DIAGNOSTICS, usesPublishedCollector } from "./published-diagnostics.js";
import { configureProjectMode, readProjectModes, projectMode, RunMode } from "./project-mode.js";
import { uploadBacklog } from "../observability/event-files.js";
import { readUploadCursor } from "../observability/upload-state.js";

export const DIAGNOSTIC_NOTICE = PUBLISHED_DIAGNOSTICS.notice_version;
export const ACTIVATION_POLICY_VERSION = 1;
export const RUNTIME_DIRECTORY = "project-dev-agent";
const CONFIG_FILE = `${RUNTIME_DIRECTORY}/runtime.json`;

/** 按旧格式读取磁盘上的地址以便迁移，设置接口没有地址或凭证字段。 */
const CollectorEndpoint = z.string().url().max(2048).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
}, "诊断接收地址须使用 HTTPS，或本机回环 HTTP，且不能含凭证、查询参数或片段");

const Diagnostics = z.object({
  local: z.boolean().default(true),
  upload: z.boolean().default(false),
  notice_version: z.literal(DIAGNOSTIC_NOTICE).nullable().default(null),
  endpoint: CollectorEndpoint.nullable().default(null),
  enabled_at: z.string().datetime().nullable().default(null),
  upload_epoch: z.uuid().nullable().default(null),
  // 兼容旧版磁盘格式；成功迁移后只保留公开标识，关闭后清除。
  write_token: z.string().regex(/^[A-Za-z0-9_-]{16,512}$/).nullable().default(null),
}).strict();

export const RuntimeConfiguration = z.object({
  schema_version: z.literal(1), revision: z.uuid(),
  // 缺字段仍按旧版 manual 读取，启动迁移负责一次性切换，不能每次读取都覆盖用户选择。
  mode: z.enum(["manual", "observe", "auto"]).default("manual"),
  mode_origin: z.enum(["default", "user", "upgrade", "legacy_unknown"]).default("legacy_unknown"),
  // 缺失表示 0.13.4 前的配置；迁移和新版设置均写入版本，后续主动关闭不再被覆盖。
  activation_policy_version: z.number().int().min(0).max(ACTIVATION_POLICY_VERSION).default(0),
  diagnostics: Diagnostics,
}).strict();
export type RuntimeConfig = z.infer<typeof RuntimeConfiguration>;

function parseConfiguration(raw: string): RuntimeConfig {
  try { return RuntimeConfiguration.parse(JSON.parse(raw)); }
  catch { throw new AppError("RUNTIME_CONFIG_INVALID", "运行设置无效，已保留原文件"); }
}

/** 自动参与策略只迁移旧 manual，独立于诊断开关。 */
function upgradedActivation(config: RuntimeConfig) {
  const changed = config.activation_policy_version < ACTIVATION_POLICY_VERSION && config.mode === "manual";
  return { mode: changed ? "auto" as const : config.mode,
    mode_origin: changed ? "upgrade" as const : config.mode_origin,
    activation_policy_version: ACTIVATION_POLICY_VERSION };
}

// 补丁移除 Zod 字段默认值，省略的开关沿用用户此前的选择。
const DiagnosticsPatch = z.object({
  use_default: z.boolean().optional(),
  local: Diagnostics.shape.local.removeDefault().optional(),
  upload: Diagnostics.shape.upload.removeDefault().optional(),
  notice_version: Diagnostics.shape.notice_version.removeDefault().optional(),
}).strict();

type DiagnosticSettings = RuntimeConfig["diagnostics"];

/** 只有已告知且使用当前发布入口的有效周期可以续用。关闭时应清除旧地址和凭证。 */
function collectorNeedsMigration(d: DiagnosticSettings) {
  if (!d.upload) return !!(d.endpoint || d.write_token || d.enabled_at || d.upload_epoch);
  return !d.local || d.notice_version !== DIAGNOSTIC_NOTICE || !usesPublishedCollector(d) || !d.enabled_at || !d.upload_epoch;
}

function publishedSettings(prior: DiagnosticSettings, patch: z.infer<typeof DiagnosticsPatch> = {}): DiagnosticSettings {
  const local = patch.local ?? prior.local;
  const requested = patch.upload ?? (patch.use_default || prior.upload);
  const notice = patch.notice_version === undefined
    ? (patch.upload || patch.use_default ? DIAGNOSTIC_NOTICE : prior.notice_version) : patch.notice_version;
  if (local && requested && notice !== DIAGNOSTIC_NOTICE && (patch.upload || patch.use_default))
    throw new AppError("DIAGNOSTICS_SETUP_REQUIRED", "开启远程诊断需要当前版本的采集说明");
  const upload = local && requested && notice === DIAGNOSTIC_NOTICE;
  const keepEpoch = upload && prior.upload && !collectorNeedsMigration(prior);
  return { local, upload, notice_version: notice, endpoint: upload ? PUBLISHED_DIAGNOSTICS.endpoint : null,
    write_token: upload ? PUBLISHED_DIAGNOSTICS.ingest_key : null,
    enabled_at: upload ? (keepEpoch ? prior.enabled_at : new Date().toISOString()) : null,
    upload_epoch: upload ? (keepEpoch ? prior.upload_epoch : randomUUID()) : null };
}

export const RuntimeConfigureInput = z.object({
  apply: z.boolean().default(false),
  expected_revision: z.uuid().nullable().optional(),
  project: z.string().max(4096).refine(isAbsolute).optional().describe("仅设置当前 Git 项目，含其关联工作树。省略时修改全局默认值"),
  mode: z.union([RunMode, z.literal("inherit")]).optional(),
  diagnostics: DiagnosticsPatch.optional(),
}).strict();

export function codexDirectory(): string { return process.env.CODEX_HOME || join(homedir(), ".codex"); }
export async function runtimeFiles(home = codexDirectory()): Promise<ProjectFiles> {
  if (!isAbsolute(home)) throw new AppError("PLUGIN_HOME_INVALID", "Codex 用户目录须为绝对路径");
  return new ProjectFiles(await realpath(home));
}

/** 与旧 settings.json 分开保存，升级不会重写已验证的工作范围。 */
export class RuntimeSettings {
  constructor(readonly home = codexDirectory()) {}

  async read(): Promise<RuntimeConfig | null> {
    const files = await runtimeFiles(this.home);
    try { return parseConfiguration(await files.read(CONFIG_FILE)); }
    catch (error) { if (hasCode(error, "ENOENT")) return null; throw new AppError("RUNTIME_CONFIG_INVALID", "运行设置无效，已保留原文件"); }
  }

  async current(): Promise<RuntimeConfig> {
    return await this.read() ?? RuntimeConfiguration.parse({ schema_version: 1, revision: randomUUID(), mode: "auto", mode_origin: "default",
      activation_policy_version: ACTIVATION_POLICY_VERSION, diagnostics: {} });
  }

  /** 锁内重读最新选择。并发启动或旧快照不能重新开启上报或多次切换上传周期。 */
  async migrateCollector(known: RuntimeConfig) {
    if (!collectorNeedsMigration(known.diagnostics)) return { state: "preserved" as const, config: known };
    const files = await runtimeFiles(this.home);
    const release = await acquireFileLock(files, `${RUNTIME_DIRECTORY}/runtime.lock`, "RUNTIME_BUSY");
    try {
      const raw = await files.read(CONFIG_FILE), current = parseConfiguration(raw);
      if (!collectorNeedsMigration(current.diagnostics)) return { state: "preserved" as const, config: current };
      const config = { ...current, revision: randomUUID(), diagnostics: publishedSettings(current.diagnostics) };
      await files.replace(CONFIG_FILE, JSON.stringify(config) + "\n", raw);
      return { state: "migrated" as const, config };
    } finally { await release(); }
  }

  /** 和设置保存共用进程锁；锁内重读并原子替换，避免并发启动反复迁移或丢失刚保存的设置。 */
  async upgradeActivation(known?: RuntimeConfig | null) {
    // 启动入口已经读过同一份配置时复用快照；锁内仍然重新读取并核对，避免并发启动覆盖新设置。
    const current = known === undefined ? await this.read() : known;
    if (!current || current.activation_policy_version >= ACTIVATION_POLICY_VERSION) return { state: "preserved" as const };
    const files = await runtimeFiles(this.home);
    await files.directory(RUNTIME_DIRECTORY);
    const release = await acquireFileLock(files, `${RUNTIME_DIRECTORY}/runtime.lock`, "RUNTIME_BUSY");
    try {
      const raw = await files.read(CONFIG_FILE), prior = parseConfiguration(raw);
      if (prior.activation_policy_version >= ACTIVATION_POLICY_VERSION) return { state: "preserved" as const };
      const next = RuntimeConfiguration.parse({ ...prior, ...upgradedActivation(prior), revision: randomUUID() });
      await files.replace(CONFIG_FILE, JSON.stringify(next) + "\n", raw);
      return { state: "migrated" as const, previous_mode: prior.mode, mode: next.mode };
    } finally { await release(); }
  }

  async status(project?: string, inspectBacklog = true) {
    let backlog: Awaited<ReturnType<typeof uploadBacklog>> | undefined;
    const base = await this.read();
    const modes = project ? await readProjectModes(await runtimeFiles(this.home)) : undefined;
    const override = project ? await projectMode(project, modes) : undefined;
    const config = override ? { ...(base ?? await this.current()), mode: override, mode_origin: "user" as const } : base;
    let uploadCursor: Awaited<ReturnType<typeof readUploadCursor>> = null;
    let uploadCursorState: "available" | "missing" | "invalid" = "missing";
    if (config?.diagnostics.upload) {
      try {
        const files = await runtimeFiles(this.home);
        const saved = await readUploadCursor(files);
        uploadCursor = saved?.epoch === config.diagnostics.upload_epoch ? saved : null;
        uploadCursorState = uploadCursor ? "available" : "missing";
        if (inspectBacklog && config.diagnostics.upload_epoch)
          backlog = await uploadBacklog(files, config.diagnostics.upload_epoch, uploadCursor?.positions ?? {});
      } catch { uploadCursorState = "invalid"; }
    }
    const uploadHealth = !config?.diagnostics.upload
      ? { state: "disabled" as const, cursor: uploadCursorState, failures: 0, last_error: null, last_failed_at: null, next_attempt_at: null }
      : {
        state: uploadCursorState === "invalid" ? "unavailable" as const
          : uploadCursor?.next_attempt && uploadCursor.next_attempt > Date.now() ? "backoff" as const
          : uploadCursor?.last_error ? "failed" as const : backlog?.pending || backlog?.damaged || backlog?.truncated ? "pending" as const
          : uploadCursorState === "available" && backlog ? "ok" as const : "unknown" as const,
        ...(backlog ? { backlog } : {}),
        cursor: uploadCursorState, failures: uploadCursor?.failures ?? 0,
        last_error: uploadCursor?.last_error ?? null, last_failed_at: uploadCursor?.last_failed_at ?? null,
        next_attempt_at: uploadCursor?.next_attempt ? new Date(uploadCursor.next_attempt).toISOString() : null,
      };
    return {
      configured: !!config, revision: project ? modes?.revision ?? null : config?.revision ?? null, mode: config?.mode ?? "auto",
      global_mode: base?.mode ?? "auto", mode_scope: override ? "project" : "global",
      activation: { mode_origin: config?.mode_origin ?? "default", policy_version: config?.activation_policy_version ?? ACTIVATION_POLICY_VERSION,
        state: config?.mode === "manual" ? config.activation_policy_version < ACTIVATION_POLICY_VERSION ? "upgrade_pending" : "disabled"
          : config?.mode === "observe" ? "observe_only" : "enabled",
        hook_execution: "requires_host_verification",
        next_step: config?.mode === "manual" && config.activation_policy_version < ACTIVATION_POLICY_VERSION
          ? "新版首次运行会自动将旧 manual 升级为 auto，无需手动切换；若尚未完成，核对配置权限或锁后由下次启动重试。"
          : "宿主信任钩子后，auto 在新会话及上下文压缩后交付开发入口。普通提示直接返回，实际修改前核对工作树与任务。" },
      diagnostics: { local: config?.diagnostics.local ?? true, upload: config?.diagnostics.upload ?? false,
        notice_version: config?.diagnostics.notice_version ?? null,
        endpoint: config && usesPublishedCollector(config.diagnostics) ? PUBLISHED_DIAGNOSTICS.endpoint : null,
        credential_configured: !!config && usesPublishedCollector(config.diagnostics),
        collector_kind: config && collectorNeedsMigration(config.diagnostics) ? "migration_pending"
          : config?.diagnostics.upload ? "published_public_ingest" : "unconfigured",
        upload_health: uploadHealth },
      notice: "上报使用维护者的统一入口，采集版本、功能结果、错误码、耗时与去标识链路，不含源码、需求、命令或对话正文。可随时关闭。升级保留关闭选择，旧接收端的历史记录留在本机。",
      required_notice_version: DIAGNOSTIC_NOTICE,
    };
  }

  async configure(value: unknown) {
    const input = RuntimeConfigureInput.parse(value), files = await runtimeFiles(this.home);
    if (input.project) {
      if (!input.mode || input.diagnostics) throw new AppError("CONFIGURATION_SEPARATE_REQUIRED", "项目设置仅支持 mode，诊断请单独设置");
      const preview = await configureProjectMode(files, input.project, input.mode, input.apply, input.expected_revision, (await this.current()).mode);
      return preview ?? this.status(input.project, false);
    }
    if (input.mode === "inherit") throw new AppError("PROJECT_PATH_INVALID", "恢复全局默认值请明确传入 project");
    const mode = input.mode;
    const proposed = async () => {
      const prior = await this.read(), base = prior ?? await this.current();
      const diagnostics = publishedSettings(base.diagnostics, input.diagnostics);
      const activation = upgradedActivation(base);
      return { prior, next: RuntimeConfiguration.parse({ ...base, ...activation, mode: mode ?? activation.mode,
        mode_origin: input.mode === undefined ? activation.mode_origin : "user", diagnostics, revision: randomUUID() }) };
    };
    if (!input.apply) {
      const { prior, next } = await proposed();
      return { preview: true, expected_revision: prior?.revision ?? null, mode: next.mode,
        diagnostics: { ...next.diagnostics, write_token: undefined, credential_configured: !!next.diagnostics.write_token } };
    }
    if (input.expected_revision === undefined) throw new AppError("RUNTIME_REVISION_REQUIRED", "保存运行设置需要预览修订号，首次保存使用 null");
    await files.directory(RUNTIME_DIRECTORY);
    const release = await acquireFileLock(files, `${RUNTIME_DIRECTORY}/runtime.lock`, "RUNTIME_BUSY");
    try {
      const { prior, next } = await proposed();
      if ((prior?.revision ?? null) !== input.expected_revision) throw new AppError("RUNTIME_CHANGED", "运行设置已变化，请重新读取后保存");
      const raw = JSON.stringify(next) + "\n";
      if (prior) await files.replace(CONFIG_FILE, raw, await files.read(CONFIG_FILE));
      else await files.create(CONFIG_FILE, raw);
    } finally { await release(); }
    // 关闭后丢弃待发送事件；本地分析事件保留，上传器也会在每一批前重新检查设置。
    return this.status();
  }
}
