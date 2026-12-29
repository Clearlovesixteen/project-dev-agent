import { withImplementationBasis } from "./helpers/implementation-basis.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { TaskSchema } from "../src/domain/task.js";
import { VERSION } from "../src/version.js";
import { RuntimeSettings } from "../src/runtime/config.js";
import { uploadDiagnostics } from "../src/observability/uploader.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

const execute = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../../plugins/project-dev-agent/", import.meta.url));
const previousPackage = process.env.PDA_UPGRADE_BASELINE ?? packageRoot;

test("release inventory matches bundled assets and carries no external dependency installation", async () => {
  const info = JSON.parse(await readFile(join(packageRoot, "build-info.json"), "utf8")) as { version: string; files: { path: string; sha256: string }[] };
  assert.equal(info.version, VERSION);
  for (const file of info.files) {
    assert.ok(!file.path.includes("node_modules") && !file.path.includes(".project-dev/local"));
    assert.equal(createHash("sha256").update(await readFile(join(packageRoot, file.path))).digest("hex"), file.sha256, file.path);
  }
  const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  // 安装者使用预构建插件，不能继承维护者安装完整依赖时的 Node 版本门槛。
  assert.equal(pkg.engines.node, ">=18.19.0");
  assert.equal(JSON.parse(await readFile(join(packageRoot, "build-info.json"), "utf8")).node, pkg.engines.node);
  const mcp = JSON.parse(await readFile(join(packageRoot, "mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.project_dev.args, ["runtime/cli.mjs", "serve", "--plugin"]);
  assert.equal(mcp.mcpServers.project_dev.cwd, ".");
  // 默认约束通过 Skill 的本地引用加载，发布包必须携带同一份可读取的参考资料。
  const rules = "skills/project-dev/references/generation-rules.md";
  assert.ok(info.files.some((file) => file.path === rules));
  assert.equal(await readFile(join(packageRoot, rules), "utf8"),
    await readFile(fileURLToPath(new URL(`../../${rules}`, import.meta.url)), "utf8"));
});

test("standalone plugin runs without source or node_modules and preserves task/configuration across relocation", { timeout: 120_000 }, async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const home = join(fixture.root, "codex"); await mkdir(home);
  // 隔离 HOME 仍会采用公开上报默认值。独立包回归须在启动前明确关闭上传，防止合成错误进入生产诊断。
  await new RuntimeSettings(home).configure({ apply: true, expected_revision: null, diagnostics: { upload: false } });
  const installed = join(fixture.root, "plugin v1"); await cp(previousPackage, installed, { recursive: true });
  const env = { PATH: process.env.PATH ?? "", HOME: home, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: home };
  const previousManifest = JSON.parse(await readFile(join(installed, ".codex-plugin/plugin.json"), "utf8")) as { version: string };
  const doctor = JSON.parse((await execute(process.execPath, [join(installed, "runtime/cli.mjs"), "doctor"], { cwd: home, env })).stdout);
  assert.equal(doctor.version, previousManifest.version);
  assert.equal(doctor.mcp_sdk_initialization, "ok");
  const sample = JSON.parse((await execute(process.execPath, [join(installed, "runtime/cli.mjs"), "sample", "create", "--destination", join(fixture.root, "bundled sample")], { cwd: home, env })).stdout);
  assert.equal(sample.outcome, "ok");
  async function connect(root: string) {
    const client = new Client({ name: "plugin-test", version: "1" });
    const config = JSON.parse(await readFile(join(root, "mcp.json"), "utf8")).mcpServers.project_dev;
    // 使用发布配置中的参数和相对工作目录，避免手工拼路径掩盖原生启动配置错误。
    const transport = new StdioClientTransport({ command: process.execPath,
      args: config.args, cwd: resolve(root, config.cwd ?? "."), env, stderr: "pipe" });
    t.after(() => client.close());
    await client.connect(transport); return client;
  }
  const first = await connect(installed);
  assert.equal((await new RuntimeSettings(home).current()).diagnostics.upload, false);
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
    ToolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
  const tools = (await first.listTools()).tools;
  assert.equal(tools.length, 16);
  assert.ok(tools.every((tool) => /[\u3400-\u9fff]/.test(tool.description ?? "")));
  assert.ok(tools.find((tool) => tool.name === "project_prepare")?.inputSchema.required?.includes("project"));
  const preview = await call(first, "project_prepare", { project: fixture.path });
  assert.equal((preview.data as { plugin_setup: { action: string } }).plugin_setup.action, "would_initialize");
  assert.equal(((await call(first, "plugin_status")).data as { configured: boolean }).configured, false);
  const unconfigured = await call(first, "task_check", { project: fixture.path });
  assert.equal(unconfigured.code, "PLUGIN_NOT_CONFIGURED");
  assert.ok(unconfigured.diagnostics.every((item) => /[\u3400-\u9fff]/.test(item.message)));
  assert.equal((await call(first, "plugin_status")).code, "PLUGIN_STATUS");
  const prepared = await call(first, "project_prepare", { project: fixture.path, apply: true });
  assert.equal((prepared.data as { plugin_setup: { action: string } }).plugin_setup.action, "initialized");
  const savedSettings = await readFile(join(home, "project-dev-agent/settings.json"), "utf8");

  // 在独立发布产物中走真实 MCP 链路，兼容测试不能只验证 doctor 或启动成功。
  assert.equal((await call(first, "project_scan", { project: fixture.path })).outcome, "ok");
  const context = (await call(first, "project_context", { project: fixture.path, paths: ["src/service.js"] })).data as {
    scan_id: string; files: { path: string; sha256: string }[];
  };
  const source = context.files.find((file) => file.path === "src/service.js")!;
  const lines = (await readFile(join(fixture.path, source.path), "utf8")).split("\n");
  const line = lines.findIndex((value) => value.trim().length > 3);
  assert.equal((await call(first, "project_model_record", {
    project: fixture.path, scan_id: context.scan_id, id: "runtime-service", expected_revision: 0,
    module: "src", title: "服务入口", scope: ["src"], summary: "记录已阅读的服务入口，供后续核对。",
    entities: [], flows: [], rules: [], related_paths: [source.path],
    sources: [{ path: source.path, sha256: source.sha256, line: line + 1, quote: lines[line] }],
    questions: ["具体业务规则由开发任务继续核对"],
  })).outcome, "ok");
  await mkdir(join(home, "sessions"));
  await writeFile(join(home, "sessions/runtime.jsonl"), [
    { type: "session_meta", payload: { id: "runtime", cwd: fixture.path, source: "vscode" } },
    { type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "表单优先复用项目封装" }] } },
  ].map((item) => JSON.stringify(item)).join("\n") + "\n");
  assert.equal((await call(first, "history_scan", { project: fixture.path })).outcome, "ok");
  const next = (await call(first, "history_next", { project: fixture.path })).data as {
    scan_id: string; batch: { id: string; messages: { id: string }[] };
  };
  assert.equal((await call(first, "history_next", { project: fixture.path, action: "pause", pause_reason: "budget" })).code, "HISTORY_PAUSED");
  const resumed = (await call(first, "history_next", { project: fixture.path, action: "resume" })).data as any;
  assert.equal(resumed.batch.id, next.batch.id);
  assert.equal((await call(first, "history_record", {
    project: fixture.path, scan_id: next.scan_id, batch_id: next.batch.id,
    findings: [{ topic: "forms", title: "表单封装", type: "code_convention", audience: "project",
      rule: "表单优先复用项目封装", rationale: "用户明确表达", paths: [], applicable_conditions: ["当前项目表单"],
      signal: "explicit_preference", evidence: [{ message_id: next.batch.messages[0]!.id, quote: "表单优先复用项目封装" }],
      review_questions: ["核实封装的适用范围"] }], note: "已处理本批次",
  })).outcome, "ok");
  assert.equal((await call(first, "project_prepare", { project: "/outside-workspace" })).code, "PROJECT_PATH_INVALID");
  const opened = await call(first, "task_open", { project: fixture.path, ...(await withImplementationBasis(fixture.path, { acceptance_criteria: [{ id: "persist" }] })), requirement: "Check plugin upgrade persistence",
    acceptance_criteria: [{ id: "persist", description: "Keep the same active task after restart" }] });
  const task = TaskSchema.parse(opened.data);
  await first.close();
  // 可用已发布插件生成旧数据，重启后只替换程序，测试与真实升级完全一致的迁移路径。
  const secondPath = join(fixture.root, "plugin v2"); await cp(packageRoot, secondPath, { recursive: true });
  const second = await connect(secondPath);
  assert.equal((await new RuntimeSettings(home).current()).diagnostics.upload, false);
  assert.equal((await uploadDiagnostics(home)).state, "disabled");
  const updated = (await call(second, "plugin_status")).data as { configured: boolean; version: string };
  assert.equal(updated.configured, true);
  assert.equal(updated.version, VERSION);
  await call(second, "project_prepare", { project: fixture.path, apply: true });
  assert.equal(await readFile(join(home, "project-dev-agent/settings.json"), "utf8"), savedSettings);
  const restored = (await call(second, "project_context", { project: fixture.path, paths: [source.path] })).data as {
    models: { id: string; revision: number; effective: boolean }[];
  };
  assert.equal(restored.models[0]?.id, "runtime-service");
  assert.equal(restored.models[0]?.revision, 1);
  assert.equal(restored.models[0]?.effective, false);
  const detail = (await call(second, "project_context", { project: fixture.path, model_id: "runtime-service", model_revision: 1 })).data as any;
  assert.equal(detail.models[0].sources[0].sha256, source.sha256);
  // 实际发布产物中迁移旧模型并局部修订，覆盖 schema、SDK 参数处理及独立运行时。
  const migration = await call(second, "project_model_record", { project: fixture.path, schema_version: 2, id: "runtime-service", expected_revision: 1,
    scan_id: context.scan_id, revision_reason: "补充逐条依据", module: "src", title: "服务入口", scope: [source.path], summary: "记录已读入口，具体业务继续核对。",
    entities: [], flows: [], questions: [], related_paths: [source.path], relations: [],
    rules: [{ id: "entry", description: "当前服务入口需要作为实现参考", responsibility: "unknown", basis: "observed", conditions: ["修改服务时"], exceptions: [], source_ids: ["entry-code"] }],
    sources: [{ id: "entry-code", kind: "code", path: source.path, sha256: source.sha256, line: line + 1, quote: lines[line] }] });
  assert.equal(migration.outcome, "ok", JSON.stringify(migration));
  const partial = await call(second, "project_model_record", { project: fixture.path, schema_version: 2, id: "runtime-service", expected_revision: 2,
    scan_id: context.scan_id, revision_reason: "保留未知边界", patch: { metadata: { questions: ["异常分支需结合具体需求核对"] } } });
  assert.equal(partial.outcome, "ok", JSON.stringify(partial));
  const selectedRule = (await call(second, "project_context", { project: fixture.path, model_id: "runtime-service", model_revision: 3, rule_ids: ["entry"] })).data as any;
  assert.equal(selectedRule.models[0].rules[0].freshness, "current");
  assert.equal(selectedRule.models[0].sources[0].sha256, source.sha256);
  const knowledge = (await call(second, "knowledge_search", { project: fixture.path, query: "表单" })).data as {
    history: { hints: { effective: boolean }[] };
  };
  assert.equal(knowledge.history.hints.length, 1);
  assert.equal(knowledge.history.hints[0]?.effective, false);
  assert.equal(((await call(second, "history_next", { project: fixture.path })).data as { batch: unknown }).batch, null);
  const batch = (await call(second, "history_next", { project: fixture.path, batch_id: next.batch.id })).data as any;
  assert.equal(batch.analysis.revision, 1);
  assert.equal((await call(second, "history_record", { project: fixture.path, scan_id: batch.scan_id, batch_id: next.batch.id,
    expected_revision: 1, revision_reason: "补充封装可用的条件", note: "核对后缩小范围",
    findings: batch.analysis.findings.map((finding: any) => ({ ...finding, rule: "现有封装满足需求时，表单优先复用项目封装" })) })).outcome, "ok");
  const checked = await call(second, "task_check", { project: fixture.path });
  assert.equal(TaskSchema.parse((checked.data as { recorded_task: unknown }).recorded_task).id, task.id);
  const readme = join(fixture.path, "README.md"); await writeFile(readme, "插件协议审查样例\n");
  const snapshot = ((await call(second, "task_check", { project: fixture.path })).data as any).review_snapshot;
  const evidence = [{ kind: "manual", reference: "README.md", summary: "已核对样例说明" }];
  const review = { project: fixture.path, task_id: task.id, expected_revision: 0, review_snapshot: snapshot,
    change_items: [{ id: "readme", target_path: "README.md", action: "modify", requirement: "补充样例", rationale: "验证插件审查流程",
      sources: [{ kind: "code", reference: "README.md" }], status: "checked", reviewed_by: "fixture", evidence }],
    acceptance_criteria: [{ ...task.acceptance_criteria[0], status: "checked", reviewed_by: "fixture", evidence }] };
  assert.equal((await call(second, "task_update", review)).outcome, "ok");
  await writeFile(readme, "后续修改，需要重新审查\n");
  assert.equal((await call(second, "task_check", { project: fixture.path })).code, "REVIEW_STALE");
  assert.equal((await call(second, "task_update", { project: fixture.path, task_id: task.id, expected_revision: 1, phase: "closed" })).code, "REVIEW_STALE");
  const current = ((await call(second, "task_check", { project: fixture.path })).data as any).review_snapshot;
  assert.equal((await call(second, "task_update", { ...review, expected_revision: 1, review_snapshot: current,
    reviewed_ids: { change_items: ["readme"], acceptance_criteria: ["persist"] } })).outcome, "ok");
  const checkedRun = JSON.parse((await execute(process.execPath, [join(secondPath, "runtime/cli.mjs"), "validation", "run", "--project", fixture.path, "--task-id", task.id, "--check-id", "project-tests"], { env })).stdout);
  assert.equal(checkedRun.code, "VALIDATION_PASSED");
  assert.equal((await call(second, "task_update", { project: fixture.path, task_id: task.id, expected_revision: 2, phase: "closed" })).outcome, "ok");
});
