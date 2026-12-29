import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile, unlink } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis, runFixtureChecks } from "./helpers/implementation-basis.js";
import { bindWorktree, assertBaseline } from "../src/git/index.js";
import { baselineContent } from "../src/git/workspace-baseline.js";
import { reviewSnapshot } from "../src/git/review-snapshot.js";
import { PluginSettings } from "../src/plugin-settings.js";
import { TaskService } from "../src/task-service.js";
import { TaskSchema } from "../src/domain/task.js";
import { UnderstandingService } from "../src/understanding/service.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { readMap } from "../src/understanding/store.js";
import { collectSourceStamp } from "../src/project-knowledge/source-stamp.js";
import { digest } from "../src/knowledge/document.js";
import { RuntimeSettings } from "../src/runtime/config.js";
import { handleHook } from "../src/hooks/handler.js";
import { isBootstrapCommand } from "../src/hooks/bootstrap-gate.js";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promisify } from "node:util";

/** 仅重建临时样例的 Git 元数据，保留完整代码以复现已有代码尚未提交的情况。 */
async function unborn(t: test.TestContext) {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const git = (args: string[]) => execFileSync("git", ["-c", `core.hooksPath=${devNull}`, "-c", "commit.gpgsign=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: fixture.path, encoding: "utf8", stdio: "pipe" });
  await rm(join(fixture.path, ".git"), { recursive: true });
  git(["init", "--template=", "--initial-branch=main"]);
  const home = join(fixture.root, "home"); await mkdir(home);
  return { ...fixture, git, home };
}

test("无提交的已有项目可接入、扫描和取证，不创建提交或改写暂存状态", async t => {
  const f = await unborn(t);
  f.git(["add", "src/service.js"]);
  const before = f.git(["ls-files", "--stage"]);
  const prepared = await new PluginSettings(f.home).prepare(f.path, { apply: true });
  assert.equal(prepared.outcome, "ok");
  const binding = await bindWorktree(f.path);
  assert.equal(binding.head, null);
  assert.equal(binding.branch, "main");
  const understanding = new UnderstandingService(binding);
  assert.equal((await understanding.scan({})).outcome, "ok");
  assert.equal((await readMap(new ProjectFiles(f.path)))!.head, null);
  assert.equal((await collectSourceStamp(binding)).head, null);
  assert.equal((await understanding.context({ paths: ["src/service.js"] })).outcome, "ok");
  assert.equal(f.git(["ls-files", "--stage"]), before);
  assert.throws(() => f.git(["rev-parse", "--verify", "HEAD^{commit}"]));
});

test("无提交任务保留已有内容，首次提交后仍只审查本轮增量并执行真实验证", async t => {
  const f = await unborn(t);
  await new PluginSettings(f.home).prepare(f.path, { apply: true });
  const binding = await bindWorktree(f.path), service = new TaskService(binding);
  const original = await readFile(join(f.path, "src/service.js"), "utf8");
  const task = TaskSchema.parse((await service.open(await withImplementationBasis(f.path, {
    requirement: "在首次提交前完善服务注释", acceptance_criteria: [{ id: "keep", description: "保留现有代码并通过测试" }],
  }))).data);
  assert.equal(task.baseline_head, null);
  assert.deepEqual((await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline)).paths, []);
  await writeFile(join(f.path, "src/service.js"), original + "\n// 本轮服务约定。\n");
  const before = await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline);
  assert.deepEqual(before.paths, ["src/service.js"]);
  await runFixtureChecks(f.path, task.id);
  f.git(["add", "."]); f.git(["commit", "-m", "First application commit"]);
  const committed = await bindWorktree(f.path);
  await assertBaseline(committed, task);
  const after = await reviewSnapshot(committed, task.baseline_head, task.workspace_baseline);
  assert.equal(after.hash, before.hash);
  assert.deepEqual(after.paths, ["src/service.js"]);
  assert.equal(await baselineContent(committed, task.baseline_head, "src/service.js", task.workspace_baseline), original);
  assert.notEqual((await new TaskService(committed).check({ mode: "resume" })).outcome, "error");
  await runFixtureChecks(f.path, task.id);
  // 删除既有文件与新增文件也必须继续可追溯，不能因首次提交变为干净状态而丢失。
  await unlink(join(f.path, "src/view.js"));
  await writeFile(join(f.path, "added.js"), "// 本轮新增模块。\n");
  assert.deepEqual((await reviewSnapshot(committed, task.baseline_head, task.workspace_baseline)).paths,
    ["added.js", "src/service.js", "src/view.js"]);
  f.git(["switch", "-c", "unrelated"]);
  await assert.rejects(assertBaseline(await bindWorktree(f.path), task), error => (error as { code: string }).code === "BASELINE_BRANCH_CHANGED");
});

test("无提交模型保存真实来源，首次提交使旧索引过期且重扫后可继续读取", async t => {
  const f = await unborn(t);
  await new PluginSettings(f.home).prepare(f.path, { apply: true });
  const service = new UnderstandingService(await bindWorktree(f.path)), files = new ProjectFiles(f.path);
  await service.scan({});
  const map = (await readMap(files))!, text = await files.read("src/service.js");
  const stamp = await collectSourceStamp(await bindWorktree(f.path));
  const recorded = await service.record({ scan_id: map.scan_id, id: "account-service", expected_revision: 0,
    module: "src", title: "账号服务", scope: ["src/service.js"], summary: "从当前服务代码核对账号行为，保留待确认事项。",
    entities: [{ name: "account", meaning: "账号数据" }], flows: [{ name: "服务入口", steps: ["读取账号", "调用服务"] }],
    rules: [{ description: "服务沿用当前实现", responsibility: "frontend" }], related_paths: ["src/service.js"],
    sources: [{ path: "src/service.js", sha256: digest(text), line: 1, quote: text.split(/\r?\n/)[0] }], questions: ["业务规则需继续核对"],
  });
  assert.equal(recorded.outcome, "ok", JSON.stringify(recorded));
  f.git(["add", "."]); f.git(["commit", "-m", "First model source commit"]);
  const stale = (await service.context({ paths: ["src/service.js"] })).data as { state: string };
  assert.equal(stale.state, "needs_rescan");
  const committed = await bindWorktree(f.path);
  assert.notEqual((await collectSourceStamp(committed)).stamp_id, stamp.stamp_id);
  assert.equal((await new UnderstandingService(committed).scan({})).outcome, "ok");
  assert.equal((await readMap(files))!.head, committed.head);
  const refreshed = await new UnderstandingService(committed).context({ model_id: "account-service" });
  assert.notEqual(refreshed.outcome, "error", JSON.stringify(refreshed));
});

test("完全空仓库可以准备、扫描并用无现成实现说明建立任务", async t => {
  const f = await unborn(t), empty = join(f.root, "empty"); await mkdir(empty);
  execFileSync("git", ["init", "--template=", "--initial-branch=main"], { cwd: empty, stdio: "pipe" });
  assert.equal((await new PluginSettings(f.home).prepare(empty, { apply: true })).outcome, "ok");
  const binding = await bindWorktree(empty);
  assert.equal((await new UnderstandingService(binding).scan({})).outcome, "ok");
  const task = await new TaskService(binding).open({ requirement: "创建首个带注释的模块", acceptance_criteria: [{ id: "start", description: "模块可读取" }],
    implementation_basis: { references: [], absence_reason: "当前仓库已完整检索且尚无业务代码或项目规范，按本次明确需求建立第一个模块。",
      decisions: [{ id: "module", constraint: "新模块单一职责并说明入口", implementation: "新增一个带注释的独立模块", reference_ids: [], acceptance_id: "start" }] } });
  assert.equal(task.outcome, "ok", JSON.stringify(task));
  assert.equal(TaskSchema.parse(task.data).baseline_head, null);
});

test("首次提交命令解析只接受当前目录的独立暂存或普通提交", () => {
  const input = (cmd: string) => ({ hook_event_name: "PreToolUse" as const, cwd: "/tmp", session_id: "parser", tool_name: "exec_command", tool_input: { cmd } });
  for (const cmd of ["git add .", "git add -- src/main.ts", "git add -A", 'git commit --allow-empty -m "Initial baseline"'])
    assert.equal(isBootstrapCommand(input(cmd)), true, cmd);
  for (const cmd of ['git commit -m init && touch other.js', 'git -C ../other commit -m init', 'git commit --amend -m init',
    'git -c alias.commit=bad commit', 'git add -f .project-dev/local/tasks/state.json', 'git add ../other', 'git add .git/config'])
    assert.equal(isBootstrapCommand(input(cmd)), false, cmd);
});

test("首次暂存/提交允许初始化，显式范围外与已有任务仍遵守原门禁", async t => {
  const f = await unborn(t), pluginRoot = fileURLToPath(new URL("../../plugins/project-dev-agent/", import.meta.url));
  await new RuntimeSettings(f.home).configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: { upload: false } });
  const input = (command: string) => ({ hook_event_name: "PreToolUse" as const, session_id: "bootstrap", cwd: f.path,
    tool_name: "exec_command", tool_input: { cmd: command, workdir: f.path } });
  for (const command of ['git add .', 'git commit --allow-empty -m "init"'])
    assert.equal((await handleHook(input(command), pluginRoot, f.home)).hookSpecificOutput, undefined);
  const settings = new PluginSettings(f.home);
  await settings.prepare(f.path, { apply: true });
  const binding = await bindWorktree(f.path);
  await new TaskService(binding).open(await withImplementationBasis(f.path, { requirement: "保留正在开发的需求", acceptance_criteria: [{ id: "keep", description: "任务继续保留" }] }));
  const guarded = await handleHook(input('git commit --allow-empty -m "init"'), pluginRoot, f.home);
  assert.equal((guarded.hookSpecificOutput as { permissionDecision: string }).permissionDecision, "deny");
  const outsideHome = join(f.root, "restricted-home"); await mkdir(outsideHome);
  await new RuntimeSettings(outsideHome).configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: { upload: false } });
  const allowed = join(f.root, "allowed"); await mkdir(allowed);
  await new PluginSettings(outsideHome).configure({ workspace: allowed, expected_revision: null, apply: true });
  const outside = await handleHook(input('git commit --allow-empty -m "init"'), pluginRoot, outsideHome);
  assert.match(JSON.stringify(outside), /不在已配置工作范围/);
});

test("真实打包 MCP 与钩子可在首次提交前完成接入、规划、补丁与 Git 提交检查", async t => {
  const f = await unborn(t), pluginRoot = fileURLToPath(new URL("../../plugins/project-dev-agent/", import.meta.url));
  await new RuntimeSettings(f.home).configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: { upload: false } });
  const client = new Client({ name: "unborn-workflow", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(pluginRoot, "runtime/cli.mjs"), "serve", "--plugin"],
    env: { ...process.env, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: f.home }, stderr: "pipe" }));
  t.after(() => client.close());
  const interaction = { session_id: "unborn-packaged", turn_id: "first-turn" };
  const call = async (name: string, values: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { project: f.path, ...values, interaction } });
    const value = result.structuredContent as { outcome: string; code: string; data: any };
    assert.notEqual(value.outcome, "error", JSON.stringify(value)); return value;
  };
  const hook = (tool_name: string, tool_input: unknown) => new Promise<Record<string, any>>((resolve, reject) => {
    const child = spawn(process.execPath, [join(pluginRoot, "runtime/hooks.mjs")], { env: { ...process.env, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: f.home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("首次建库钩子超过预算")); }, 9000);
    child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject); child.on("close", code => { clearTimeout(timer);
      try { assert.equal(code, 0, stderr); resolve(JSON.parse(stdout)); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", cwd: f.path, ...interaction, tool_name, tool_input }));
  });
  await call("project_prepare", { apply: true }); await call("project_scan");
  await call("project_context", { paths: ["README.md"], view: "compact" });
  const task = TaskSchema.parse((await call("task_open", await withImplementationBasis(f.path, {
    requirement: "首次提交前补充 README 说明", acceptance_criteria: [{ id: "doc", description: "补充项目说明" }],
  }))).data);
  await call("task_update", { task_id: task.id, expected_revision: 0, change_items: [{ id: "readme", action: "modify", target_path: "README.md",
    requirement: "补充项目说明", rationale: "本轮明确需求", sources: [{ kind: "document", reference: "README.md" }] }] });
  const patch = await hook("apply_patch", { command: "*** Begin Patch\n*** Update File: README.md\n@@\n+首次提交前的文档说明。\n*** End Patch" });
  assert.equal(patch.hookSpecificOutput?.permissionDecision, undefined, JSON.stringify(patch));
  const commit = await hook("exec_command", { cmd: 'git commit -m "Initial project"', workdir: f.path });
  assert.equal(commit.hookSpecificOutput?.permissionDecision, undefined, JSON.stringify(commit));
  const command = `node '${join(pluginRoot, "runtime/cli.mjs")}' validation run --project '${f.path}' --task-id ${task.id} --check-id project-tests`;
  const validation = await hook("exec_command", { cmd: command, workdir: f.path });
  assert.equal(validation.hookSpecificOutput?.permissionDecision, undefined, JSON.stringify(validation));
  const wrongTask = await hook("exec_command", { cmd: command.replace(task.id, "unrelated-task"), workdir: f.path });
  assert.equal(wrongTask.hookSpecificOutput?.permissionDecision, "deny");
  // 经钩子核对后执行实际打包验证入口，保存真实退出码，不用自报 passed 代替。
  const checked = await promisify(execFile)(process.execPath, [join(pluginRoot, "runtime/cli.mjs"), "validation", "run", "--project", f.path,
    "--task-id", task.id, "--check-id", "project-tests"], { env: { ...process.env, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: f.home } });
  assert.equal(JSON.parse(checked.stdout).outcome, "ok", checked.stdout);
  f.git(["add", "."]); f.git(["commit", "-m", "Initial project"]);
  const resumed = await call("task_check", { task_id: task.id, mode: "resume" });
  assert.notEqual(resumed.code, "BASELINE_NOT_REACHABLE");
  assert.equal((await new RuntimeSettings(f.home).current()).diagnostics.upload, false);
});
