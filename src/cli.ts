#!/usr/bin/env node
import { Workspace } from "./workspace.js";
import { toolClient } from "./tools/client.js";
import { TaskStore } from "./storage/task-store.js";
import { baselineContent } from "./git/workspace-baseline.js";
import { assertBaseline } from "./git/index.js";
import { RelativePathSchema } from "./domain/common.js";
import { execFileSync } from "node:child_process";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { RuntimeSettings } from "./runtime/config.js";
import { developerInsights, importedInsights, renderInsights } from "./observability/insights.js";
import { ProjectFiles } from "./storage/project-files.js";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { KnowledgeSchema } from "./domain/knowledge.js";
import { ToolResultSchema } from "./domain/result.js";
import { TaskSchema } from "./domain/task.js";
import { createSample } from "./sample/create.js";
import { VERSION } from "./version.js";
import { prepareProject } from "./personal-setup.js";
import {
  startServer,
  startWorkspaceServer,
  startPluginServer,
} from "./server.js";
import { PluginSettings } from "./plugin-settings.js";
import { initializeProject } from "./setup.js";
import { reviewKnowledge } from "./knowledge/review.js";
import { KnowledgeService } from "./knowledge/service.js";
import { bindWorktree } from "./git/index.js";
import { connectCodex } from "./codex-install.js";
import { HistoryService } from "./history/service.js";
import { UnderstandingService } from "./understanding/service.js";
import { runValidation } from "./quality/validation-runner.js";
import { AppError } from "./domain/error.js";

const HELP = `project-dev-agent — Codex 插件 v${VERSION}

可用命令：
  runtime status [--project <Git 根目录>]
    查看自动上下文模式及诊断开关；不会返回写入凭证。
  runtime configure --file <设置JSON>
    预览或保存运行设置。mode 为 manual/observe/auto，保存需要 apply 和 expected_revision。仅当前项目传 project，恢复继承时传 mode=inherit。
  insights report [--days <1-30>] [--output <新HTML文件>]
    插件维护者生成本地诊断，包含问题聚类、链路和覆盖限制，不增加普通用户步骤。
  insights issues [--days <1-30>]
    返回按版本、事件和错误码归类的可观测问题。
  insights trace --id <链路摘要> [--days <1-30>]
    读取一条去标识诊断链路，不读取对话或源码。
  plugin status
    查看插件版本，以及保存在插件缓存之外的工作目录配置。
  plugin configure --workspace <绝对目录> [--apply --expected-revision <uuid|null>]
    预览或保存工作范围；可用 --scope-mode projects|workspace，expected-revision 必须使用预览返回的版本。
  serve --plugin
    启动插件 MCP 服务；首次开发时由 project_prepare 自动初始化当前仓库。
  connect --workspace <绝对目录> [--codex <可执行文件>] [--apply]
    通过 Codex CLI 预览或安装全局 Skill 和工作目录 MCP 连接。
  disconnect --workspace <绝对目录> [--codex <可执行文件>] [--apply]
    移除匹配的已安装 Skill 文件及此 MCP 连接，保留项目记录。
  doctor
    检查 Node、Git 和 MCP SDK 初始化状态；此命令不验证 Codex 连接。
  tools preflight [--workspace <手动允许目录>]
    检查当前运行文件的STDIO启动和工具列表，不等于当前Codex已加载工具。
  tools call --tool <工具名> --project <仓库绝对路径> --file <参数JSON> [--workspace <手动允许目录>]
    Agent内部正式调用通道，默认使用个人插件配置并复用相同范围和修订校验。
  baseline read --project <仓库绝对路径> --task-id <任务ID> --path <相对路径>
    读取接入时内容以比较同一文件的后续增量，不修改源码和Git暂存状态。
  validation run --project <仓库绝对路径> --task-id <任务ID> --check-id <计划检查ID>
    Agent 内部执行入口：在原终端权限下运行已保存计划，记录真实退出码、日志和代码快照。
  serve --project <工作区绝对路径>
    启动本地 STDIO MCP 服务，提供任务、知识和经验工具。
  serve --workspace <绝对目录>
    根据明确指定的 Git 项目路径，将工具调用路由到配置范围内的项目。
  project prepare --project <工作区绝对路径> [--apply]
    检查项目准备状态；--apply 为本地任务记录设置 Git 忽略，不修改共享文件。
  project init --project <工作区绝对路径> [--apply]
    预览项目配置；--apply 写入预览列出的项目文件及本地 Codex 配置。
  project scan --project <工作区绝对路径>
    建立或刷新有范围上限的结构索引和 HTML 报告，不修改业务代码。
  project context --project <工作区绝对路径> [--query <关键词>] [--path <相对路径>]
    查询参考文件、直接导入和使用方，以及经过来源核验的模块理解候选。
    --model-id <模型 ID> [--model-revision <修订号>] 读取完整详情；--model-offset <起点> 翻页。
    --model-snapshot-id <快照 ID> 配合 --model-id 核对历史候选。
  model record --project <工作区绝对路径> --file <模型 JSON 文件>
    保存有明确范围的业务模型候选，核验源码引用并保留修订版本。
  history scan --project <工作区绝对路径> [--refresh] [--codex-home <目录>]
    发现本地项目对话文本，保留覆盖情况和增量分析进度。
  history next --project <工作区绝对路径> [--batch-id <批次 ID>]
    读取下一批文本或指定批次的当前分析，供 Codex 进行分析或修订。
  history pause --project <工作区绝对路径>
    暂停历史分析，保留已分析和待处理进度。
  history resume --project <工作区绝对路径>
    恢复历史分析并返回下一批待处理文本。
  history record --project <工作区绝对路径> --file <分析 JSON 文件>
    核验用户原话并保存批次分析，更新 HTML 报告。
  history propose --project <工作区绝对路径> --id <候选 ID>
    将历史候选导出到现有的显式知识审查流程。
  knowledge search --project <工作区绝对路径> --query <关键词>
    查找当前有效的已确认项目知识，并提示来源过期的待审查内容。
  team-rules enable --project <工作区绝对路径>
    创建此仓库的团队规则启用标记，由维护者通过 Git 共享。
  team-rules export --project <工作区绝对路径> --model-id <模型 ID> --rule-id <规则 ID>
    选定一条已观察的模型规则，输出可供审核的本地草稿。
  knowledge review --project <工作区绝对路径> --file <相对路径> --reviewer <审查者代号>
    审查者显式操作：确认已解决疑问的草稿，并为本地来源生成快照。
  sample create --destination <新目录>
    创建独立的 Git 示例，不修改现有项目。
  contract check --type <task|knowledge|result> --file <JSON 文件>
    验证 v1 数据记录；证据格式有效不代表业务逻辑正确。

知识审查会记录传入的审查者姓名，但不验证其身份，也不替代团队审查。
`;
function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function readContractFile(path: string): Promise<string> {
  if (!(await lstat(path)).isFile())
    throw new Error("数据契约输入必须是普通文件");
  const handle = await open(path, "r");
  try {
    if (!(await handle.stat()).isFile())
      throw new Error("数据契约输入必须是普通文件");
    const buffer = Buffer.alloc(1_000_001);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > 1_000_000) throw new Error("数据契约输入超过 1 MB 限制");
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      destination: { type: "string" },
      type: { type: "string" },
      tool: { type: "string" },
      file: { type: "string" },
      project: { type: "string" },
      workspace: { type: "string" },
      "scope-mode": { type: "string" },
      plugin: { type: "boolean", default: false },
      "expected-revision": { type: "string" },
      codex: { type: "string", default: "codex" },
      apply: { type: "boolean", default: false },
      reviewer: { type: "string" },
      query: { type: "string" },
      path: { type: "string" },
      id: { type: "string" },
      "task-id": { type: "string" },
      "check-id": { type: "string" },
      "batch-id": { type: "string" },
      "model-id": { type: "string" },
      "model-snapshot-id": { type: "string" },
      "rule-id": { type: "string", multiple: true },
      "model-revision": { type: "string" },
      "model-offset": { type: "string" },
      refresh: { type: "boolean", default: false },
      "codex-home": { type: "string" },
      days: { type: "string" },
      output: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    process.stdout.write(HELP);
    return;
  }
  if (positionals.length === 2 && positionals[0] === "runtime") {
    const settings = new RuntimeSettings();
    await settings.upgradeActivation();
    if (positionals[1] === "status") print(await settings.status(values.project));
    else if (positionals[1] === "configure" && values.file) print(await settings.configure(JSON.parse(await readContractFile(values.file))));
    else throw new Error("runtime 支持 status，或 configure --file <设置JSON>");
    return;
  }
  if (positionals.length === 2 && positionals[0] === "insights") {
    if (!["report", "issues", "trace"].includes(positionals[1]!)) throw new Error("insights 支持 report/issues/trace");
    if (positionals[1] === "trace" && !values.id) throw new Error("insights trace 需要 --id");
    const report = values.file ? importedInsights(JSON.parse(await readContractFile(values.file)), values.days ? Number(values.days) : 7, values.id)
      : await developerInsights({ ...(values.days ? { days: Number(values.days) } : {}), ...(values.id ? { trace: values.id } : {}) });
    if (values.output) {
      const output = resolve(values.output), files = new ProjectFiles(await realpath(dirname(output)));
      await files.create(basename(output), renderInsights(report), 1_048_576);
      print({ outcome: "ok", report: output, sample_events: report.sample_events, coverage: report.coverage });
    } else print(positionals[1] === "issues" ? { issues: report.issues, coverage: report.coverage, limitations: report.limitations } : report);
    return;
  }
  if (positionals.length === 1 && positionals[0] === "doctor") {
    const server = new McpServer({
      name: "project-dev-agent-foundation",
      version: VERSION,
    });
    await server.close();
    print({
      outcome: "ok",
      version: VERSION,
      node: process.version,
      git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
      mcp_sdk_initialization: "ok",
      codex_connection: "not_checked",
    });
    return;
  }
  if (positionals.length === 2 && positionals[0] === "tools") {
    if (!["preflight", "call"].includes(positionals[1]!))
      throw new Error("tools支持preflight或call");
    if (positionals[1] === "call" && (!values.tool || !values.file))
      throw new Error("tools call需要--tool与--file");
    const result = await toolClient({
      entry: process.argv[1]!,
      ...(values.project ? { project: values.project } : {}),
      ...(values.workspace ? { workspace: values.workspace } : {}),
      ...(positionals[1] === "call"
        ? {
            tool: values.tool!,
            arguments: JSON.parse(await readContractFile(values.file!)),
          }
        : {}),
    });
    print(result);
    if (result.outcome !== "ok") process.exitCode = 1;
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "baseline" &&
    positionals[1] === "read"
  ) {
    if (!values.project || !values["task-id"] || !values.path)
      throw new Error("baseline read需要--project、--task-id、--path");
    const binding = values.workspace ? await (await Workspace.open(values.workspace)).bind(values.project) : await new PluginSettings().bind(values.project),
      task = await new TaskStore(binding.root).load(values["task-id"]);
    await assertBaseline(binding, task);
    const text = await baselineContent(
      binding,
      task.baseline_head,
      RelativePathSchema.parse(values.path),
      task.workspace_baseline,
    );
    print({
      outcome: "ok",
      code: "BASELINE_CONTENT",
      data: {
        path: values.path,
        text: text.slice(0, 65536),
        truncated: text.length > 65536,
      },
      diagnostics: [],
    });
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "validation" &&
    positionals[1] === "run"
  ) {
    if (!values.project || !values["task-id"] || !values["check-id"])
      throw new Error("validation run 需要 --project、--task-id 和 --check-id");
    const result = await runValidation(
      await bindWorktree(values.project),
      values["task-id"],
      values["check-id"],
    ).catch((error: unknown) => {
      // 重入只回传受控的运行身份，避免宿主把存量检查当成新失败并重复启动。
      if (!(error instanceof AppError) || error.code !== "VALIDATION_IN_PROGRESS") throw error;
      return ToolResultSchema.parse({ outcome: "incomplete", code: error.code, data: error.data,
        diagnostics: [{ code: error.code, message: error.message }] });
    });
    print(result);
    if (result.outcome !== "ok") process.exitCode = 1;
    return;
  }
  if (
    positionals.length === 1 &&
    ["connect", "disconnect"].includes(positionals[0]!)
  ) {
    if (!values.workspace)
      throw new Error("connect/disconnect 需要 --workspace <绝对目录>");
    print(
      await connectCodex({
        workspace: values.workspace,
        codex: values.codex,
        apply: values.apply,
        disconnect: positionals[0] === "disconnect",
      }),
    );
    return;
  }
  if (positionals.length === 1 && positionals[0] === "serve") {
    // mcp.json 使用 serve --plugin；另外两个入口兼容手动绑定仓库或工作目录的安装方式。
    // 三种范围来源互斥，启动后由 STDIO 传输协议消息，不再向 stdout 打印普通命令结果。
    if (
      [values.project, values.workspace, values.plugin].filter(Boolean)
        .length !== 1
    )
      throw new Error(
        "serve 必须且只能指定 --project、--workspace 或 --plugin 中的一项",
      );
    if (values.plugin) await startPluginServer();
    else if (values.workspace) await startWorkspaceServer(values.workspace);
    else await startServer(values.project!);
    return;
  }
  if (positionals.length === 2 && positionals[0] === "plugin") {
    const settings = new PluginSettings(values["codex-home"]);
    if (positionals[1] === "status") print(await settings.status());
    else if (positionals[1] === "configure" && (values.workspace || values["scope-mode"])) {
      print(
        await settings.configure({
          ...(values.workspace ? { workspace: values.workspace } : {}),
          ...(values["scope-mode"] ? { scope_mode: values["scope-mode"] } : {}),
          apply: values.apply,
          expected_revision:
            values["expected-revision"] === "null"
              ? null
              : values["expected-revision"],
        }),
      );
    } else
      throw new Error("请使用 plugin status 或 plugin configure --scope-mode projects，或 --workspace <绝对目录>");
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "project" &&
    positionals[1] === "prepare"
  ) {
    if (!values.project) throw new Error("project prepare 需要 --project 参数");
    print(
      await prepareProject(await bindWorktree(values.project), {
        apply: values.apply,
      }),
    );
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "project" &&
    positionals[1] === "init"
  ) {
    if (!values.project) throw new Error("project init 需要 --project 参数");
    print(await initializeProject(values.project, values.apply));
    return;
  }
  // 团队规则配置和导出都是维护者操作，不加入日常 MCP 工具调用。
  if (positionals.length === 2 && positionals[0] === "team-rules") {
    if (!values.project) throw new Error("team-rules 需要 --project");
    const { enableTeamRules, exportTeamRule } = await import("./knowledge/team-rule-export.js");
    if (positionals[1] === "enable") print(await enableTeamRules(values.project));
    else if (positionals[1] === "export" && values["model-id"] && values["rule-id"]?.length === 1)
      print(await exportTeamRule(values.project, values["model-id"], values["rule-id"][0]!));
    else throw new Error("请使用 team-rules enable 或 team-rules export --model-id <模型ID> --rule-id <规则ID>");
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "knowledge" &&
    positionals[1] === "review"
  ) {
    if (!values.project || !values.file || !values.reviewer)
      throw new Error(
        "knowledge review 需要 --project、--file 和 --reviewer 参数",
      );
    print({
      outcome: "ok",
      ...(await reviewKnowledge(values.project, values.file, values.reviewer)),
    });
    return;
  }
  if (
    positionals.length === 2 &&
    ((positionals[0] === "project" &&
      ["scan", "context"].includes(positionals[1]!)) ||
      (positionals[0] === "model" && positionals[1] === "record"))
  ) {
    if (!values.project) throw new Error("项目理解命令需要 --project 参数");
    const service = new UnderstandingService(
      await bindWorktree(values.project),
    );
    let result;
    if (positionals[1] === "scan") result = await service.scan({});
    else if (positionals[1] === "context")
      result = await service.context({
        query: values.query ?? "",
        paths: values.path ? [values.path] : [],
        model_id: values["model-id"],
        model_snapshot_id: values["model-snapshot-id"],
        model_revision:
          values["model-revision"] === undefined
            ? undefined
            : Number(values["model-revision"]),
        rule_ids: values["rule-id"],
        model_offset:
          values["model-offset"] === undefined
            ? 0
            : Number(values["model-offset"]),
      });
    else if (values.file)
      result = await service.record(
        JSON.parse(await readContractFile(values.file)),
      );
    else throw new Error("model record 需要 --file 参数");
    print(result);
    if (result.outcome === "error") process.exitCode = 1;
    return;
  }
  if (positionals.length === 2 && positionals[0] === "history") {
    if (!values.project) throw new Error("history 需要 --project 参数");
    const service = new HistoryService(
      await bindWorktree(values.project),
      values["codex-home"],
    );
    let result;
    if (positionals[1] === "scan")
      result = await service.scan({ refresh: values.refresh });
    else if (positionals[1] === "next")
      result = await service.next({ batch_id: values["batch-id"] });
    else if (["pause", "resume"].includes(positionals[1]!))
      result = await service.next({ action: positionals[1] });
    else if (positionals[1] === "record" && values.file)
      result = await service.record(
        JSON.parse(await readContractFile(values.file)),
      );
    else if (positionals[1] === "propose" && values.id)
      result = await service.propose(values.id);
    else
      throw new Error(
        "请使用 history scan、history next、history pause/resume、history record --file 或 history propose --id",
      );
    print(result);
    if (result.outcome === "error") process.exitCode = 1;
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "knowledge" &&
    positionals[1] === "search"
  ) {
    if (!values.project || !values.query)
      throw new Error("knowledge search 需要 --project 和 --query 参数");
    const result = await new KnowledgeService(
      await bindWorktree(values.project),
    ).search({ query: values.query });
    print(result);
    if (result.outcome !== "ok") process.exitCode = 1;
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "sample" &&
    positionals[1] === "create"
  ) {
    if (!values.destination)
      throw new Error("sample create 需要 --destination <新目录>");
    const result = await createSample(resolve(values.destination));
    print({ outcome: "ok", ...result });
    return;
  }
  if (
    positionals.length === 2 &&
    positionals[0] === "contract" &&
    positionals[1] === "check"
  ) {
    const schemas = {
      task: TaskSchema,
      knowledge: KnowledgeSchema,
      result: ToolResultSchema,
    };
    const type = values.type;
    if (!type || !Object.hasOwn(schemas, type) || !values.file) {
      throw new Error(
        "contract check 需要 --type <task|knowledge|result> 和 --file <JSON 文件>",
      );
    }
    const raw = await readContractFile(resolve(values.file));
    const schema = schemas[type as keyof typeof schemas];
    const result = schema.safeParse(JSON.parse(raw) as unknown);
    if (!result.success) {
      print({
        outcome: "error",
        code: "INVALID_CONTRACT",
        issues: result.error.issues,
      });
      process.exitCode = 1;
      return;
    }
    print({ outcome: "ok", schema_version: 1, type, data: result.data });
    return;
  }
  throw new Error("未知命令。请使用 --help 查看支持的命令。");
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      outcome: "error",
      code: "COMMAND_FAILED",
      message: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exitCode = 1;
});
