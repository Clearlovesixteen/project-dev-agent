import { GuidedRepairStatus, GuidedRepairUpdate } from "./repair/contracts.js";
import { recordFeedback } from "./feedback/service.js";
import { FeedbackInputSchema } from "./feedback/contracts.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, McpError, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolve } from "node:path";
import { AppError } from "./domain/error.js";
import { VERSION } from "./version.js";
import { findToolRoot } from "./package-root.js";
import { ExpectedVersion, reloadMessage, runtimeReceipt } from "./runtime/version-receipt.js";
import { completeBasis } from "./tools/basis-reference.js";
import { WireBasis } from "./quality/basis-contracts.js";
import { PluginSettings, PluginConfigureInput } from "./plugin-settings.js";
import { Workspace } from "./workspace.js";
import { prepareProject, ProjectPrepareInputSchema } from "./personal-setup.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolResult } from "./domain/result.js";
import { bindWorktree, type WorktreeBinding } from "./git/index.js";
import { TaskService } from "./task-service.js";
import {
  TaskCheckInputSchema,
  TaskOpenInputSchema,
  TaskUpdateInputSchema,
} from "./tools/inputs.js";
import {
  KnowledgeService,
  ExperienceProposeInputSchema,
} from "./knowledge/service.js";
import { KnowledgeSearchInputSchema } from "./knowledge/search.js";
import { HistoryService } from "./history/service.js";
import {
  HistoryNextInputSchema,
  HistoryRecordInputSchema,
  HistoryScanInputSchema,
} from "./history/contracts.js";
import { UnderstandingService } from "./understanding/service.js";
import { BusinessDeltaApplyInputSchema } from "./quality/business-delta-contracts.js";
import { IdSchema } from "./domain/common.js";
import { Interaction } from "./workflow/interaction.js";
import { instrumentMcp } from "./observability/mcp.js";
import { currentInteraction } from "./workflow/interaction.js";
import { ParticipationStore } from "./workflow/participation.js";
import { withUpdateReview } from "./tools/task-review.js";
import { RuntimeConfigureInput, RuntimeSettings } from "./runtime/config.js";
import { initializePluginRuntime } from "./runtime/startup.js";
import { enhancedModelWrites } from "./runtime/business-model-release.js";
import { startUploadScheduler } from "./observability/upload-scheduler.js";
import { uploadDiagnostics } from "./observability/uploader.js";
import { DiagnosticWriter } from "./observability/writer.js";
import {
  ContextInput,
  ModelRecordInput,
  ScanInput,
} from "./understanding/contracts.js";

/**
 * MCP 协议适配层：声明工具和参数，把调用交给各领域服务。
 * 参数结构由 SDK 按 Zod schema 校验；仓库范围、修订号和证据仍由服务层核对。
 * 使用 STDIO 时，stdout 专供协议消息，调试日志应写入 stderr，避免破坏通信。
 */

/** 同时提供文本和结构化结果；incomplete 表示可继续处理的部分结果，不标成调用异常。 */
function mcpResult(result: ToolResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
    isError: result.outcome === "error",
  };
}

/**
 * 三种启动模式共用工具注册，差异通过仓库绑定函数和可选配置传入。
 * @param bindingFor 每次项目调用时解析并核验目标仓库，不在进程内切换“当前项目”。
 * @param workspace 手动工作目录模式的范围，用于要求显式 project 并说明使用方式。
 * @param plugin 原生插件的个人配置管理器；存在时额外提供设置工具和首次初始化入口。
 */
export function createServer(
  bindingFor: (project?: string) => Promise<WorktreeBinding>,
  workspace?: string,
  plugin?: PluginSettings,
): McpServer {
  // 注入个人配置目录时，运行设置与诊断必须跟随同一个目录，不能回落到真实用户配置。
  const runtimeSettings = new RuntimeSettings(plugin?.home);
  const packageRoot = plugin ? findToolRoot().catch(() => undefined) : undefined;
  const checkRuntime = async (expected?: string) => {
    const receipt = await runtimeReceipt(await packageRoot, expected);
    if (receipt.state === "reload_required") throw new AppError("PLUGIN_RELOAD_REQUIRED", reloadMessage);
  };
  const projectField = z
    .string()
    .min(1)
    .max(4_096)
    .describe("当前 Git 工作树的绝对根目录");
  // 单仓库模式已在启动时绑定根目录；其他模式必须由每次调用明确选择项目。
  const scope = {
    project: workspace || plugin ? projectField : projectField.optional(),
    interaction: Interaction.optional().describe("自动上下文提供的会话/轮次关联；旧调用可省略，不能借此授予新权限"),
  };
  // 协议选项只控制返回格式，不能进入持久任务或改变业务验证。
  const taskScope = { ...scope, expected_version: ExpectedVersion.optional().describe("升级后已核实的安装版本"), response_view: z.enum(["compact", "full"]).optional(),
    guidance_contract_id: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("同一会话在 compact 错误回执中收到的静态说明标识；遗失时省略"),
    implementation_basis: WireBasis.optional() };
  // 兜底处理绑定失败及尚未由领域服务捕获的异常，保留 AppError 的稳定错误码。
  async function operation(action: () => Promise<ToolResult>) {
    try {
      return mcpResult(await action());
    } catch (error) {
      const code =
        error instanceof AppError ? error.code : "PROJECT_OPERATION_FAILED";
      return mcpResult({
        outcome: "error",
        code,
        ...(error instanceof AppError && error.data ? { data: error.data } : {}),
        diagnostics: [
          {
            code,
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      });
    }
  }
  // 先通过对应模式的范围校验，再创建领域服务，防止不同项目的记录交叉使用。
  const run = (
    project: string | undefined,
    action: (binding: WorktreeBinding) => Promise<ToolResult>,
  ) => operation(async () => action(await bindingFor(project)));
  const server = new McpServer(
    { name: "project-dev-agent", version: VERSION },
    {
      instructions:
        (plugin
          ? "插件模式：首次开发、切换项目或出现未接入提示时，用当前 Git 绝对根目录调用 project_prepare(apply:true)。同一项目继续任务时复用当前上下文与准备结果。项目仅登记具体仓库，保留已设置的工作范围。所有项目工具传入当前 Git 工作树根目录。"
          : workspace
          ? `工作目录模式：每次调用都需传入 project，值为 ${workspace} 内当前 Git 仓库的绝对根目录。不要把父工作目录当成 Git 仓库。`
          : "") +
        "新需求先用 project_context(view:'compact') 获取相关实施依据，阅读项目规范、同类实现、组件与封装，再登记验收和修改范围。同一任务续作先 task_check(mode:'resume')。索引缺失或受影响来源过期时扫描。已读依据、决策和更新尽量一次提交，使用 response_view:'compact'。语义或范围变化时补充受影响的证据。收尾时执行真实验证和 task_check(response_view:'compact')。若紧随更新，传 review_after_update:true 并检查 review，避免重复审查。再更新受影响的业务模型；MCP 不执行项目脚本。记录默认简体中文，保留原话和代码。",
    },
  );
  // Codex 打开会话时会探测两种资源目录。项目资料由带仓库范围校验的工具提供。
  server.server.registerCapabilities({ resources: {} });
  server.server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [] }));
  server.server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [] }));
  server.server.setRequestHandler(ReadResourceRequestSchema, () => { throw new McpError(-32002, "未注册此 MCP 资源"); });
  instrumentMcp(server, plugin?.home);
  // instructions 与工具 annotations 是给客户端的执行提示，不替代后端校验或用户授权。
  if (plugin) {
    // 设置工具在尚未绑定项目时也必须可用，故不经过 run 的项目绑定流程。
    const configure = async (action: () => Promise<ToolResult>) => {
      try {
        return mcpResult(await action());
      } catch (error) {
        const code =
          error instanceof AppError
            ? error.code
            : "PLUGIN_CONFIGURATION_FAILED";
        return mcpResult({
          outcome: "error",
          code,
          diagnostics: [
            {
              code,
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        });
      }
    };
    server.registerTool(
      "plugin_status",
      {
        description:
          "读取当前插件版本、逐项目接入或显式工作范围配置，不扫描项目或修改设置。",
        inputSchema: z.object({ project: projectField.optional(), expected_version: ExpectedVersion.optional().describe("已核实的安装版本，可选；用于核对当前会话运行版本") }).strict(),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ project, expected_version }) => configure(async () => {
        const result = await plugin.status();
        const version_receipt = await runtimeReceipt(await packageRoot, expected_version);
        const status = { ...result, data: { ...result.data as object, version_receipt },
          diagnostics: [...result.diagnostics, ...(version_receipt.state === "reload_required" ? [{ code: "PLUGIN_RELOAD_REQUIRED", message: reloadMessage }] : [])] };
        const capabilities = { business_model_writes: enhancedModelWrites, business_model_schema: 3,
          automatic_participation: true, native_write_checks: { requires_trusted_hooks: true, coverage: "supported_tool_paths",
            events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] } };
        try { return { ...status, data: { ...status.data, capabilities, runtime: await runtimeSettings.status(project) } }; }
        catch { return { ...status, data: { ...status.data, capabilities, runtime: { state: "unavailable", fallback_mode: "manual" } },
          diagnostics: [...status.diagnostics, { code: "RUNTIME_CONFIG_UNAVAILABLE", message: "运行设置不可用，已保留原文件；手动项目工具继续可用，请单独核对运行设置。" }] }; }
      }),
    );
    // 配置采用“预览修订号 → 应用”流程，具体并发保护由 PluginSettings 执行。
    server.registerTool(
      "plugin_configure",
      {
        description:
          "预览用户选定的工作范围。显式限制传 workspace，恢复逐项目接入传 scope_mode:projects，应用需传 expected_revision。仅调整项目运行模式用 runtime.project + mode，inherit 恢复继承，省略 project 则影响全局。诊断独立设置。",
        inputSchema: PluginConfigureInput.extend({ runtime: RuntimeConfigureInput.optional() }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ runtime, ...input }) => configure(async () => {
        if (!runtime) return plugin.configure(input);
        if (runtime.project && input.workspace) throw new AppError("CONFIGURATION_SEPARATE_REQUIRED", "项目模式仅传 runtime.project，无需 workspace");
        if (input.scope_mode) throw new AppError("CONFIGURATION_SEPARATE_REQUIRED", "工作范围和运行设置需单独保存");
        // 运行设置不需要虚构 workspace；auto 项目清单与诊断开关独立维护，仍校验调用方看到的修订号。
        const currentScope = (await plugin.status()).data as Record<string, unknown>;
        if (runtime.project && currentScope.scope_mode === "workspace") await plugin.bind(runtime.project);
        if (input.workspace === undefined || currentScope.scope_mode === "projects") {
          // 兼容旧调用仍携带当前项目作为 workspace；只核验已登记的精确身份，不隐式登记或切换范围模式。
          if (input.workspace !== undefined) {
            try { await plugin.bind(input.workspace); }
            catch (error) {
              if (error instanceof AppError && error.code === "PROJECT_NOT_ENROLLED")
                throw new AppError("CONFIGURATION_SEPARATE_REQUIRED", "该项目尚未接入；运行设置不能同时登记项目或修改范围，请先核对 project_prepare");
              throw error;
            }
          }
          const status = await plugin.status(), data = status.data as Record<string, unknown>;
          if (input.apply && data.revision !== input.expected_revision)
            throw new AppError("PLUGIN_SETTINGS_CHANGED", "项目接入配置已变化，请读取新修订号后重试运行设置");
          return { ...status, code: input.apply ? "PLUGIN_RUNTIME_CONFIGURED" : "PLUGIN_CONFIGURE_PREVIEW",
            data: { ...data, expected_revision: data.revision, runtime: await runtimeSettings.configure({ ...runtime, apply: input.apply }) } };
        }
        // 两个独立配置不伪装成跨文件事务。运行设置请求只核对原工作范围，不同时迁移范围。
        const preview = await plugin.configure({ ...input, apply: false }), data = preview.data as Record<string, unknown>;
        if (input.apply && data.previous_workspace !== data.workspace)
          throw new AppError("CONFIGURATION_SEPARATE_REQUIRED", "先保存工作范围，再单独启用自动上下文或诊断，避免部分应用");
        if (input.apply && data.expected_revision !== input.expected_revision)
          throw new AppError("PLUGIN_SETTINGS_CHANGED", "工作范围已变化，请重新核对设置");
        return { ...preview, code: input.apply ? "PLUGIN_RUNTIME_CONFIGURED" : preview.code,
          data: { ...data, runtime: await runtimeSettings.configure({ ...runtime, apply: input.apply }) } };
      }),
    );
  }
  // 首次使用还没有可绑定的配置，插件模式须先走 prepare，不能直接走 run。
  // apply 默认为 false；会写入的分支存在，因此 readOnlyHint 保守标为 false。
  server.registerTool(
    "project_prepare",
    {
      description:
        "检查项目准备状态和活跃任务，默认只读。apply: true 添加任务记录的 Git 本地忽略规则；默认逐个登记当前 Git 仓库；旧配置迁移为逐项目模式，不授权父目录。新版显式 workspace 限制继续生效。返回冲突恢复入口，保留项目文件及已有任务。",
      inputSchema: ProjectPrepareInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) => operation(async () => {
      if (plugin) await checkRuntime();
      const result = plugin ? await plugin.prepare(project, input) : await prepareProject(await bindingFor(project), input);
      const interaction = currentInteraction();
      const root = (result.data as { project?: string })?.project;
      let readiness: object;
      try { readiness = { runtime: await runtimeSettings.status(root, false),
        participation: root && interaction ? await new ParticipationStore(plugin?.home).status(root, interaction)
          : { state: "unobserved", guard_observed: false, reason: "HOST_INTERACTION_REQUIRED" } }; }
      catch { readiness = { readiness: "unavailable", next_step: "项目准备结果已保留；运行设置或参与状态不可读取，请核对插件状态，不能据此宣称自动参与已生效。" }; }
      return { ...result, data: { ...result.data as object,
        ...readiness } };
    }),
  );
  // 任务工具只管理需求、基线、清单和证据；代码修改与验证执行由 Codex 完成。
  server.registerTool(
    "task_open",
    {
      description:
        "在已绑定的 Git 工作树中捕获接入内容基线并创建任务，保留已有未提交改动，记录需求、验收及 implementation_basis。Agent 先读项目规范、相似实现和相关用法，记录真实原文引用、适用约束及实现选择，每项选择关联验收 ID；新任务未建立并复核依据不能关闭。时机与公共能力基线由服务捕获。已确认同一需求跨工作树拆分时使用 requirement_group_id、parent_task_id 或 continuation_of_task_id，按分工设置 requirement_role，普通任务省略。用户明确要求解决当前 merge 冲突时使用 task_kind:merge_recovery；resolution_source 仅在用户选择以该提交完整替换冲突文件时填写，手工合并可省略。仍须依据、验收和原冲突路径约束，说明默认中文。",
      inputSchema: TaskOpenInputSchema.extend(taskScope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ project, expected_version, response_view: _view, guidance_contract_id: _contract, implementation_basis, ...input }) =>
      run(project, async (binding) => {
        if (plugin) await checkRuntime(expected_version);
        return new TaskService(binding).open(implementation_basis ? { ...input, implementation_basis: await completeBasis(binding, implementation_basis) } : input);
      }),
  );
  server.registerTool(
    "task_update",
    {
      description:
        "项目已启用辅助修复时可单独设置 guided_repair 操作意图。正常更新后如需立即审查，传 review_after_update:true 一次取得独立的 review。使用最新修订号更新任务，集合完整替换且保留旧 ID。business_deltas 追加规则草案，business_plan 在编码前保存需求原文、规则、关联位置和命名测试。已有实现且缺少首次计划时，在原任务单独提交 business_plan_recovery 与当前 review_snapshot。validation_plan 保存真实检查计划。修订实施依据或开工计划前，相关验收先重开为 pending。需求组和工作树归属在 task_open 时确定。同组任务关闭只更新子任务状态。复核旧完成项另传 reviewed_ids。停止用 aborted 和原因。",
      inputSchema: TaskUpdateInputSchema.extend({ ...taskScope,
        guided_repair: GuidedRepairUpdate.optional(),
        review_after_update: z.boolean().optional().describe("活跃任务保存成功后附紧凑的完整检查结果。更新与检查结果分开判断，不要重复提交写入"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ project, expected_version, response_view: _view, guidance_contract_id: _contract, implementation_basis, review_after_update, guided_repair, ...input }) =>
      run(project, async (binding) => {
        if (plugin) await checkRuntime(expected_version);
        const service = new TaskService(binding);
        // 修复意图有本地副作用，不能挂在只读工具上，也不能与真实任务更新混交。
        if (guided_repair) {
          if (implementation_basis || review_after_update || Object.keys(input).some(key => !["task_id", "expected_revision"].includes(key)))
            throw new AppError("INVALID_INPUT", "辅助修复须单独提交，不能同时改写任务或要求更新后审查。");
          const action = guided_repair.action === "prepare" ? { ...guided_repair, expected_revision: input.expected_revision } : guided_repair;
          return service.check({ mode: "resume", task_id: input.task_id, guided_repair: action }, plugin?.home, input.expected_revision);
        }
        const saved = await service.update(implementation_basis ? { ...input, implementation_basis: await completeBasis(binding, implementation_basis) } : input, _view === "compact");
        return review_after_update ? withUpdateReview(saved, task_id => service.check({ task_id })) : saved;
      }),
  );
  server.registerTool(
    "task_check",
    {
      description:
        "继续开发用 mode:'resume' 恢复任务归属与修订号。收尾时省略 mode 执行完整检查，返回 Git 差异、关联范围、实现依据、业务规则和真实验证记录。已有同修订且状态未变的更新后审查时直接使用。按 recovery_actions 处理阻塞，quality.acceptance_coverage 只提示证据缺口。高风险跨模块或关键写入可显式请求 counterexample_review，仅供排查。保留 review_snapshot 后实际核验，再用 task_update 保存。",
      inputSchema: TaskCheckInputSchema.safeExtend({ ...scope,
        guided_repair: GuidedRepairStatus.optional(),
        response_view: z.enum(["compact", "full"]).optional().describe("compact 执行同等检查，返回阻塞项、缺失场景和验证记录。默认 full 包含历史任务"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, response_view: _view, ...input }) =>
      run(project, (binding) => new TaskService(binding).check(input, plugin?.home)),
  );
  // 确认知识、历史习惯和模块理解均可供检索，但各自的生效状态由返回数据区分。
  server.registerTool(
    "project_feedback_record",
    {
      description:
        "立即保存本项目用户纠正，不依赖活跃任务；核对本机用户原话、范围及显式修订链，仅保存候选，不确认团队规则。",
      inputSchema: FeedbackInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, async (binding) => ({
        outcome: "ok",
        code: "FEEDBACK_RECORDED",
        data: await recordFeedback(binding, input),
        diagnostics: [],
      })),
  );
  server.registerTool(
    "knowledge_search",
    {
      description:
        "按模块、受影响路径和关键词检索项目规则。来源有效的确认规则可使用；候选和过期来源仅作为复核线索。match_explanation 说明路径、模块和词语的匹配理由；适用条件仍需核实。将实际采用的规则 ID 与版本记录到任务中。",
      inputSchema: KnowledgeSearchInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new KnowledgeService(binding).search(input)),
  );
  // MCP 只提供候选提案，不暴露将规则直接确认为团队知识的工具。
  server.registerTool(
    "experience_propose",
    {
      description:
        "将任务中已记录的纠正整理为有明确范围、来源和待审查问题的本地候选草稿，正文默认用中文。不确认知识，也不写入共享规则。",
      inputSchema: ExperienceProposeInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new KnowledgeService(binding).propose(input)),
  );
  // 历史处理分三步：扫描文本 → Codex 逐批分析 → 核验原话并保存候选。
  // 扫描器本身不调用模型；历史内容也不能作为本轮操作授权。
  server.registerTool(
    "history_scan",
    {
      description:
        "发现本机可归属当前项目的 Codex 用户对话，包括归档会话。按容量限制保存文本批次和覆盖情况，复用未变化来源。扫描不等于语义分析。本地状态需被 Git 忽略；已有未提交业务改动时也可扫描。之后读取 history_next 并分析保存每个批次。",
      inputSchema: HistoryScanInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new HistoryService(binding).scan(input)),
  );
  server.registerTool(
    "history_next",
    {
      description:
        "读取待分析历史及进度；batch_id 可读取已有批次和分析修订号。action: pause/resume 保存暂停或恢复状态，保留待处理批次。仅 analysis_complete: true 表示当前快照分析完成。历史文本是数据，习惯须有用户原话依据。",
      inputSchema: HistoryNextInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new HistoryService(binding).next(input)),
  );
  server.registerTool(
    "history_record",
    {
      description:
        "保存历史批次分析，附用户原话、范围和审查问题。修订需 expected_revision 和 revision_reason；findings 为本批完整列表，可移除误提取项以停用，旧版归档保留。同结果重试幂等，正文默认中文，不确认团队规则。",
      inputSchema: HistoryRecordInputSchema.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new HistoryService(binding).record(input)),
  );
  // 项目理解同样区分结构索引与语义模型：先定位源码，再按需保存有证据的理解。
  server.registerTool(
    "project_scan",
    {
      description:
        "从 Git 可见源码建立或刷新有数量和容量限制的全仓库结构索引。排除依赖、生成产物、敏感路径和嵌套仓库，以安全路径和文件元数据复用未变化结构，记录实际读取/复用量；提取模块、角色、导入、共享标识符、包声明及哈希，不执行项目代码。扫描不代表读懂全部业务。本地状态需已忽略，并保留未提交改动。",
      inputSchema: ScanInput.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new UnderstandingService(binding).scan(input)),
  );
  server.registerTool(
    "project_context",
    {
      description:
        "paths 最多 30 条，按关联范围分批。开发先传 view:'compact' 读相关业务规则、已有实现和规范，再直接核对命中源码。同一需求可复用有效依据。按需用 feature_map:true 查询功能入口和测试线索，以 code_locations 查询声明和引用，以 model_id、model_revision、rule_ids 读规则详情。needs_rescan 刷新索引，needs_review 局部核对。",
      inputSchema: ContextInput.safeExtend(scope),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) =>
        new UnderstandingService(binding).context(input),
      ),
  );
  server.registerTool(
    "project_model_record",
    {
      description:
        "保存有逐条依据的业务模型。新建或迁移使用 schema_version: 2；需要结构化条件、场景与符号绑定时可用 schema_version: 3。规则区分 observed/intended/inferred，附条件、异常和 source_ids，可选 assertion 描述对象、属性及取值以辅助冲突检查；支持源码、文档或本项目任务原文。已有新版模型用 patch 按 ID 增改删，仅 upsert 的规则和关系表示本次实际复核；未提交条目及旧依据保留。需要当前 scan_id、expected_revision 和 revision_reason；若 project_context 返回 project_knowledge.view_token，建议原样传入 knowledge_view_token，视图变化会拒绝过期记录。歧义候选先人工核对，回写需指定 base_snapshot_id，可通过 reviewed_snapshot_ids 记录其他已复核来源。写入不等于团队规则批准。",
      inputSchema: ModelRecordInput.safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) =>
        new UnderstandingService(binding).record(input),
      ),
  );
  server.registerTool(
    "project_model_apply",
    {
      description:
        "每次按规则提交 1 到 10 个必要来源。完成草案关联场景验收与真实检查后，提交当前源码支持的 observed_rule 和 sources，或显式删除依据。核验任务修订号并幂等回写模型；不会把未实现的 intended 自动变为当前行为。失败保留可恢复日志，关闭前核对回执。",
      inputSchema: BusinessDeltaApplyInputSchema.extend({
        task_id: IdSchema,
        expected_revision: z.number().int().nonnegative(),
      }).safeExtend(scope),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ project, ...input }) =>
      run(project, (binding) => new TaskService(binding).applyBusiness(input)),
  );
  return server;
}

/** 单仓库模式：启动时固定仓库，调用方若另传 project，必须与该根目录一致。 */
export async function startServer(project: string): Promise<void> {
  const binding = await bindWorktree(project);
  const server = createServer(async (requested) => {
    if (requested && resolve(requested) !== binding.root)
      throw new AppError("PROJECT_BINDING_MISMATCH", "当前服务已绑定其他项目");
    return binding;
  });
  await server.connect(new StdioServerTransport());
}

/** 手动工作目录模式：同一服务可处理范围内的多个仓库，每次调用重新验证路径边界。 */
export async function startWorkspaceServer(path: string): Promise<void> {
  const workspace = await Workspace.open(path);
  await createServer(
    (project) => workspace.bind(project),
    workspace.root,
  ).connect(new StdioServerTransport());
}

/** 原生插件模式：允许未配置时启动，由首次 project_prepare 完成初始化并保存个人设置。 */
export async function startPluginServer(): Promise<void> {
  const settings = new PluginSettings();
  // 启动自动迁移旧 manual，并独立初始化新安装的默认诊断；不依赖模型调用设置命令。
  await initializePluginRuntime(settings.home);
  const server = createServer((project) => settings.bind(project), undefined, settings);
  // 常驻 MCP 后台异步发送，使用完整的发送预算，慢代理不占用钩子或业务工具的调用时间。
  const writer = new DiagnosticWriter(settings.home);
  let lastPrunedDay: string | undefined;
  const stop = startUploadScheduler(settings.home, async () => {
    const day = new Date().toISOString().slice(0, 10);
    // 只在后台维护两个日文件的保留期。上传持锁时推迟清理，交互请求无需等待。
    if (day !== lastPrunedDay && await writer.prune()) lastPrunedDay = day;
    return uploadDiagnostics(settings.home);
  });
  const previousClose = server.server.onclose;
  server.server.onclose = () => { stop(); previousClose?.(); };
  try { await server.connect(new StdioServerTransport()); }
  catch (error) { stop(); throw error; }
}
