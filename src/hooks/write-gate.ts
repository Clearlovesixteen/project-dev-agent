import { createHash } from "node:crypto";
import type { WorktreeBinding } from "../git/index.js";
import { assertBaseline, assertStateIgnored } from "../git/index.js";
import { TaskStore } from "../storage/task-store.js";
import { ParticipationStore } from "../workflow/participation.js";
import { Interaction, interactionOwner, isTaskCollaborator, type InteractionContext } from "../workflow/interaction.js";
import { checkWriteReferences } from "../quality/implementation-basis.js";
import { denyWrite, type NativeHookInput } from "./contracts.js";
import { projectTool, toolArguments, inspectTool } from "./tool-policy.js";
import { mergeRecoveryWrite, savedValidation } from "./merge-recovery-gate.js";
import type { DiagnosticContext } from "../observability/diagnostic-context.js";
import { diagnosticAction, diagnosticCause } from "./diagnostic-context.js";
import { modificationScope } from "../quality/business-plan.js";
import { businessPlanRequired } from "../quality/business-plan-policy.js";
import { reviewSnapshot } from "../git/review-snapshot.js";
import { plannedModelWriteIssues } from "./planned-model-write.js";
import { domainGuidance } from "../tools/task-guidance.js";
import { guardProgress, recoveryHint, contextRequest } from "./guard-progress.js";
import { refreshForWrite } from "../context/refresh.js";
import { guidanceEnabled } from "../runtime/guidance-release.js";

// 续用与新会话归档冲突时不发布写入回执，交由调用方按新身份恢复。
class RefreshSuperseded extends Error {}

function inputStaging(input: NativeHookInput, targets: readonly string[]) {
  return input.tool_name === "apply_patch" && targets.length > 0
    && targets.every(path => /^\.project-dev\/local\/inputs\/[a-zA-Z0-9_.-]+\.json$/.test(path));
}

/** 相同宿主轮次重试复用 operation_id，不能把另一个会话的任务自动据为己有。 */
function operationId(project: string, interaction: InteractionContext, requirement: unknown): string {
  const value = createHash("sha256").update(JSON.stringify([project, interaction.session_id, interaction.actor_id ?? "main", interaction.turn_id, requirement])).digest("hex");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}`;
}

/** 只补本插件参数的会话关联；不替换 project、需求、修订号，也不改其他插件。 */
export function nativeToolIdentity(input: NativeHookInput, project: string, interaction: InteractionContext) {
  const tool = projectTool(input.tool_name), args = toolArguments(input);
  if (!tool || !args) return undefined;
  const existing = args.interaction === undefined ? undefined : Interaction.safeParse(args.interaction);
  if (existing && !existing.success) return denyWrite("Project Dev Agent：interaction 格式无效，请保留宿主提供的会话身份后重试。");
  const prior = existing?.success ? existing.data : undefined;
  if (prior && (prior.session_id !== interaction.session_id || (prior.actor_id ?? "main") !== (interaction.actor_id ?? "main")))
    return denyWrite("Project Dev Agent：本次调用的会话身份与宿主不符，不能接管其他聊天任务。请使用当前会话身份重试。");
  const next = { ...prior, ...interaction,
    ...(tool === "task_open" && interaction.turn_id && !prior?.operation_id ? { operation_id: operationId(project, interaction, args.requirement) } : {}) };
  if (JSON.stringify(prior) === JSON.stringify(next)) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...args, interaction: next } } };
}

/** 原生工具检查只读项目状态；不替用户运行脚本、修改代码、终止任务或扩大工作范围。 */
export async function checkProjectWrite(input: NativeHookInput, binding: WorktreeBinding, interaction: InteractionContext, home: string,
  pluginRoot: string, diagnostic: DiagnosticContext, targets: readonly string[] = [], targetResolution: "known" | "unknown" | "not_applicable" = "not_applicable",
  analysis = inspectTool(input, pluginRoot)): Promise<{ output: Record<string, unknown>; reason: string; ready: boolean; task?: string; coverage?: "observed" | "partial" }> {
  const kind = analysis.kind;
  if (!kind) return { output: {}, reason: "READ_ONLY_OR_UNSUPPORTED", ready: false };
  const uncertain = analysis.decision?.classification === "unknown"
    ? "当前复杂命令尚不能可靠确认是否只读。仅需阅读时，保持原意拆分为可判定的读取步骤；实际修改仍须完成准备。" : "";
  const store = new ParticipationStore(home);
  let observedTask: string | undefined, revision: number | undefined;
  let observedState: Awaited<ReturnType<ParticipationStore["read"]>>;
  const scope = () => ({ task: observedTask, revision, generation: observedState?.generation, context: observedState?.context_id });
  const stop = async (reason: string, instruction: string) => {
    diagnostic.decision = "deny";
    diagnostic.required_action = reason === "TASK_BINDING_REQUIRED" && diagnostic.task_state === "not_bound" ? "check_task"
      : reason === "TASK_TURN_REVIEW_REQUIRED" && !interaction.turn_id ? "review_runtime" : diagnosticAction(reason);
    const progress = await guardProgress(store, binding, interaction, input, diagnostic, scope(), reason);
    return { output: denyWrite(`Project Dev Agent：${uncertain}${instruction}\nproject=${binding.root}。${recoveryHint(progress, reason, targets)}`), reason, ready: false, ...(observedTask ? { task: observedTask } : {}) };
  };
  diagnostic.stage = "state";
  try { await assertStateIgnored(binding); }
  catch { return stop("PROJECT_SETUP_REQUIRED", guidanceEnabled()
    ? "当前项目未就绪。先用本工作树调用 project_prepare(apply:true)，按准备结果继续。"
    : "当前项目未就绪。先调用 project_prepare(apply:true)，再 project_scan、project_context 和 task_open。"); }
  // 正式 CLI 的工具输入文件是受控中转，不是任务存储。仅允许 inputs/*.json，
  // 不放行对 tasks、模型、检查结果或任意业务路径的直接写入。
  if (inputStaging(input, targets)) { diagnostic.decision = "allow"; diagnostic.required_action = "none"; return { output: {}, reason: "PLUGIN_INPUT_STAGING", ready: true, coverage: "partial" }; }
  diagnostic.stage = "context";
  const state = observedState = await store.read(binding.root, interaction, binding.branch);
  diagnostic.context_state = !state || !state.context_at ? "missing" :
    !state.context_ready || state.branch !== binding.branch || state.context_at > Date.now()
      || (state.context_task && state.context_task !== state.task_id) ? "not_ready" :
    Date.now() - state.context_at > 30 * 60_000 ? "expired" : "ready";
  const tasks = new TaskStore(binding.root);
  diagnostic.stage = "task";
  // 先识别已确认的归属冲突。缺上下文时只做有界查找，不能拖住恢复提示或放行写入。
  const task = diagnostic.context_state === "ready" ? await tasks.active(binding.branch)
    : await tasks.active(binding.branch, AbortSignal.timeout(250)).catch(() => null);
  if (task) {
    observedTask = task.id; revision = task.revision; diagnostic.task_phase = task.phase;
    diagnostic.task_kind = task.workspace_baseline?.merge_recovery ? "merge_recovery" : "development";
    diagnostic.stage = "owner";
    const owner = interactionOwner(interaction);
    const contributor = !task.workspace_baseline?.merge_recovery && isTaskCollaborator(task, interaction);
    const otherOwner = !contributor && task.owner && (task.owner.session_id !== owner.session_id || task.owner.actor_id !== owner.actor_id);
    diagnostic.task_state = !task.owner ? "unowned" : otherOwner ? "other_owner" : "owned";
    // 归属只代表已登记身份，不能推断对方正在编辑，也不能替用户决定开新工作树。
    if (otherOwner) return stop("TASK_SESSION_MISMATCH",
      `本分支任务属于另一聊天（任务 ${task.id}）。先核对是否延续原需求。续作请回原会话，独立需求再确认是否另用工作树或由原会话挂起。不得自动接管或新建工作树。`);
  } else if (task === undefined) diagnostic.task_state = "missing";
  // 明确无法核对目标时，查上下文或建任务都不能改变判定。先给有效的替代动作。
  // 正式验证入口和冲突恢复另有精确的命令核验，不能被提前拒绝。
  const validation = !!task && kind === "shell" && savedValidation(analysis.words, input, binding, task, pluginRoot);
  if (kind === "shell" && targetResolution === "unknown" && task !== null && !task?.workspace_baseline?.merge_recovery && !validation) {
    diagnostic.stage = "target"; diagnostic.target_scope = "unknown";
    // 已确认无任务时一次说清两个条件。只读操作不需要建任务，创建任务也不会放行未知目标。
    const missing = task === undefined ? "本分支没有活跃任务。仅在确认需要修改时，先按目标查询项目依据并登记任务和范围。" : "";
    return stop("WRITE_TARGET_UNKNOWN", "无法可靠识别 shell 写入目标。" + missing +
      "请拆成明确的单文件修改命令，或使用 apply_patch 并提供标准文件头。不能按未知目标放行。");
  }
  if (diagnostic.context_state === "expired" && state && task) {
    // 确认旧任务有续用凭据时，先引导本轮轻量续接。不能用上下文查询代替显式任务确认。
    if (state.context_proof && state.task_id === task.id && state.context_task === task.id &&
      !task.workspace_baseline?.merge_recovery && interaction.turn_id && state.last_turn !== interaction.turn_id) {
      diagnostic.stage = "turn"; diagnostic.task_state = "not_confirmed_this_turn";
      return stop("TASK_TURN_REVIEW_REQUIRED", '本轮尚未核对任务。仅在延续同一需求时先 task_check(mode="resume")，原有依据将按本次修改目标复核。');
    }
    diagnostic.context_refresh = await refreshForWrite(binding, task, state, interaction, home, targets);
    if (diagnostic.context_refresh === "reused") diagnostic.context_state = "ready";
  }
  if (!state || diagnostic.context_state !== "ready") {
    diagnostic.stage = "context";
    const explanation = { missing: "当前工作树、分支和执行者没有有效的实现依据查询记录。", expired: "当前工作树的实现依据查询已过期。",
      not_ready: "当前工作树的实现依据查询尚未返回可用的项目结构。" }[diagnostic.context_state as "missing" | "expired" | "not_ready"];
    // 详情查询不会签发实现依据，避免反复查询同一个模型或重复全仓扫描。
    return stop("CONTEXT_QUERY_REQUIRED", `${explanation ?? ""}用当前会话在本工作树调用 ${contextRequest(targets)}，传入目标 paths 并核对 implementation_context。仅索引缺失或过期才 project_scan。已查询时先核对目录、分支和执行者，模型详情查询不能代替实现依据。`);
  }
  if (!task) return stop("TASK_BINDING_REQUIRED", "本分支没有活跃任务。用 task_open 保存需求、验收和实现依据。若已明确要求处理当前合并冲突，使用 task_kind=merge_recovery，不能重复创建普通任务。");
  if (state.task_id !== task.id) {
    diagnostic.task_state = "not_bound";
    return stop("TASK_BINDING_REQUIRED", `本会话尚未核对当前任务。若延续同一需求，用 task_check(task_id="${task.id}", mode="resume") 关联当前任务。独立需求不得直接沿用。`);
  }
  // 子执行者必须有自己的项目依据和本轮确认，写入限定为主任务已登记的文件。
  if (isTaskCollaborator(task, interaction) && (targetResolution !== "known" || !targets.length))
    return stop("WRITE_TARGET_UNKNOWN", "协作执行者只能修改主任务已登记的明确文件。动态命令、验证和任务管理交由主会话执行。");
  diagnostic.stage = "turn";
  if (!interaction.turn_id || state.last_turn !== interaction.turn_id) {
    diagnostic.task_state = "not_confirmed_this_turn";
    // 宿主未提供轮次时，重复续接无法补出可信身份。
    if (!interaction.turn_id) return stop("TASK_TURN_REVIEW_REQUIRED", "宿主未提供本轮 turn_id。请核对钩子运行环境，恢复宿主轮次后再继续。不能自行填写轮次或反复续接。");
    return stop("TASK_TURN_REVIEW_REQUIRED", "本轮尚未核对任务。继续同一需求先 task_check(mode=\"resume\")。范围变化时重新查询 project_context 并更新影响清单。");
  }
  diagnostic.stage = "baseline";
  try { await assertBaseline(binding, task); diagnostic.baseline_state = "valid"; }
  catch (error) { diagnostic.baseline_state = "invalid"; diagnostic.cause_code = diagnosticCause(error); return stop("TASK_BASELINE_REVIEW_REQUIRED", "当前任务基线不适用。调用 task_check 查看恢复信息，切回原分支继续，或显式挂起旧任务后建立本分支任务。"); }
  diagnostic.stage = "basis";
  const basis = task.implementation_bases?.at(-1);
  if (!basis) diagnostic.basis_state = "missing";
  if (!basis) return stop("IMPLEMENTATION_BASIS_REQUIRED", "先读取现有能力，使用 task_update.implementation_basis 保存复用、模块化和本次实现选择及原文依据；不要另起已有封装。");
  const references = await checkWriteReferences(binding, task, state.basis_receipt);
  diagnostic.basis_state = references.valid ? "ready" : "stale";
  if (!references.valid) {
    if (!guidanceEnabled()) return stop("IMPLEMENTATION_REFERENCE_STALE", "实现依据来源已失效。重新读取当前源码并追加 implementation_basis，保留原记录。");
    const guidance = domainGuidance("task_update", "IMPLEMENTATION_REFERENCE_STALE", "", {});
    return stop("IMPLEMENTATION_REFERENCE_STALE", `实现依据来源已失效。待复核引用：${references.stale_ids?.join("、") ?? "当前依据"}。${guidance.instruction} 使用 task_update 追加 implementation_basis。`);
  }
  const recoveryGate = await mergeRecoveryWrite(input, binding, task, pluginRoot, diagnostic, targets, analysis);
  if (recoveryGate) return stop(recoveryGate.reason, recoveryGate.instruction);
  const plan = task.business_plans?.at(-1);
  if (!validation && !plan && await businessPlanRequired(binding, task)) {
    const snapshot = await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline);
    if (!snapshot.paths.length) return stop("BUSINESS_PLAN_REQUIRED", "当前需求涉及业务规则。先在原任务登记规则草案，用 task_update.business_plan 绑定原文、范围和命名场景，再修改实现。");
    // 旧任务可以补独立的场景测试。只接受清单内、目标明确且位于原工作范围的测试文件；后续仍执行普通写入检查。
    const testOnly = (kind === "patch" || targetResolution === "known") && targets.length > 0 && targets.every(path =>
      /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)
      && (!task.scope_paths?.length || task.scope_paths.some(scope => path === scope || path.startsWith(scope + "/"))));
    if (!testOnly) return stop("BUSINESS_PLAN_RECOVERY_REQUIRED", "原任务已有实现差异，先完整 task_check。可运行已登记验证，核对差异和命名场景后用 task_update.business_plan_recovery 申请事后复核。");
  }
  if (plan && !task.workspace_baseline?.merge_recovery) {
    diagnostic.stage = "context";
    const issues = await plannedModelWriteIssues(binding, task, plan);
    if (issues.length) return stop("PROJECT_MODEL_REVIEW_REQUIRED", `业务模型需要复核。请读取当前源码和项目视图，核对计划基线后重试。${issues.slice(0, 5).join("、")}`);
  }
  const modelScope = plan ? modificationScope(plan) : undefined;
  const planned = task.change_items.filter(item => item.action === "modify").map(item => item.target_path);
  // 普通任务与冲突恢复共用同一验证入口核验，绑定当前项目、任务和已保存检查。
  // 验证可能在首次修改前运行，不以存在修改清单作为执行已有测试的前置条件。
  diagnostic.stage = "target"; diagnostic.planned_count = Math.min(planned.length, 500);
  if (!planned.length) diagnostic.target_scope = "unplanned";
  if (!planned.length && !validation) return stop("WRITE_SCOPE_REQUIRED", "先用 task_update.change_items 记录本次修改位置、原因和相关验收，保留已有 ID。");
  if (kind === "patch" || targetResolution === "known") {
    const resolvedTargets = targets ?? [];
    diagnostic.target_count = Math.min(resolvedTargets.length, 500); diagnostic.target_scope = "unknown";
    if (!resolvedTargets.length && kind === "patch") return stop("WRITE_TARGET_UNKNOWN", "无法识别补丁目标。请使用标准 apply_patch 文件头或明确的 file_path。");
    for (const target of resolvedTargets) {
      if (!planned.includes(target)) { diagnostic.target_scope = "unplanned"; return stop("WRITE_SCOPE_REQUIRED", `补丁目标 ${target} 尚未记录在本任务修改清单。核对关联范围后追加清单，再重试。`); }
      if (modelScope && !modelScope.has(target)) {
        diagnostic.target_scope = "unplanned";
        return stop("BUSINESS_PLAN_SCOPE_REQUIRED", `补丁目标 ${target} 未获本任务的业务计划允许。先查明与需求的关系，再补充修改依据。`);
      }
    }
    diagnostic.target_scope = "within";
  }
  let disabled = false, reserved = false;
  if (state.repair_intent && kind === "patch") {
    const { reserveRepair } = await import("../repair/hooks.js");
    const result = await reserveRepair(input, binding, interaction, targets, task, state.repair_intent, store, references.receipt);
    if ("denied" in result) return stop("GUIDED_REPAIR_PAUSED", result.denied);
    disabled = result.disabled; reserved = !disabled;
  }
  try {
    if (!reserved) await store.change(binding.root, interaction, binding.branch, next => {
      // 续用期间可能发生会话压缩、重新查询或切换任务，持锁复核身份后再登记写入。
      if (next.generation !== state.generation || !next.context_ready || next.task_id !== task.id ||
        next.phase !== "active" || next.last_turn !== interaction.turn_id || (next.context_task && next.context_task !== task.id) ||
        (diagnostic.context_refresh === "reused" && (next.context_id !== state.context_id || next.context_at !== state.context_at ||
          next.context_task !== task.id || next.repair_intent || next.repair_pending || next.repair_probe)))
        throw new RefreshSuperseded();
      if (disabled) delete next.repair_intent;
      next.guard_seen = true; next.basis_receipt = references.receipt;
      if (input.tool_use_id && !next.pending_tools.includes(input.tool_use_id)) next.pending_tools.push(input.tool_use_id);
    });
  } catch (error) {
    if (!(error instanceof RefreshSuperseded)) throw error;
    diagnostic.stage = "context"; diagnostic.context_refresh = "invalidated"; diagnostic.context_state = "not_ready";
    return stop("CONTEXT_QUERY_REQUIRED", `复核期间参与记录已经变化。核对当前任务与会话，使用 ${contextRequest(targets)} 获取新依据。`);
  }
  await guardProgress(store, binding, interaction, input, diagnostic, scope());
  diagnostic.stage = "ready"; diagnostic.decision = "allow"; diagnostic.required_action = "none";
  return { output: {}, reason: "WRITE_READY", ready: true, task: task.id, coverage: targetResolution === "known" ? "observed" as const : "partial" as const };
}

/** PostToolUse 只证明支持的工具返回了结果，既不等同于产生 Git 差异，也不等同于验收通过。 */
export async function observeWriteResult(input: NativeHookInput, binding: WorktreeBinding, interaction: InteractionContext, home?: string, targets: readonly string[] = [], analysis = inspectTool(input)) {
  if (!analysis.kind || !input.tool_use_id) return false;
  if (inputStaging(input, targets)) return undefined;
  const store = new ParticipationStore(home), state = await store.read(binding.root, interaction, binding.branch);
  if (!state || state.branch !== binding.branch) return false;
  if (state.completed_tools.includes(input.tool_use_id)) return true;
  if (!state.pending_tools.includes(input.tool_use_id)) return false;
  const failed = toolResponseFailed(input.tool_response);
  const repair = state.repair_pending?.tool === input.tool_use_id ? state.repair_pending.intent : undefined;
  if (repair) {
    const { finishRepair } = await import("../repair/hooks.js");
    try { await finishRepair(input, binding, interaction, targets, repair, failed); }
    catch { return "repair_unconfirmed" as const; }
  }
  await store.change(binding.root, interaction, binding.branch, next => {
    // 切换任务后的迟到回调不得改动新任务计数。失败不是成功，也不能永久占用并发槽位。
    if (next.task_id !== state.task_id || next.generation !== state.generation ||
        !next.pending_tools.includes(input.tool_use_id!) || next.completed_tools.includes(input.tool_use_id!)) return;
    if (repair && next.repair_pending?.tool === input.tool_use_id) {
      delete next.repair_pending;
      if (next.repair_intent?.issued === repair.issued) delete next.repair_intent;
    }
    next.pending_tools = next.pending_tools.filter(id => id !== input.tool_use_id);
    if (failed) { next.failed_write_at = Date.now(); return; }
    next.completed_tools = [...next.completed_tools, input.tool_use_id!].slice(-40); next.write_calls++;
  });
  return failed ? "failed" as const : true;
}

/** 宿主明确失败时保留待核对标记，未知结构按兼容路径处理。 */
function toolResponseFailed(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  if (response.is_error === true || response.isError === true || response.success === false) return true;
  if (typeof response.status === "string" && /^(?:error|failed|failure|cancelled|canceled)$/i.test(response.status)) return true;
  return response.error !== undefined && response.error !== null;
}
