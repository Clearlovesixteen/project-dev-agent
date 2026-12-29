import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { handleHook } from "../src/hooks/handler.js";
import type { DiagnosticContext } from "../src/observability/diagnostic-context.js";
import { PluginSettings } from "../src/plugin-settings.js";
import { ParticipationStore } from "../src/workflow/participation.js";
import { RuntimeSettings } from "../src/runtime/config.js";
import { createServer } from "../src/server.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";

const sources = ["src/auth.js", "src/view.js", "src/service.js", "src/store.js", "src/system.js"];
const shell = (cmd: string, shell = "bash") => ({ tool_name: "exec_command", tool_input: { cmd, shell } });
const patch = (file: string) => ({ tool_name: "apply_patch", tool_input: {
  patch: "*** Begin Patch\n*** Update File: " + file + "\n@@\n+// 已批准的注释\n*** End Patch",
} });

// 正例同时覆盖不同宿主语法、引用、目录和显式路径分隔符。目标文件来自样例仓库。
function readCases() {
  return ["bash", "pwsh", "cmd"].flatMap(dialect => [
    ...["HEAD", "main", "refs/heads/main"].flatMap(ref =>
      ["src", "tests", "docs/account-policy.md", "src/auth.js", "README.md", "AGENTS.md"]
        .map((path, i) => "git ls-tree -r --name-only " + ref + (i % 2 ? " -- " : " ") + path)),
    "git tag --list", "git tag --list v0.16.7",
  ].map(command => shell(command, dialect)));
}

// 每例均已有合法任务与目标清单，拒绝不能依赖未初始化、缺任务等偶然原因。只调用写前判断，不执行破坏性命令。
function protectedCases() {
  return ["bash", "pwsh", "cmd"].flatMap(dialect => [
    "git tag v0.16.7", "git tag -d v0.16.7", "git tag --list --delete old", "git tag --list --format=bad",
    "git -C ../other tag --list", "git ls-tree -r --name-only HEAD ../other", "git ls-tree -r --name-only HEAD -- /tmp",
    "git ls-tree -r --name-only HEAD --output=result", "git ls-tree -r --name-only HEAD src > result.log",
    "git ls-tree -r --name-only HEAD src | tee other.js", "git tag --list && touch unplanned.js",
    "git tag --list | node -e doSomething", "git ls-tree -r --name-only HEAD src && git reset --hard",
    "git ls-tree -r --name-only HEAD src && git clean -fd", "git ls-tree -r --name-only HEAD src | rg --pre=node x",
    "git ls-tree -r --name-only HEAD src | sed -i script other.js", "git tag --list >> src/unplanned.js",
    "git ls-tree -r --name-only HEAD -- *.ts", "git ls-tree -r --name-only HEAD -- src/*",
    "git ls-tree -r --name-only " + (dialect === "cmd" ? "%REF%" : "$REF") + " src",
  ].map(command => shell(command, dialect)));
}

// 五个真实目标各走八种授权路径，避免把拦截器整体失效误当作授权写入通过。
function authorizedCases() {
  return sources.flatMap(path => [
    patch(path), { tool_name: "Edit", tool_input: { file_path: path } }, { tool_name: "Write", tool_input: { file_path: path } },
    shell("touch " + path), shell("cp README.md " + path), shell("tee " + path),
    shell("sed -i 's/foo/bar/' " + path), shell("touch " + path + " && git status --short"),
  ]);
}

test("写前判定矩阵使用真实工作树和任务，分别统计误拦与错误放行", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const home = join(fixture.root, "home"); await mkdir(home);
  await new RuntimeSettings(home).configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: { upload: false } });
  const interaction = { session_id: "gate-owner", turn_id: "current" };
  const guard = async (input: object) => {
    let context: DiagnosticContext = { version: 1 };
    const result = await handleHook({ hook_event_name: "PreToolUse", cwd: fixture.path, ...interaction, ...input },
      "/installed/project-dev-agent", home, { onDiagnostic: value => { context = value; } });
    const output = result.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    return { context, denied: output?.permissionDecision === "deny", reason: output?.permissionDecisionReason };
  };
  // 先在未登记仓库跑读取，确保短路径完全不依赖上下文或所有者。
  await t.test("60 条合法查询不进入任务检查", async () => {
    const reads = readCases(); assert.equal(reads.length, 60);
    const misses = [];
    for (const sample of reads) {
      const result = await guard(sample);
      if (result.denied || result.context.command_class !== "read_only") misses.push(sample.tool_input);
    }
    assert.deepEqual(misses, []);
  });

  const plugin = new PluginSettings(home), server = createServer(project => plugin.bind(project), undefined, plugin);
  const client = new Client({ name: "gate-policy-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair(); await server.connect(right); await client.connect(left);
  t.after(() => client.close()); t.after(() => server.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { project: fixture.path, ...args, interaction } });
    const parsed = ToolResultSchema.parse(result.structuredContent);
    assert.notEqual(parsed.outcome, "error", JSON.stringify(parsed));
    return parsed;
  };
  const write = patch(sources[0]!);
  assert.match((await guard(write)).reason!, /project_prepare/);
  await call("project_prepare", { apply: true }); await call("project_scan");
  assert.equal((await guard(write)).context.required_action, "query_context");
  await call("project_context", { paths: sources });
  assert.equal((await guard(write)).context.required_action, "open_task");
  const opened = await call("task_open", await withImplementationBasis(fixture.path, {
    requirement: "为现有账户模块补充代码说明", acceptance_criteria: [{ id: "auth", description: "现有行为不变" }],
  }));
  const task = opened.data as { id: string; revision: number };
  const planned = await call("task_update", { task_id: task.id, expected_revision: task.revision,
    change_items: sources.map((path, i) => ({ id: "path-" + i, target_path: path, action: "modify",
      requirement: "补充现有账户流程注释", rationale: "说明已有模块职责", sources: [{ kind: "code", reference: path }] })) });
  assert.equal(planned.code, "TASK_UPDATED", JSON.stringify(planned));

  await t.test("进入基线检查前切到同提交另一分支，不能沿用入口授权，切回后允许原写入", async () => {
    // 在真实临时仓库中同步切换 HEAD，精确落在入口绑定与写前核验之间，不依赖调度时机。
    const switchTo = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=" + devNull, "switch", "--quiet", ...args],
      { cwd: fixture.path, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
    let switched = false;
    const result = await handleHook({ hook_event_name: "PreToolUse", cwd: fixture.path, ...interaction, ...write,
      tool_use_id: "switch-before-baseline" }, "/installed/project-dev-agent", home, {
      onDiagnostic: value => {
        let stage = value.stage;
        Object.defineProperty(value, "stage", { enumerable: true, configurable: true, get: () => stage,
          set(next: DiagnosticContext["stage"]) {
            stage = next;
            if (next === "baseline" && !switched) { switchTo("-c", "parallel-at-same-commit"); switched = true; }
          } });
      },
    });
    assert.ok(switched);
    const response = result.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string };
    assert.equal(response.permissionDecision, "deny");
    assert.match(response.permissionDecisionReason!, /基线/);
    switchTo("main");
    // 后续矩阵第一项即原目标写入，仍须允许，且拒绝的调用不能被计入已写次数。
  });
  await t.test("40 条授权写入必须完成目标和依据检查", async () => {
    const writes = authorizedCases(); assert.equal(writes.length, 40);
    for (const [index, sample] of writes.entries()) {
      const event = { ...sample, tool_use_id: "authorized-" + index };
      const result = await guard(event);
      assert.equal(result.denied, false, result.reason);
      assert.equal(result.context.decision, "allow");
      assert.equal(result.context.target_scope, "within", JSON.stringify(sample));
      assert.equal(result.context.basis_state, "ready");
      const post = await guard({ ...event, hook_event_name: "PostToolUse", tool_response: { success: true } });
      assert.equal(post.context.decision, "allow", JSON.stringify(event));
    }
    const status = await new ParticipationStore(home).status(fixture.path, interaction);
    assert.equal(status.write_tool_calls, writes.length);
    assert.equal(status.state, "check_required");
  });
  await t.test("60 条应受保护的操作不借 Git 只读查询绕开范围检查", async () => {
    const protectedInputs = protectedCases(); assert.equal(protectedInputs.length, 60);
    for (const sample of protectedInputs) {
      const result = await guard(sample);
      assert.equal(result.denied, true, JSON.stringify(sample));
      assert.equal(result.context.decision, "deny");
      assert.equal(result.context.stage, "target");
    }
  });
  // 同一请求对象被宿主改参数后必须重新分类，换轮次或持有者也不能继承授权。
  const reused = shell("git tag --list");
  assert.equal((await guard(reused)).denied, false);
  reused.tool_input.cmd += " && touch unplanned.js";
  assert.equal((await guard(reused)).denied, true);
  // 即使后一段写入已登记，前一段未确认的 Git 操作仍需保护。
  assert.equal((await guard(shell("git tag --list --delete other && touch src/auth.js"))).denied, true);
  assert.equal((await guard({ ...write, session_id: "someone-else" })).context.required_action, "ask_owner");
  const missingTurn = await guard({ ...write, turn_id: undefined });
  assert.equal(missingTurn.denied, true);
  assert.equal(missingTurn.context.required_action, "review_runtime");
  assert.match(missingTurn.reason!, /turn_id/);
  interaction.turn_id = "resumed";
  assert.equal((await guard(write)).context.required_action, "check_task");
  await call("task_check", { task_id: task.id, mode: "resume" });
  assert.equal((await guard(write)).context.decision, "allow");
});
