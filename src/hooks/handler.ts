import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PluginSettings } from "../plugin-settings.js";
import { ACTIVATION_POLICY_VERSION, RuntimeConfiguration, RuntimeSettings } from "../runtime/config.js";
import { scopedHookMode } from "./scoped-mode.js";
import { initializePluginRuntime } from "../runtime/startup.js";
import { DiagnosticWriter, type DiagnosticRecordInput } from "../observability/writer.js";
import { hasCode } from "../storage/project-files.js";
import { hookProject, hookFailure, type HookStage } from "./project.js";
import { promptProjectStatus } from "../context/prompt-status.js";
import { ContextReceipts } from "../context/receipts.js";
import type { InteractionContext } from "../workflow/interaction.js";
import { ParticipationStore } from "../workflow/participation.js";
import { HookInput, denyWrite } from "./contracts.js";
import { projectTool, toolArguments, toolWorkingDirectory, inspectTool, shellWritePaths } from "./tool-policy.js";
import { checkProjectWrite, nativeToolIdentity, observeWriteResult } from "./write-gate.js";
import { observeCommandDecision } from "./command-observation.js";
import { hookDiagnosticContext, diagnosticAction, diagnosticCause } from "./diagnostic-context.js";
import { bestEffort } from "../runtime/best-effort.js";
import { AppError } from "../domain/error.js";
import { resolveWriteTargets } from "./write-targets.js";
import type { DiagnosticContext } from "../observability/diagnostic-context.js";
import { isBootstrapCommand, canBootstrap } from "./bootstrap-gate.js";
import { inspectEnrolledProject } from "../project-enrollment.js";

/** 会话入口在 stdout 成功后提交本批事件；没有实际输出上下文时省略交付事件。 */
export type FlushSessionDiagnostics = (emitted?: DiagnosticRecordInput, remainingBudgetMs?: number) => Promise<void>;

/** 原生钩子提供项目入口并检查支持的写入路径；不执行项目脚本、不覆盖其他专业流程。 */
export async function handleHook(raw: unknown, pluginRoot: string, home?: string,
  control: { trace?: string; signal?: AbortSignal; onMode?: (mode: "manual" | "observe" | "auto") => void;
    onSessionDiagnostics?: (flush: FlushSessionDiagnostics) => void;
    onDiagnostic?: (context: DiagnosticContext) => void } = {}): Promise<Record<string, unknown>> {
  const parsed = HookInput.safeParse(raw);
  if (!parsed.success) return {};
  // 会话开始或压缩后交付一次开发入口。普通提示无须解析意图、查询 Git 或写回执。
  if (parsed.data.hook_event_name === "UserPromptSubmit") return {};
  const input = parsed.data, analysis = inspectTool(input, pluginRoot), ownTool = projectTool(input.tool_name);
  const { kind: write, decision } = analysis, diagnostic = hookDiagnosticContext(input, decision, analysis.syntax);
  diagnostic.stage = "runtime";
  control.onDiagnostic?.(diagnostic);
  const call = control.trace ?? randomUUID(), workdir = toolWorkingDirectory(input);
  const correlation = { call, workdir, ...(input.tool_use_id ? { operation: input.tool_use_id } : {}) };
  // 读取和无关工具不反复查询项目，更不创建任务；未知 shell 仍须走修改准备检查。
  if (input.hook_event_name === "PreToolUse" && !write && !ownTool || input.hook_event_name === "PostToolUse" && !write) {
    await observeCommandDecision(input, decision, home, { ...correlation, context: diagnostic });
    return {};
  }
  const started = performance.now(), settings = new RuntimeSettings(home);
  const runtime = await initializePluginRuntime(settings.home);
  // 配置损坏或被其他进程暂时锁定时，启动器会保留原文件并返回不可用状态。
  // 钩子此时使用一次性的保守快照，避免把配置故障变成宿主异常，也不擅自写回设置。
  const config = runtime.config ? { ...runtime.config } : RuntimeConfiguration.parse({
    schema_version: 1,
    revision: randomUUID(),
    mode: "manual",
    mode_origin: "legacy_unknown",
    activation_policy_version: 0,
    diagnostics: { local: false, upload: false },
  });
  const writer = new DiagnosticWriter(settings.home, config);
  const trace = input.turn_id ?? call;
  // 原事件只附同一次检查的内存快照；每次有界写入，慢日志不能跳过之后的关键结果。
  const pendingRecords: Array<{ name: Parameters<DiagnosticWriter["record"]>[0]; input: DiagnosticRecordInput }> = [];
  const record = async (name: Parameters<DiagnosticWriter["record"]>[0], data: DiagnosticRecordInput = {}) => {
    const snapshot = { ...diagnostic, ...data.context };
    pendingRecords.push({ name, input: { ...data, context: snapshot } });
  };
  const flushRecords: FlushSessionDiagnostics = async (emitted, remainingBudgetMs = 350) => {
    // 先取走快照再等待写盘，重复回调不会重复产生准备或交付事件。
    if (!pendingRecords.length) return;
    const batch = pendingRecords.splice(0, pendingRecords.length);
    if (emitted) batch.push({ name: "context.emitted", input: emitted });
    if (input.hook_event_name === "Stop") {
      // Stop 后宿主可能马上结束，收尾事件必须在返回前完整落盘。
      await writer.recordMany(batch);
      return;
    }
    // 会话启动只写一批。原生入口按 stdout 写出后的剩余时间收尾，直接调用沿用默认预算。
    await bestEffort(() => writer.recordMany(batch), input.hook_event_name === "SessionStart" ? remainingBudgetMs : 50);
  };
  const complete = async (output: Record<string, unknown>) => {
    if (input.hook_event_name === "SessionStart" && control.onSessionDiagnostics) {
      control.onSessionDiagnostics(flushRecords);
    } else {
      // 直接调用 handleHook 没有宿主 stdout 回执，只落已观测的事件。
      await flushRecords();
    }
    return output;
  };
  const guard = () => { if (control.signal?.aborted) throw new Error("HOOK_DEADLINE"); };
  const interaction: InteractionContext = { session_id: input.session_id,
    ...(input.turn_id ? { turn_id: input.turn_id } : {}), ...(input.agent_id ? { actor_id: input.agent_id } : {}) };
  const event = { session: input.session_id, trace, ...correlation, attributes: { event: input.hook_event_name, transport: "hook" as const,
    ...(input.source ? { source: input.source } : {}) } };
  let stage: HookStage = "runtime", project: string | undefined, automatic = false;
  try {
    guard();
    diagnostic.stage = "runtime";
    // 显式 MCP 调用独立于自动模式。只对原生工具和会话入口解析项目设置。
    if (runtime.config && !ownTool) {
      stage = "scope";
      const policy = await scopedHookMode(settings.home, input, workdir, analysis, config.mode);
      project = policy.project; config.mode = policy.mode;
    }
    automatic = config.mode === "auto"; control.onMode?.(config.mode);
    await record("hook.received", event);
    if (automatic) await observeCommandDecision(input, decision, home, { ...correlation, context: diagnostic, enabled: true, configuration: config });
    if (input.hook_event_name === "Stop") {
      let warning: string | undefined;
      if (automatic) {
        try {
          diagnostic.stage = "scope";
          project ??= await hookProject(input.cwd); const scope = await new PluginSettings(settings.home).bind(project, value => Object.assign(diagnostic, value));
          const participation = await new ParticipationStore(settings.home).status(project, interaction, scope.branch);
          const incomplete = ["check_required", "incomplete", "write_in_progress"].includes(participation.state);
          diagnostic.stage = "ready"; diagnostic.decision = incomplete ? "incomplete" : "allow"; diagnostic.required_action = incomplete ? "check_task" : "none";
          if (incomplete) warning = "Project Dev Agent：本会话仍有修改待检查或工具结果未归档；不能宣称插件已完成验收。继续开发用 task_check(mode:\"resume\")，交付时用完整 task_check。";
          if (participation.state !== "unobserved") await record("participation.checked", { ...event, project,
            ...(participation.task_id ? { task: participation.task_id } : {}), outcome: incomplete ? "incomplete" : "ok",
            reason: incomplete ? "PARTICIPATION_CHECK_REQUIRED" : "PARTICIPATION_RECORDED", attributes: { ...event.attributes, coverage: "partial" } });
        } catch { /* 上报仍继续；未取得项目状态不能记为开发已参与。 */ }
      }
      diagnostic.stage = "ready";
      // Stop 只负责把完整收尾事件落盘，不在宿主收尾阶段执行清理和网络请求。
      // 后续由 MCP 进程启动或显式诊断入口消费队列，避免网络延迟拖住会话结束。
      await record("hook.finished", { ...event, ...(project ? { project } : {}), duration: performance.now() - started });
      return await complete(warning ? { systemMessage: warning } : {});
    }
    // 本插件 MCP 仍负责自己的范围和修订号校验；仅补原生身份，不让初始化被门禁自身阻塞。
    if (input.hook_event_name === "PreToolUse" && ownTool) {
      const args = toolArguments(input), requested = args?.project;
      // 只为显式修复申请关联一次性宿主凭据，普通工具沿用原路径。
      if (ownTool === "task_update" && args?.guided_repair && runtime.config) {
        const { linkRepairRequest } = await import("../repair/service.js");
        const id = await linkRepairRequest(input, args, interaction, settings.home).catch(() => undefined);
        if (id) interaction.operation_id = id;
      }
      const output = nativeToolIdentity(input, typeof requested === "string" ? requested : input.cwd, interaction) ?? {};
      const denied = (output.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "deny";
      diagnostic.stage = "owner"; diagnostic.decision = denied ? "deny" : "allow"; diagnostic.required_action = denied ? "review_runtime" : "none";
      await record("hook.finished", { ...event, duration: performance.now() - started, outcome: denied ? "incomplete" : "ok", reason: denied ? "MCP_IDENTITY_REJECTED" : "MCP_IDENTITY_LINKED" });
      return await complete(output);
    }
    if (config.mode === "manual") {
      const pending = config.activation_policy_version < ACTIVATION_POLICY_VERSION;
      diagnostic.decision = pending ? "degraded" : "skip"; diagnostic.required_action = pending ? "review_runtime" : "none";
      await record("hook.finished", { ...event, outcome: pending ? "degraded" : "skipped", reason: pending ? "ACTIVATION_UPGRADE_PENDING" : "MANUAL_MODE", duration: performance.now() - started });
      const message = "Project Dev Agent：旧 manual 的自动迁移尚未完成。请核对运行配置权限或活跃锁；下次启动会自动重试，无需用户手动开启 auto。本轮不能记为自动参与。";
      if (pending && input.hook_event_name === "PreToolUse" && write) return await complete(denyWrite(message));
      return await complete(pending && ["SessionStart", "UserPromptSubmit"].includes(input.hook_event_name) ? { systemMessage: message } : {});
    }
    if (config.mode === "observe") {
      diagnostic.decision = "skip"; diagnostic.required_action = "none";
      await record("hook.finished", { ...event, outcome: "skipped", reason: "OBSERVE_ONLY", duration: performance.now() - started }); return await complete({});
    }
    stage = "scope"; diagnostic.stage = "scope"; project ??= await hookProject(workdir);
    let targets: string[] | undefined;
    let targetResolution: "known" | "unknown" | "not_applicable" = "not_applicable";
    if (write === "patch") {
      targetResolution = "known";
      diagnostic.stage = "target";
      const destination = await resolveWriteTargets(input, workdir, project);
      project = destination.project; targets = destination.paths;
      diagnostic.stage = "scope";
    } else if (write === "shell") {
      const shellTargets = shellWritePaths(input, analysis);
      targetResolution = shellTargets === undefined ? "unknown" : "known";
      if (shellTargets !== undefined && shellTargets !== null && shellTargets.length) {
        diagnostic.stage = "target";
        const destination = await resolveWriteTargets(input, workdir, project, shellTargets);
        project = destination.project; targets = destination.paths;
        diagnostic.stage = "scope";
      }
    }
    const workflow = resolve(pluginRoot, "skills/project-dev/SKILL.md");
    const router = `Project Dev Agent 自动参与入口。项目：${project}。仅在授权修改时读取 ${workflow}。首次接入用 project_prepare(apply:true)，新需求用 project_context 查询依据并建任务，同一需求续接用 task_check(mode:"resume")；交付前执行完整审查。`;
    let binding;
    const bootstrap = input.hook_event_name === "PreToolUse" && isBootstrapCommand(input, analysis);
    try { binding = await new PluginSettings(settings.home).bind(project, value => Object.assign(diagnostic, value)); }
    catch (error) {
      if (!hasCode(error, "PLUGIN_NOT_CONFIGURED") && !hasCode(error, "PROJECT_NOT_ENROLLED")) throw error;
      // 自动逐项目模式允许先建立首个提交。显式工作范围错误不会进入此分支。
      if (bootstrap) binding = (await inspectEnrolledProject(project)).binding;
      if (binding && await canBootstrap(binding)) {
        diagnostic.stage = "ready"; diagnostic.decision = "allow"; diagnostic.required_action = "none";
        await record("hook.finished", { ...event, project, reason: "REPOSITORY_BOOTSTRAP", duration: performance.now() - started });
        return await complete({});
      }
      diagnostic.decision = input.hook_event_name === "PreToolUse" ? "deny" : "incomplete"; diagnostic.required_action = "prepare"; diagnostic.cause_code = diagnosticCause(error);
      await record("hook.finished", { ...event, project, outcome: write ? "incomplete" : "ok", reason: "PROJECT_SETUP_REQUIRED", duration: performance.now() - started });
      return input.hook_event_name === "PreToolUse"
        ? await complete(denyWrite(`Project Dev Agent：当前项目尚未初始化。仅需读取时请拆为独立静态查询。需要修改时用 project=${project} 调用 project_prepare(apply:true)，根据返回状态继续。若已准备仍被拒绝，先核对实际工具目录与项目根目录，勿重复接入。`))
        : await complete({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: `${router}\n当前项目尚未接入，project_prepare(apply:true) 仅登记当前 Git 根目录并保留其他项目记录；不会把父目录加入范围。显式设置的工作范围仍须遵守。` } });
    }
    guard();
    if (bootstrap && await canBootstrap(binding)) {
      diagnostic.stage = "ready"; diagnostic.decision = "allow"; diagnostic.required_action = "none";
      await record("hook.finished", { ...event, project, reason: "REPOSITORY_BOOTSTRAP", duration: performance.now() - started });
      return await complete({});
    }
    if (input.hook_event_name === "PreToolUse") {
      stage = "guard";
      const result = await checkProjectWrite(input, binding, interaction, settings.home, pluginRoot, diagnostic, targets, targetResolution, analysis);
      guard();
      await record("participation.checked", { ...event, project, ...(result.task ? { task: result.task } : {}),
        outcome: result.ready ? "ok" : "incomplete", reason: result.reason,
        attributes: { ...event.attributes, coverage: result.coverage ?? "partial" } });
      await record("hook.finished", { ...event, project, outcome: result.ready ? "ok" : "incomplete", reason: "WRITE_CHECK_COMPLETED", duration: performance.now() - started });
      return await complete(result.output);
    }
    if (input.hook_event_name === "PostToolUse") {
      stage = "guard";
      const observed = await observeWriteResult(input, binding, interaction, settings.home, targets, analysis);
      const failed = observed === "failed" || observed === "repair_unconfirmed";
      diagnostic.stage = "ready"; diagnostic.decision = observed === false || failed ? "degraded" : "allow"; diagnostic.required_action = observed === false || failed ? "review_runtime" : observed ? "check_task" : "none";
      if (observed === undefined) {
        await record("hook.finished", { ...event, project, reason: "PLUGIN_INPUT_STAGING_COMPLETED", duration: performance.now() - started }); return await complete({});
      }
      await record("participation.checked", { ...event, project, outcome: observed === true ? "ok" : "degraded",
        reason: failed ? "WRITE_TOOL_FAILED" : observed === true ? "WRITE_TOOL_COMPLETED" : "WRITE_GUARD_NOT_OBSERVED", attributes: { ...event.attributes, coverage: "partial" } });
      await record("hook.finished", { ...event, project, outcome: observed === true ? "ok" : "degraded", reason: failed ? "WRITE_TOOL_FAILED" : "POST_WRITE_CHECK_COMPLETED", duration: performance.now() - started });
      return await complete(observed === true ? {} : { systemMessage: observed === "repair_unconfirmed"
        ? "Project Dev Agent：原生修复回执与预期变更无法核对，保留预留并暂停自动修改。请核对写入结果和 task_check 的修复状态。"
        : failed
        ? "Project Dev Agent：修改工具明确返回失败，当前修改仍保留为待确认状态。先读取错误并修复或撤销，再 task_check，不能把失败调用记为已完成。"
        : "Project Dev Agent：检测到修改工具返回，但未匹配到修改前检查记录。先核对钩子信任与本轮任务，再 task_check；本轮不能记为防护完整。" });
    }
    await record("scope.resolved", { ...event, project });
    // 进入或重新载入会话时只交付项目级轻量状态，真实开发依据仍由 MCP 核验。
    stage = "context"; diagnostic.stage = "context";
    await new ParticipationStore(settings.home).resetContext(project, interaction, binding.branch);
    const data = await promptProjectStatus(binding);
    guard(); stage = "receipt";
    const contextId = createHash("sha256").update(data.context_id).update(randomUUID()).digest("hex");
    const issued = await new ContextReceipts(settings.home).issue(project, interaction, contextId, true);
    await record("context.lookup", { ...event, project, attributes: { ...event.attributes, cache: "miss", context_id: contextId } });
    const context = `${router}\ncontext_id=${contextId}; generation=${issued.generation}\n`
      + `索引状态=${data.state}，共享业务模型状态=${data.project_knowledge.state}。`;
    guard();
    await record("context.prepared", { ...event, project, attributes: { ...event.attributes, context_id: contextId, output_bytes: Buffer.byteLength(context), truncated: true } });
    await record("hook.finished", { ...event, project, duration: performance.now() - started });
    return await complete({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: context } });
  } catch (error) {
    if (error instanceof AppError && ["WRITE_PROJECT_MISMATCH", "WRITE_WORKTREE_MISMATCH", "WRITE_TARGET_UNSAFE"].includes(error.code)) {
      diagnostic.target_scope = "outside"; diagnostic.required_action = "review_scope";
      const beforeWrite = input.hook_event_name === "PreToolUse";
      diagnostic.decision = beforeWrite ? "deny" : "degraded";
      const outcome = beforeWrite ? "incomplete" : "degraded";
      const targetEvent = { ...event, ...(project ? { project } : {}) };
      await record("participation.checked", { ...targetEvent, outcome, reason: error.code });
      await record("hook.finished", { ...targetEvent, outcome, reason: "WRITE_CHECK_COMPLETED", duration: performance.now() - started });
      return await complete(beforeWrite ? denyWrite(`Project Dev Agent：${error.message}`)
        : { systemMessage: "Project Dev Agent：修改结果的实际工作树未能核验。请检查目标目录，再核对本轮任务。" });
    }
    const failure = hookFailure(error, stage);
    diagnostic.decision = failure.outcome === "skipped" ? "skip" : input.hook_event_name === "PreToolUse" && write ? "deny" : "degraded";
    diagnostic.required_action = failure.reason === "PROJECT_OUTSIDE_WORKSPACE" ? "review_scope" : diagnosticAction(failure.reason);
    diagnostic.cause_code = diagnosticCause(error);
    await record("hook.finished", { ...event, ...(project ? { project } : {}), ...failure, duration: performance.now() - started });
    if (failure.reason === "NOT_GIT_WORKTREE") return await complete({});
    if (failure.reason === "PROJECT_OUTSIDE_WORKSPACE") return await complete({ systemMessage: "Project Dev Agent：当前项目不在已配置工作范围，插件未参与本轮。请按用户选择调整项目范围；不会自动扩大配置。" });
    if (input.hook_event_name === "PreToolUse" && write)
      return await complete(denyWrite(`Project Dev Agent：修改前检查未完成（${failure.reason}）。先核对 project_prepare、运行设置和当前任务，再重试；不能把本轮记为已参与。`));
    return await complete({ systemMessage: `Project Dev Agent：项目辅助未就绪（${failure.reason}），本轮不能记为已参与；请核对插件状态。` });
  }
}
