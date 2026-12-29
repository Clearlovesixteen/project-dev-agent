// Runs only against an isolated CODEX_HOME and a temporary loopback Git marketplace.
// Usage: node scripts/verify-native-plugin.mjs /absolute/path/to/codex [v0.10.0]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { verifyHookDiscovery } from "./verify-hook-discovery.mjs";
import { verifyNativeMcp } from "./verify-native-mcp.mjs";

const codex = process.argv[2];
if (!codex) throw new Error("Pass the installed Codex CLI executable path");
const priorTag = process.argv[3];
if (priorTag && !/^v\d+\.\d+\.\d+$/.test(priorTag)) throw new Error("Previous release must be a version tag");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await realpath(await mkdtemp(join(tmpdir(), "project-dev-native-upgrade-")));
const home = join(temporary, "codex-home");
const repository = join(temporary, "marketplace");
const served = join(temporary, "http");
const remote = join(served, "remote.git");
const workspaces = join(temporary, "workspaces");
const pluginId = "project-dev-agent@project-dev-team";
const execute = promisify(execFile);
const tracePath = join(temporary, "git-trace.jsonl");
const env = { ...process.env, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: home, GIT_TRACE2_EVENT: tracePath };
const evidence = { verified_at: new Date().toISOString(), scenario: "Synthetic prior release to current release using native Git marketplace", steps: [] };
const clients = [];
let http;
let failRequests = false;
const run = async (command, args, cwd = repository) => (await execute(command, args, { cwd, env, timeout: 30_000, maxBuffer: 4_000_000 })).stdout;
const native = async (args) => {
  const output = JSON.parse(await run(codex, [...args, "--json"]));
  evidence.steps.push({ command: ["codex", ...args], result: output }); return output;
};
const git = (args, cwd) => run("git", args, cwd);
async function manifestAt(directory) {
  try { return { path: join(directory, "plugin.json"), value: JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) }; }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const path = join(directory, ".codex-plugin/plugin.json");
    return { path, value: JSON.parse(await readFile(path, "utf8")) };
  }
}
async function connect(directory) {
  const client = new Client({ name: "native-plugin-upgrade-verification", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [join(directory, "runtime/cli.mjs"), "serve", "--plugin"], env, stderr: "pipe" }));
  clients.push(client); return client;
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.structuredContent?.outcome, "error", JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
// 发布验证也要覆盖受保护的失败路径：显式 workspace 不应被升级迁移成自动 projects。
async function callError(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.structuredContent?.outcome, "error", JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
try {
  for (const directory of [home, repository, served, workspaces]) await mkdir(directory, { recursive: true });
  // 原生升级验证使用旧版也能读取的最小配置，明确关闭远程上传，保留本地诊断供验收。
  await mkdir(join(home, "project-dev-agent"));
  await writeFile(join(home, "project-dev-agent/runtime.json"), JSON.stringify({
    schema_version: 1, revision: randomUUID(), mode: "auto", diagnostics: {
      local: true, upload: false, notice_version: null, endpoint: null,
      write_token: null, enabled_at: null, upload_epoch: null,
    },
  }) + "\n");
  await cp(join(root, ".agents/plugins"), join(repository, ".agents/plugins"), { recursive: true });
  const source = join(repository, "plugins/project-dev-agent");
  await cp(join(root, "plugins/project-dev-agent"), source, { recursive: true });
  const { path: manifestPath, value: manifest } = await manifestAt(source);
  const current = manifest.version;
  let prior = `${current}-upgrade-test.1`;
  if (priorTag) {
    // 从本地已发布标签还原真实旧包，覆盖旧版本到新版的配置与任务兼容。
    const archive = join(temporary, "previous-release.tar");
    await git(["archive", "--format=tar", `--output=${archive}`, priorTag, ".agents/plugins", "plugins/project-dev-agent"], root);
    await rm(source, { recursive: true });
    await run("tar", ["-xf", archive, "-C", repository], temporary);
    prior = (await manifestAt(source)).value.version;
    assert.notEqual(prior, current, "Previous release must differ from the target");
    evidence.scenario = `Published ${prior} to ${current} using an isolated native Git marketplace`;
  } else {
    // 合成旧包也要使 Codex 清单、磁盘包版本和运行进程的版本一致。
    const packagePath = join(source, "package.json");
    const packageInfo = JSON.parse(await readFile(packagePath, "utf8"));
    await writeFile(packagePath, JSON.stringify({ ...packageInfo, version: prior }));
    manifest.version = prior;
    await writeFile(manifestPath, JSON.stringify(manifest));
    // 运行时已经压缩成 tar，合成旧版本时同步改写包内 CLI 和启动器的版本指纹。
    const runtimeArchive = join(source, "runtime/runtime-bundle.tgz");
    const runtimeDirectory = join(temporary, "synthetic-runtime");
    await mkdir(runtimeDirectory, { recursive: true });
    await run("tar", ["-xzf", runtimeArchive, "-C", runtimeDirectory], temporary);
    const bundlePath = join(runtimeDirectory, "cli.mjs");
    const bundle = await readFile(bundlePath, "utf8");
    assert.equal(bundle.split(JSON.stringify(current)).length, 2, "Runtime version must occur exactly once");
    await writeFile(bundlePath, bundle.replace(JSON.stringify(current), JSON.stringify(prior)));
    await run("tar", ["-czf", runtimeArchive, "-C", runtimeDirectory,
      "cli.mjs", "hooks.mjs", "symbol-index.mjs", "behavior-reporter.mjs", "playwright-reporter.mjs"], temporary);
    const archive = await readFile(runtimeArchive);
    const loaderPath = join(source, "runtime/loader.mjs");
    const loader = await readFile(loaderPath, "utf8");
    // 合成旧包时 CLI 字节已改变，按真实构建规则重新计算每个缓存资产的大小和摘要。
    const proofs = Object.fromEntries(await Promise.all(["cli.mjs","hooks.mjs","symbol-index.mjs","behavior-reporter.mjs","playwright-reporter.mjs"].map(async name => {
      const bytes = await readFile(join(runtimeDirectory,name));
      return [name,{size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}];
    })));
    await writeFile(loaderPath, loader
      .replace(/const FILE_PROOFS = .*?;\n/, () => "const FILE_PROOFS = " + JSON.stringify(proofs) + ";\n")
      .replace(/const VERSION = "[^"]+";/, `const VERSION = ${JSON.stringify(prior)};`)
      .replace(/const ARCHIVE_SHA256 = "[^"]+";/, `const ARCHIVE_SHA256 = ${JSON.stringify(createHash("sha256").update(archive).digest("hex"))};`));
  }
  await git(["init", "-b", "main"]);
  const commit = async (message) => { await git(["add", "."]); await git(["-c", "user.name=Plugin test", "-c", "user.email=plugin-test@example.invalid", "commit", "-m", message]); };
  await commit("Synthetic old release for upgrade verification");
  await git(["clone", "--bare", repository, remote], temporary);
  await git(["update-server-info"], remote);
  http = createServer(async (request, response) => {
    try {
      if (failRequests) { response.writeHead(503); response.end("Temporary download failure"); return; }
      const url = new URL(request.url, "http://127.0.0.1");
      const file = resolve(served, `.${decodeURIComponent(url.pathname)}`);
      if (!file.startsWith(served + sep)) throw new Error("Invalid path");
      response.end(await readFile(file));
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise((done, reject) => { http.once("error", reject); http.listen(0, "127.0.0.1", done); });
  const url = `http://127.0.0.1:${http.address().port}/remote.git`;
  await native(["plugin", "marketplace", "add", url, "--ref", "main"]);
  const installed = await native(["plugin", "add", pluginId]);
  assert.equal(installed.version, prior);
  const sample = JSON.parse(await run(process.execPath, [join(installed.installedPath, "runtime/cli.mjs"), "sample", "create", "--destination", join(workspaces, "sample")]));
  const first = await connect(installed.installedPath);
  assert.equal((await call(first, "plugin_status")).data.version, prior);
  await call(first, "plugin_configure", { workspace: workspaces, apply: true, expected_revision: null });
  const task = (await call(first, "task_open", { project: sample.path, requirement: "Preserve state across native upgrade",
    acceptance_criteria: [{ id: "preserve", description: "Retain active task and workspace" }] })).data;
  const settingsBefore = await readFile(join(home, "project-dev-agent/settings.json"), "utf8");
  await first.close();
  await rm(source, { recursive: true });
  await cp(join(root, "plugins/project-dev-agent"), source, { recursive: true });
  await commit("Current release for upgrade verification");
  await git(["push", remote, "main"]);
  await git(["update-server-info"], remote);
  const configurationBeforeUpgrade = await readFile(join(home, "config.toml"), "utf8");
  // 与更新 Skill 相同的单次覆盖：源、协议和 ref 保持原样，不先删源，也不手改缓存。
  const sparseConfiguration = ["-c", 'marketplaces.project-dev-team.sparse_paths=[".agents/plugins","plugins/project-dev-agent"]'];
  // 先让真实 Git 源返回下载失败，确认失败不会把旧缓存或安装记录报告为新版。
  failRequests = true;
  try {
    await assert.rejects(() => native([...sparseConfiguration, "plugin", "marketplace", "upgrade", "project-dev-team"]), /upgrade failure|Failed to upgrade/);
  } finally { failRequests = false; }
  const afterFailure = await native(["plugin", "list", "--marketplace", "project-dev-team"]);
  assert.equal(afterFailure.installed.find((item) => item.pluginId === pluginId)?.version, prior);
  assert.equal(await readFile(join(home, "config.toml"), "utf8"), configurationBeforeUpgrade);
  assert.equal(await readFile(join(home, "project-dev-agent/settings.json"), "utf8"), settingsBefore);
  evidence.failed_refresh_preserved_installed_version = true;
  const traceBeforeUpgrade = (await readFile(tracePath, "utf8")).split("\n").length - 1;
  await native([...sparseConfiguration, "plugin", "marketplace", "upgrade", "project-dev-team"]);
  assert.equal(await readFile(join(home, "config.toml"), "utf8"), configurationBeforeUpgrade);
  // 回归真实下载路径：刷新必须使用部分克隆，不能重新下载历史中的全部源码对象。
  const upgradeCommands = (await readFile(tracePath, "utf8")).split("\n").slice(traceBeforeUpgrade)
    .filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === "start")
    .map((event) => event.argv);
  const clone = upgradeCommands.find((args) => args.includes("clone"));
  assert.ok(clone?.includes("--filter=blob:none"), `更新仍在完整克隆仓库：${JSON.stringify(clone)}`);
  const sparse = upgradeCommands.find((args) => args.includes("sparse-checkout"));
  assert.ok(sparse?.includes(".agents/plugins") && sparse.includes("plugins/project-dev-agent"));
  evidence.upgrade_uses_partial_clone = true;
  evidence.upgrade_sparse_paths = [".agents/plugins", "plugins/project-dev-agent"];
  const refreshedPath = join(dirname(installed.installedPath), current);
  try {
    const status = JSON.parse(await run(process.execPath, [join(refreshedPath, "runtime/cli.mjs"), "plugin", "status"]));
    evidence.refresh_updates_cached_runtime = status.data.version === current;
  } catch { evidence.refresh_updates_cached_runtime = false; }
  const afterRefresh = await native([...sparseConfiguration, "plugin", "list", "--marketplace", "project-dev-team"]);
  evidence.refresh_updates_installed_version = afterRefresh.installed.find((item) => item.pluginId === pluginId)?.version === current;
  // 桌面启动不会携带命令行覆盖，普通读取也必须看到同一新版缓存。
  const ordinaryList = await native(["plugin", "list", "--marketplace", "project-dev-team"]);
  assert.equal(ordinaryList.installed.find((item) => item.pluginId === pluginId)?.version, current);
  evidence.ordinary_plugin_list_sees_new_version = true;
  // add is the native ensure-installed operation; records whether refresh alone was sufficient.
  const updated = await native([...sparseConfiguration, "plugin", "add", pluginId]);
  assert.equal(updated.version, current);
  const second = await connect(updated.installedPath);
  assert.equal((await call(second, "plugin_status")).data.version, current);
  // 安装/读取状态不迁移；用户主动设置的显式 workspace 必须保留边界，同时保留原任务。
  assert.equal(await readFile(join(home, "project-dev-agent/settings.json"), "utf8"), settingsBefore);
  await call(second, "project_prepare", { project: sample.path, apply: true });
  assert.equal((await call(second, "task_check", { project: sample.path })).data.recorded_task.id, task.id);
  const scopeAfter = (await call(second, "plugin_status")).data;
  assert.equal(scopeAfter.scope_mode, "workspace");
  assert.equal(scopeAfter.workspace, workspaces);
  const secondProject = JSON.parse(await run(process.execPath, [join(updated.installedPath, "runtime/cli.mjs"), "sample", "create", "--destination", join(temporary, "separate-project-b")]));
  const outside = await callError(second, "project_prepare", { project: secondProject.path, apply: true });
  assert.equal(outside.code, "PROJECT_OUTSIDE_WORKSPACE");
  assert.equal((await call(second, "task_check", { project: sample.path })).data.recorded_task.id, task.id);
  evidence.explicit_workspace_preserved = true;
  evidence.cross_project_prepare_preserves_original_task = true;
  evidence.installed_runtime_versions = [prior, current];
  evidence.project_task_preserved = true;
  evidence.persistent_configuration_preserved = true;
  evidence.native_hook_discovery = await verifyHookDiscovery(codex, home, sample.path, pluginId);
  evidence.native_mcp_connection = await verifyNativeMcp(codex, home, sample.path, current);
  // 原生刷新、MCP 重启与宿主发现完成后，测试的关闭选择也必须保留。
  assert.equal(JSON.parse(await readFile(join(home, "project-dev-agent/runtime.json"), "utf8")).diagnostics.upload, false);
  evidence.remote_diagnostics_disabled = true;
  evidence.result = "passed";
  await mkdir(join(root, "work"), { recursive: true });
  // Temporary paths in the detailed local log are not release artifacts.
  await writeFile(join(root, "work/native-plugin-upgrade.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ result: evidence.result, refresh_updates_installed_version: evidence.refresh_updates_installed_version,
    refresh_updates_cached_runtime: evidence.refresh_updates_cached_runtime, installed_runtime_versions: evidence.installed_runtime_versions,
    upgrade_uses_partial_clone: evidence.upgrade_uses_partial_clone,
    failed_refresh_preserved_installed_version: evidence.failed_refresh_preserved_installed_version,
    persistent_configuration_preserved: true, project_task_preserved: true, explicit_workspace_preserved: true, cross_project_prepare_preserves_original_task: true,
    remote_diagnostics_disabled: evidence.remote_diagnostics_disabled,
    native_hook_discovery: evidence.native_hook_discovery, native_mcp_connection: evidence.native_mcp_connection,
    explicit_workspace_preserved: evidence.explicit_workspace_preserved }));
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  if (http?.listening) await new Promise((done) => http.close(done));
  // 宿主退出后 Git 可能仍在释放最后一个暂存目录，短暂的 ENOTEMPTY 不应覆盖验收结果。
  if (process.env.PROJECT_DEV_KEEP_VERIFY !== "1") await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  else console.error(`Verification kept at ${temporary}`);
}
