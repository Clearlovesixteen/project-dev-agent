import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";
import { PluginSettings } from "../src/plugin-settings.js";
import { RuntimeSettings } from "../src/runtime/config.js";
import { createServer } from "../src/server.js";
import { handleHook } from "../src/hooks/handler.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { ParticipationStore } from "../src/workflow/participation.js";
import { DiagnosticWriter } from "../src/observability/writer.js";
import { TaskStore } from "../src/storage/task-store.js";
import { bindWorktree } from "../src/git/index.js";
import { publishModelShadow } from "../src/project-knowledge/service.js";

async function setup(t: test.TestContext) {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const home = await mkdtemp(join(tmpdir(), "pda-native-flow-")); t.after(() => rm(home, { recursive: true, force: true }));
  const settings = new RuntimeSettings(home);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: false } });
  const plugin = new PluginSettings(home), server = createServer(project => plugin.bind(project), undefined, plugin);
  const client = new Client({ name: "native-participation-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair(); await server.connect(right); await client.connect(left);
  t.after(() => client.close()); t.after(() => server.close());
  let sequence = 0;
  const session = { session_id: "native-owner", turn_id: "native-turn" };
  const hook = (input: object) => handleHook({ cwd: fixture.path, ...session, ...input }, "/installed/project-dev-agent", home);
  const call = async (name: string, args: Record<string, unknown> = {}, actor: { agent_id?: string; session_id?: string } = {}) => {
    const original = { project: fixture.path, ...args };
    const prepared = await hook({ ...actor, hook_event_name: "PreToolUse", tool_name: `mcp__project_dev__${name}`, tool_input: original, tool_use_id: `mcp-${sequence++}` });
    const native = prepared.hookSpecificOutput as { updatedInput?: Record<string, unknown>; permissionDecision?: string } | undefined;
    assert.notEqual(native?.permissionDecision, "deny", JSON.stringify(prepared));
    const result = await client.callTool({ name, arguments: native?.updatedInput ?? original });
    return ToolResultSchema.parse(result.structuredContent);
  };
  return { fixture, home, settings, plugin, hook, call, session };
}

/** 通过正常 MCP 入口为指定工作树准备实施依据和范围，钩子测试不伪造就绪记录。 */
async function prepareAuthWrite(s: Awaited<ReturnType<typeof setup>>, project = s.fixture.path) {
  assert.equal((await s.call("project_prepare", { project, apply: true })).outcome, "ok");
  assert.equal((await s.call("project_scan", { project })).outcome, "ok");
  assert.notEqual((await s.call("project_context", { project, paths: ["src/auth.js"] })).outcome, "error");
  const opened = await s.call("task_open", { project, ...await withImplementationBasis(project, {
    requirement: "在认证入口补充说明", acceptance_criteria: [{ id: "auth", description: "认证行为符合已有约定" }],
  }) });
  assert.equal(opened.code, "TASK_OPENED", JSON.stringify(opened));
  const task = opened.data as { id: string; revision: number };
  assert.equal((await s.call("task_update", { project, task_id: task.id, expected_revision: task.revision, change_items: [{
    id: "auth", target_path: "src/auth.js", action: "modify", requirement: "补充认证入口说明", rationale: "沿用已有认证入口",
    sources: [{ kind: "code", reference: "src/auth.js" }],
  }] })).code, "TASK_UPDATED");
}

const patchFor = (...paths: string[]) => "*** Begin Patch\n" + paths.map(path => `*** Update File: ${path}\n@@\n+// 已计划的认证说明`).join("\n") + "\n*** End Patch";
const denied = (result: Record<string, unknown>) => (result.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === "deny";

test("声明变更的任务在首写前获得计划提示，有历史实现时切换到原任务复核", async t => {
  const s = await setup(t);
  await prepareAuthWrite(s);
  const store = new TaskStore(s.fixture.path), task = (await store.active())!;
  await s.call("task_update", { task_id: task.id, expected_revision: task.revision,
    business_assessment: { state: "changed", reason: "认证边界将发生变化，需要核对原业务规则", model_ids: [], delta_ids: [] } });
  const edit = () => s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "business-write", tool_input: { patch: patchFor("src/auth.js") } });
  const early = await edit();
  assert.equal(denied(early), true);
  assert.match(JSON.stringify(early), /task_update\.business_plan\b/);
  // 模拟从旧会话接手时已发生的实现，不能再建议原样补录开工计划。
  const path = join(s.fixture.path, "src/auth.js");
  await writeFile(path, (await readFile(path, "utf8")) + "\n// 旧会话已经修改实现\n");
  const late = await edit();
  assert.equal(denied(late), true);
  assert.match(JSON.stringify(late), /business_plan_recovery/);
  const review = await s.call("task_check", { task_id: task.id });
  assert.ok((review.data as any).recovery_actions.some((item: { action: string }) => item.action === "review_late_business_plan"));
});

test("查看有歧义的无关模型和符号详情后，当前任务的已查实依据仍可用于写入", async t => {
  const s = await setup(t);
  const binding = await bindWorktree(s.fixture.path);
  for (const sha256 of ["a".repeat(64), "b".repeat(64)]) await publishModelShadow(binding, {
    id: "unrelated", module: "other", revision: 1, related_versions: [{ path: "src/service.js", sha256 }],
  });
  await prepareAuthWrite(s);
  const store = new ParticipationStore(s.home);
  const before = await store.read(binding.root, s.session, binding.branch);
  assert.equal(before?.context_ready, true);
  const lookup = await s.call("project_context", { model_id: "unrelated" });
  assert.equal(lookup.outcome, "incomplete");
  const bySymbol = await s.call("project_context", { code_locations: [{ path: "src/auth.js", symbol: "unknownSymbol" }] });
  assert.notEqual(bySymbol.outcome, "error");
  const after = await store.read(binding.root, s.session, binding.branch);
  assert.equal(after?.context_id, before?.context_id);
  const write = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "after-lookups", tool_input: { patch: patchFor("src/auth.js") } });
  assert.equal(denied(write), false, JSON.stringify(write));
});

test("当前任务在同仓库工作树 B，前后钩子核对实际目标并拒绝混合工作树和链接跳转", async t => {
  const s = await setup(t);
  assert.equal((await s.call("project_prepare", { apply: true })).outcome, "ok");
  const alias = join(s.fixture.root, "next-worktree");
  execFileSync("git", ["worktree", "add", "-b", "next-worktree", alias], { cwd: s.fixture.path, stdio: "pipe" });
  const project = await realpath(alias);
  await prepareAuthWrite(s, project);

  const input = { tool_name: "apply_patch", tool_use_id: "worktree-b", tool_input: { patch: patchFor(join(alias, "src/auth.js")) } };
  const guard = await s.hook({ hook_event_name: "PreToolUse", ...input });
  assert.equal(denied(guard), false, JSON.stringify(guard));
  await s.hook({ hook_event_name: "PostToolUse", ...input, tool_response: "Success" });
  const store = new ParticipationStore(s.home);
  assert.equal((await store.status(project, s.session)).write_tool_calls, 1);
  assert.equal((await store.status(s.fixture.path, s.session)).write_tool_calls, 0);
  const withToolDirectory = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "tool-workdir",
    tool_input: { workdir: project, patch: patchFor("src/auth.js") } });
  assert.equal(denied(withToolDirectory), false, JSON.stringify(withToolDirectory));

  const mixed = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "mixed",
    tool_input: { patch: patchFor("src/auth.js", join(project, "src/auth.js")) } });
  assert.equal(denied(mixed), true);
  assert.match(JSON.stringify(mixed), /多个.*工作树/);
  await symlink(project, join(s.fixture.path, "alias-inside"));
  const linked = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "unsafe-link",
    tool_input: { patch: patchFor("alias-inside/src/auth.js") } });
  assert.equal(denied(linked), true);
  // 即使链接绕回当前工作树，工作树内部的符号链接也不作为补丁别名。
  await symlink(s.fixture.root, join(s.fixture.path, "parent-alias"));
  const loop = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "same-worktree-link",
    tool_input: { patch: patchFor(join("parent-alias", basename(s.fixture.path), "src/auth.js")) } });
  assert.equal(denied(loop), true);
  assert.match(JSON.stringify(loop), /符号链接/);
  const other = await createGitFixture(); t.after(other.cleanup);
  const outside = await s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "different-repository",
    tool_input: { patch: patchFor(join(other.path, "src/auth.js")) } });
  assert.equal(denied(outside), true);
  assert.match(JSON.stringify(outside), /仓库/);
});

test("原生身份 → 实际 MCP 上下文与任务 → 修改前检查 → 修改后检查完整贯通", async t => {
  const s = await setup(t);
  const prepared = await s.call("project_prepare", { apply: true }); assert.equal(prepared.outcome, "ok");
  assert.equal((prepared.data as any).participation.state, "unobserved");
  assert.equal((await s.call("project_scan")).outcome, "ok");
  assert.notEqual((await s.call("project_context", { query: "account auth", paths: ["src/auth.js"] })).outcome, "error");
  const input = await withImplementationBasis(s.fixture.path, {
    requirement: "核对现有认证模块，追加说明注释", acceptance_criteria: [{ id: "a", description: "认证逻辑保持有效且注释清楚" }],
  });
  const opened = await s.call("task_open", input); assert.equal(opened.code, "TASK_OPENED", JSON.stringify(opened));
  const task = opened.data as any; assert.equal(task.owner.session_id, s.session.session_id);
  assert.equal((await s.call("task_open", input)).code, "TASK_REUSED");
  assert.equal((await s.call("task_update", { task_id: task.id, expected_revision: 0, change_items: [{
    id: "auth", target_path: "src/auth.js", action: "modify", requirement: "补充认证说明", rationale: "沿用已有认证实现和入口",
    sources: [{ kind: "code", reference: "src/auth.js" }],
  }] })).outcome, "ok");
  const write = { tool_name: "apply_patch", tool_use_id: "actual-patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/auth.js\n@@\n+// 认证说明\n*** End Patch" } };
  const unplanned = await s.hook({ hook_event_name: "PreToolUse", ...write, tool_input: { command: "*** Begin Patch\n*** Update File: src/service.js\n@@\n+// 不属于本次范围\n*** End Patch" } });
  assert.equal((unplanned.hookSpecificOutput as any)?.permissionDecision, "deny");
  assert.match((unplanned.hookSpecificOutput as any)?.permissionDecisionReason, /修改清单/);
  const guard = await s.hook({ hook_event_name: "PreToolUse", ...write });
  assert.equal((guard.hookSpecificOutput as any)?.permissionDecision, undefined, JSON.stringify(guard));
  const path = join(s.fixture.path, "src/auth.js"); await writeFile(path, (await readFile(path, "utf8")) + "\n// 认证说明\n");
  await s.hook({ hook_event_name: "PostToolUse", ...write, tool_response: "Success" });
  const store = new ParticipationStore(s.home);
  assert.equal((await store.status(s.fixture.path, s.session)).state, "check_required");
  await s.call("task_check");
  const status = await store.status(s.fixture.path, s.session);
  assert.equal(status.write_tool_calls, 1); assert.equal(status.checked_write_tool_calls, 1);
  assert.equal(status.state, "incomplete", "完成检查不等于全部验收通过");
  const events = (await new DiagnosticWriter(s.home).read()).events;
  assert.ok(events.some(event => event.reason_code === "WRITE_READY"));
  assert.ok(events.some(event => event.event_name === "task.transitioned" && event.attributes.phase === "active"));
  assert.ok(events.filter(event => event.event_name === "tool.finished" && event.attributes.tool !== "plugin_status").every(event => event.session_id));
  assert.ok(!JSON.stringify(events).includes(input.requirement));
  assert.ok(!JSON.stringify(events).includes(s.fixture.path));
  s.session.turn_id = "next-turn";
  const nextTurn = await s.hook({ hook_event_name: "PreToolUse", ...write });
  assert.equal((nextTurn.hookSpecificOutput as any)?.permissionDecision, "deny");
  assert.match((nextTurn.hookSpecificOutput as any)?.permissionDecisionReason, /本轮尚未核对任务/);
});

test("正常写入复用当前源码的依据，配置变化和会话压缩分别撤销旧资格", async t => {
  const s = await setup(t);
  await prepareAuthWrite(s);
  const store = new ParticipationStore(s.home), binding = await bindWorktree(s.fixture.path);
  const guard = (id: string) => s.hook({ hook_event_name: "PreToolUse", tool_name: "apply_patch",
    tool_use_id: id, tool_input: { patch: patchFor("src/auth.js") } });
  assert.equal(denied(await guard("one")), false);
  const first = await store.read(binding.root, s.session, binding.branch);
  assert.match(first!.basis_receipt!, /^[0-9a-f]{64}$/);
  assert.equal(denied(await guard("two")), false);
  assert.equal((await store.read(binding.root, s.session, binding.branch))?.basis_receipt, first!.basis_receipt);
  // 同一任务、同一个缓存：项目配置已排除原证据时必须拒绝。
  await writeFile(join(s.fixture.path, ".project-dev/project.yaml"), 'schema_version: 1\nexclude_paths: ["AGENTS.md"]\n');
  assert.match(JSON.stringify(await guard("excluded")), /依据来源已失效/);
  await s.hook({ hook_event_name: "SessionStart", source: "compact" });
  const compacted = await store.read(binding.root, s.session, binding.branch);
  assert.equal(compacted?.context_ready, false); assert.equal(compacted?.basis_receipt, null);
  assert.deepEqual(compacted?.pending_tools, ["one", "two"]);
  assert.match(JSON.stringify(await guard("compact")), /project_context/);
});

test("跨轮续接不触发完整审查；保留待验收计数和范围，正式检查独立执行", async t => {
  const s = await setup(t); await prepareAuthWrite(s);
  const patch = { tool_name: "apply_patch", tool_use_id: "plan-write", tool_input: { patch: patchFor("src/auth.js") } };
  assert.equal(denied(await s.hook({ hook_event_name: "PreToolUse", ...patch })), false);
  await s.hook({ hook_event_name: "PostToolUse", ...patch, tool_response: "Success" });
  s.session.turn_id = "another-turn";
  const resume = await s.call("task_check", { mode: "resume" });
  assert.equal(resume.code, "TASK_CONTINUATION_READY");
  assert.equal((resume.data as any).quality_checked, false);
  assert.equal((resume.data as any).review_snapshot, undefined);
  const status = await new ParticipationStore(s.home).status(s.fixture.path, s.session);
  assert.equal(status.state, "check_required"); assert.equal(status.checked_write_tool_calls, 0);
  assert.equal(denied(await s.hook({ hook_event_name: "PreToolUse", ...patch, tool_use_id: "continued" })), false);
  assert.equal(denied(await s.hook({ hook_event_name: "PreToolUse", ...patch, tool_input: { patch: patchFor("unplanned.txt") } })), true);
  const review = await s.call("task_check");
  assert.equal(typeof (review.data as any).review_snapshot, "string");
  const events = (await new DiagnosticWriter(s.home).read()).events;
  assert.ok(events.some(event => event.reason_code === "TASK_CONTINUATION_READY" && event.event_name === "tool.finished"));
  assert.ok(!events.some(event => event.reason_code === "TASK_CONTINUATION_READY" && event.event_name === "quality.checked"));
});

test("只补本插件身份，拒绝伪装会话；旧 manual 自动迁移后保留新版停用选择", async t => {
  const s = await setup(t);
  const other = await s.hook({ hook_event_name: "PreToolUse", tool_name: "mcp__other__task_open", tool_input: { text: "other plugin" } });
  assert.deepEqual(other, {});
  const forged = await s.hook({ hook_event_name: "PreToolUse", tool_name: "mcp__project_dev__task_open", tool_input: { project: s.fixture.path, interaction: { session_id: "another-owner" } } });
  assert.equal((forged.hookSpecificOutput as any)?.permissionDecision, "deny");
  const path = join(s.home, "project-dev-agent/runtime.json"), legacy = JSON.parse(await readFile(path, "utf8"));
  legacy.mode = "manual"; delete legacy.mode_origin; delete legacy.activation_policy_version; await writeFile(path, JSON.stringify(legacy));
  const migrated = await s.hook({ hook_event_name: "SessionStart", source: "startup" });
  assert.match((migrated.hookSpecificOutput as any)?.additionalContext, /Project Dev Agent 自动参与入口/);
  assert.equal((await s.settings.status()).activation.state, "enabled");
  assert.equal((await s.settings.current()).mode, "auto");
  await s.settings.configure({ apply: true, expected_revision: (await s.settings.current()).revision, mode: "manual" });
  assert.equal((await s.settings.status()).activation.state, "disabled");
  assert.deepEqual(await s.hook({ hook_event_name: "SessionStart", source: "startup" }), {});
});

test("显式挂起保留记录，恢复会检查冲突和会话归属，不自动中止其他任务", async t => {
  const s = await setup(t); await s.call("project_prepare", { apply: true });
  const input = { requirement: "保留可恢复的原始任务", acceptance_criteria: [{ id: "a", description: "任务可恢复" }] };
  const opened = await s.call("task_open", input), original = opened.data as any;
  const suspended = await s.call("task_update", { task_id: original.id, expected_revision: 0, phase: "suspended", suspend_reason: "当前任务暂停，先处理独立需求" });
  assert.equal(suspended.code, "TASK_SUSPENDED", JSON.stringify(suspended));
  // 新需求来自后续轮次，保持相同会话但不复用原轮次的幂等 ID。
  s.session.turn_id = "second-turn";
  const second = await s.call("task_open", { ...input, requirement: "处理另一个独立需求" }); assert.equal(second.code, "TASK_OPENED");
  assert.equal((await s.call("task_update", { task_id: original.id, expected_revision: 1, phase: "active" })).code, "ACTIVE_TASK_EXISTS");
  const next = second.data as any;
  assert.equal((await s.call("task_update", { task_id: next.id, expected_revision: 0, phase: "aborted", abort_reason: "回归测试完成，恢复原始任务" })).outcome, "ok");
  const resumed = await s.call("task_update", { task_id: original.id, expected_revision: 1, phase: "active" });
  assert.equal(resumed.code, "TASK_RESUMED", JSON.stringify(resumed));
  const saved = await new TaskStore(s.fixture.path).load(original.id);
  assert.equal(saved.lifecycle?.length, 2); assert.equal(saved.baseline_head, original.baseline_head);
  assert.equal(saved.lifecycle?.[0]?.reason, "当前任务暂停，先处理独立需求");
});

test("查询历史任务不覆盖本会话当前任务，也不记为本轮开发已完成", async t => {
  const s = await setup(t); await s.call("project_prepare", { apply: true });
  const input = { requirement: "保留历史任务供只读查询", acceptance_criteria: [{ id: "a", description: "历史查询保持只读" }] };
  const original = (await s.call("task_open", input)).data as any;
  await s.call("task_update", { task_id: original.id, expected_revision: 0, phase: "aborted", abort_reason: "结束原任务，保留原记录作为历史" });
  s.session.turn_id = "current-turn";
  const current = (await s.call("task_open", { ...input, requirement: "处理当前独立需求" })).data as any;
  const store = new ParticipationStore(s.home);
  assert.equal((await store.status(s.fixture.path, s.session)).task_id, current.id);
  assert.equal((await s.call("task_check", { task_id: original.id })).code, "TASK_INACTIVE");
  const status = await store.status(s.fixture.path, s.session);
  assert.equal(status.task_id, current.id);
  assert.equal(status.state, "task_bound");
});

test("主会话的子执行者先独立查依据并续接，只能改计划内文件，不能接管任务", async t => {
  const s = await setup(t); await prepareAuthWrite(s);
  const store = new TaskStore(s.fixture.path), task = (await store.active())!;
  const actor = { agent_id: "child-one" };
  const patch = (path: string) => s.hook({ ...actor, hook_event_name: "PreToolUse", tool_name: "apply_patch",
    tool_input: { patch: patchFor(path) } });
  assert.equal(denied(await patch("src/auth.js")), true);
  await s.call("project_context", { paths: ["src/auth.js"] }, actor);
  assert.equal(denied(await patch("src/auth.js")), true);
  const resume = await s.call("task_check", { mode: "resume" }, actor);
  assert.equal(resume.code, "TASK_CONTINUATION_READY");
  assert.equal((resume.data as any).collaboration.task_control, "owner_only");
  assert.equal(denied(await patch("src/auth.js")), false);
  assert.equal(denied(await patch("unplanned.js")), true);
  assert.equal(denied(await s.hook({ ...actor, hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_input: { command: "git add ." } })), true);
  assert.equal((await s.call("task_update", { task_id: task.id, expected_revision: task.revision, phase: "suspended",
    suspend_reason: "尝试挂起主任务" }, actor)).code, "TASK_SESSION_MISMATCH");
  assert.equal((await s.call("task_check", {}, { ...actor, session_id: "foreign" })).code, "TASK_SESSION_MISMATCH");
  assert.equal((await s.call("task_check", {}, actor)).outcome, "incomplete");
  assert.deepEqual((await store.active())!.owner, task.owner);
  assert.equal((await store.active())!.revision, task.revision);
});

test("项目级 observe 仍补齐显式 MCP 身份，同仓工作树继承，其他项目保留 auto", async t => {
  const s = await setup(t); await prepareAuthWrite(s);
  const other = await createGitFixture(); t.after(other.cleanup);
  const project = s.fixture.path, second = join(s.fixture.root, "linked-mode");
  execFileSync("git", ["worktree", "add", "-b", "scoped-mode", second], { cwd: project, stdio: "ignore" });
  const global = await s.settings.current();
  const preview = await s.settings.configure({ project, mode: "observe" });
  assert.ok("expected_revision" in preview);
  assert.equal((await s.settings.status(project)).mode, "auto");
  const apply = { project, mode: "observe", apply: true, expected_revision: preview.expected_revision };
  await s.settings.configure(apply);
  await assert.rejects(s.settings.configure(apply), { code: "RUNTIME_CHANGED" });
  assert.deepEqual(await s.settings.current(), global);
  assert.equal((await s.settings.status(other.path)).mode, "auto");
  assert.equal((await s.settings.status(second)).mode, "observe");
  assert.deepEqual(await s.hook({ hook_event_name: "SessionStart", cwd: second }), {});
  assert.equal((await s.call("task_check", { mode: "resume" })).code, "TASK_CONTINUATION_READY");
  assert.equal((await new DiagnosticWriter(s.home).read()).events.find(event => event.reason_code === "TASK_CONTINUATION_READY")?.mode, "observe");
  assert.equal(denied(await s.hook({ hook_event_name: "PreToolUse", tool_name: "mcp__project_dev__task_check",
    tool_input: { project, interaction: { session_id: "foreign" } } })), true);
  const build = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm run build" } };
  assert.equal(denied(await s.hook(build)), false);
  assert.equal(denied(await s.hook({ ...build, cwd: other.path })), true);
  assert.equal(denied(await s.hook({ ...build, tool_input: { command: "npm run build", workdir: other.path } })), true);
  assert.equal(denied(await s.hook({ ...build, tool_name: "apply_patch", tool_input: { patch: patchFor(join(other.path, "src/auth.js")) } })), true);
  await assert.rejects(s.settings.configure({ project, mode: "manual", diagnostics: { upload: true } }), { code: "CONFIGURATION_SEPARATE_REQUIRED" });
  await s.settings.configure({ project, mode: "inherit", expected_revision: (await s.settings.status(project)).revision, apply: true });
  assert.equal((await s.settings.status(second)).mode, "auto");
  assert.equal(denied(await s.hook(build)), true);
  // 反向场景，默认关闭自动参与，只有另一个项目开启，不能靠切换工作目录跨项目绕过。
  await s.settings.configure({ mode: "manual", apply: true, expected_revision: global.revision });
  await s.settings.configure({ mode: "auto", project: other.path, apply: true, expected_revision: (await s.settings.status(other.path)).revision });
  assert.equal(denied(await s.hook(build)), false);
  assert.equal(denied(await s.hook({ ...build, cwd: other.path })), true);
  assert.equal(denied(await s.hook({ ...build, tool_name: "apply_patch", tool_input: { patch: patchFor(join(other.path, "src/auth.js")) } })), true);
});

test("更新后一次取得真实紧凑审查，保留阻塞项与待修状态，失败更新不触发核验", async t => {
  const s = await setup(t); await prepareAuthWrite(s);
  const task = (await new TaskStore(s.fixture.path).active())!;
  const patch = { tool_name: "apply_patch", tool_use_id: "inline-edit", tool_input: { patch: patchFor("src/auth.js") } };
  assert.equal(denied(await s.hook({ ...patch, hook_event_name: "PreToolUse" })), false);
  await s.hook({ ...patch, hook_event_name: "PostToolUse", tool_response: { success: true } });
  const request = { task_id: task.id, expected_revision: task.revision, response_view: "compact", review_after_update: true,
    change_items: task.change_items.map(item => ({ ...item, rationale: "按需求核对认证入口注释" })) };
  const result = await s.call("task_update", request);
  assert.equal(result.code, "TASK_UPDATED", JSON.stringify(result));
  const receipt = result.data as any, review = receipt.review;
  assert.equal(receipt.revision, task.revision + 1);
  assert.equal(review.outcome, "incomplete"); assert.equal(review.data.revision, receipt.revision);
  assert.equal(review.data.recorded_task, undefined); assert.ok(review.data.blockers.length);
  assert.equal((await new ParticipationStore(s.home).status(s.fixture.path, s.session)).state, "incomplete");
  const events = (await new DiagnosticWriter(s.home).read()).events.filter(event => event.event_name === "quality.checked");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.outcome, "incomplete");
  const compact = (await s.call("task_check", { response_view: "compact" })).data as any;
  const full = (await s.call("task_check")).data as any;
  assert.equal(full.recorded_task.id, task.id); assert.equal(full.recorded_task.review, undefined);
  assert.equal(compact.review_snapshot, review.data.review_snapshot);
  assert.equal(full.review_snapshot, compact.review_snapshot);
  // 保存后附带的审查与单独读取复用同一证据分类，轻量续接不能签发它。
  const coverage = full.quality.acceptance_coverage;
  assert.equal(coverage.total, task.acceptance_criteria.length);
  assert.equal(coverage.items[0].acceptance_id, "auth");
  assert.deepEqual(compact.quality.acceptance_coverage, review.data.quality.acceptance_coverage);
  assert.equal(compact.quality.acceptance_coverage.gap_count, coverage.gap_count);
  assert.equal(compact.quality.acceptance_coverage.items, undefined);
  assert.equal(full.recorded_task.acceptance_coverage, undefined);
  const resume = (await s.call("task_check", { mode: "resume", task_id: task.id })).data as any;
  assert.equal(resume.quality_checked, false);
  assert.equal(resume.quality, undefined);
  assert.equal(resume.review_snapshot, undefined);
  assert.deepEqual(compact.recovery_actions, full.recovery_actions);
  assert.deepEqual(compact.blockers.map((i: any) => i.code), full.blockers.map((i: any) => i.code));
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  const retry = await s.call("task_update", request);
  assert.equal(retry.outcome, "error"); assert.equal((retry.data as any)?.review, undefined);
});

/** 捕获当前一次真实门禁返回，不依赖后台上报或任何全局模式。 */
async function authGuard(s: Awaited<ReturnType<typeof setup>>, id: string, extra: object = {}) {
  let context: import("../src/observability/diagnostic-context.js").DiagnosticContext | undefined;
  const result = await handleHook({ cwd: s.fixture.path, ...s.session, hook_event_name: "PreToolUse",
    tool_name: "apply_patch", tool_input: { patch: patchFor("src/auth.js") }, tool_use_id: id, ...extra },
    "/installed/project-dev-agent", s.home, { onDiagnostic: value => { context = value; } });
  return { blocked: denied(result), context: context!, detail: JSON.stringify(result) };
}

test("重复门禁只改提示，不刷新参与记录；同操作满足条件后恢复，跨轮次与命令重新计数", async t => {
  const s = await setup(t);
  assert.equal((await s.call("project_prepare", { apply: true })).outcome, "ok");
  const binding = await bindWorktree(s.fixture.path);
  const store = new ParticipationStore(s.home);
  const read = () => store.read(binding.root, s.session, binding.branch);
  const before = await read();
  for (const attempt of ["first", "repeated", "stalled"]) {
    const result = await authGuard(s, attempt);
    assert.equal(result.blocked, true);
    assert.equal(result.context.guard_progress, attempt, result.detail);
    if (attempt === "repeated") assert.match(result.detail, /重复查询前/);
    if (attempt === "stalled") assert.match(result.detail, /停止重复调用/);
  }
  assert.deepEqual(await read(), before);
  const { files, path } = await store.advisory(binding.root, s.session, binding.branch);
  assert.doesNotMatch(await files.read(path), /auth\.js|已计划的认证说明|native-owner|native-turn/);
  const snapshot = await files.read(path);
  const readOnly = await authGuard(s, "readonly", { tool_name: "exec_command", tool_input: { cmd: "rg -n token src" } });
  assert.equal(readOnly.blocked, false);
  assert.equal(readOnly.context.guard_progress, undefined);
  assert.equal(await files.read(path), snapshot);
  const other = await authGuard(s, "other-turn", { turn_id: "other" });
  assert.equal(other.context.guard_progress, "first");
  const shell = await authGuard(s, "unknown", { tool_name: "exec_command", tool_input: { cmd: "node custom-writer.js" } });
  assert.equal(shell.blocked, true);
  assert.match(shell.detail, /无法可靠识别/);
  const changed = await authGuard(s, "changed");
  assert.equal(changed.context.guard_progress, "first");
  await prepareAuthWrite(s);
  const recovered = await authGuard(s, "recovered");
  assert.equal(recovered.blocked, false, recovered.detail);
  assert.equal(recovered.context.guard_progress, "recovered");
});

test("过期上下文只对核验过的原目标本次续用；目标或来源变化要求精准重查", async t => {
  const s = await setup(t);
  await prepareAuthWrite(s);
  const binding = await bindWorktree(s.fixture.path), store = new ParticipationStore(s.home);
  const expired = Date.now() - 31 * 60_000;
  await store.change(binding.root, s.session, binding.branch, state => { state.context_at = expired; });
  const read = () => store.read(binding.root, s.session, binding.branch);
  const initial = await read();
  assert.ok(initial?.context_proof, JSON.stringify(initial));
  assert.equal(initial.context_task, initial.task_id);
  for (const extra of [{ session_id: "other" }, { agent_id: "other" }, { turn_id: "other" },
    { tool_input: { patch: patchFor("src/unseen.js") } }]) {
    const probe = await authGuard(s, "reject", extra);
    assert.equal(probe.blocked, true, probe.detail);
    assert.notEqual(probe.context.context_refresh, "reused");
  }
  const recovered = await authGuard(s, "fresh");
  assert.equal(recovered.blocked, false, recovered.detail + JSON.stringify(recovered.context));
  assert.equal(recovered.context.context_refresh, "reused");
  assert.equal((await read())?.context_at, expired);
  const source = join(binding.root, "src/auth.js");
  await writeFile(source, await readFile(source, "utf8") + "\n// 后续发生了变化\n");
  const stale = await authGuard(s, "stale");
  assert.equal(stale.blocked, true);
  assert.equal(stale.context.context_refresh, "invalidated");
  assert.match(stale.detail, /project_context.*src\/auth\.js/);
  assert.deepEqual((await read())?.pending_tools, ["fresh"]);
});

test("过期上下文走紧凑查询，绑定当前任务及原回执，不跨分支、会话重载和模型事务", async t => {
  const s = await setup(t);
  await prepareAuthWrite(s);
  const binding = await bindWorktree(s.fixture.path), store = new ParticipationStore(s.home);
  const lookup = await s.call("project_context", { view: "compact", paths: ["src/auth.js"] });
  assert.notEqual(lookup.outcome, "error");
  // 在隔离目录将参与资格与真实 MCP 交付时间一起推进到 30 分钟后。
  const old = Date.now() - 31 * 60_000;
  const dir = join(s.home, "project-dev-agent", "contexts");
  const files = (await readdir(dir)).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 1);
  const path = join(dir, files[0]!);
  const delivery = { ...JSON.parse(await readFile(path, "utf8")), issued_at: old };
  await writeFile(path, JSON.stringify(delivery));
  const state = await store.change(binding.root, s.session, binding.branch, entry => { entry.context_at = old; });
  assert.equal(state.context_task, state.task_id);
  s.session.turn_id = "next-turn";
  const pending = await authGuard(s, "before-resume");
  assert.equal(pending.blocked, true);
  assert.match(pending.detail, /task_check/);
  assert.equal((await s.call("task_check", { mode: "resume" })).code, "TASK_CONTINUATION_READY");
  const accepted = await authGuard(s, "compact");
  assert.equal(accepted.blocked, false, accepted.detail);
  assert.equal(accepted.context.context_refresh, "reused");
  assert.equal(JSON.parse(await readFile(path, "utf8")).issued_at, old);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=" + devNull, "-C", binding.root, ...args],
    { stdio: "pipe", env: { HOME: s.home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
  git("checkout", "-b", "separate");
  const separate = await authGuard(s, "separate");
  assert.equal(separate.blocked, true);
  assert.notEqual(separate.context.context_refresh, "reused");
  git("checkout", "-");
  await writeFile(path, JSON.stringify({ ...delivery, turn_id: "foreign" }));
  assert.equal((await authGuard(s, "invalid-receipt")).blocked, true);
  await writeFile(path, JSON.stringify(delivery));
  await store.change(binding.root, s.session, binding.branch, entry => { entry.context_task = "other"; });
  assert.equal((await authGuard(s, "other-task")).blocked, true);
  await store.change(binding.root, s.session, binding.branch, entry => { entry.context_task = state.task_id!; });
  await publishModelShadow(binding, { id: "model", module: "auth", revision: 1, related_versions: [{ path: "src/auth.js", sha256: "a".repeat(64) }] });
  const model = await authGuard(s, "transaction");
  assert.equal(model.blocked, true);
  assert.equal(model.context.context_refresh, "invalidated");
  await s.hook({ hook_event_name: "SessionStart", source: "compact" });
  assert.equal((await store.read(binding.root, s.session, binding.branch))?.context_proof, undefined);
  assert.equal((await authGuard(s, "restart")).blocked, true);
});

test("紧凑查询裁剪掉的第 5 个文件不能续用，已交付目标仍可续用且所有依赖继续核验", async t => {
  const s = await setup(t);
  await prepareAuthWrite(s);
  const binding = await bindWorktree(s.fixture.path), store = new ParticipationStore(s.home);
  const task = (await new TaskStore(binding.root).active())!;
  const hidden = "src/view.js";
  assert.equal((await s.call("task_update", { task_id: task.id, expected_revision: task.revision,
    change_items: [...task.change_items, { id: "view", target_path: hidden, action: "modify",
      requirement: "补充视图内认证说明", rationale: "保持认证提示一致", sources: [{ kind: "code", reference: hidden }] }],
  })).code, "TASK_UPDATED");
  const lookup = await s.call("project_context", { view: "compact", paths: ["src"], limit: 5 });
  const shown = (lookup.data as { files: { path: string }[] }).files.map(item => item.path);
  assert.ok(shown.includes("src/auth.js"));
  assert.ok(!shown.includes(hidden));
  const state = await store.change(binding.root, s.session, binding.branch, entry => { entry.context_at = Date.now() - 31 * 60_000; });
  assert.ok(state.context_proof && state.context_proof.sources.length >= 5);
  const omitted = await authGuard(s, "hidden", { tool_input: { patch: patchFor(hidden) } });
  assert.equal(omitted.blocked, true, JSON.stringify(omitted));
  assert.match(omitted.detail, /project_context.*view\.js/);
  assert.equal((await authGuard(s, "visible")).context.context_refresh, "reused");
  await writeFile(join(binding.root, hidden), "// 被裁剪的依赖发生变化\n");
  const changed = await authGuard(s, "changed-dependency");
  assert.equal(changed.blocked, true);
  assert.equal(changed.context.context_refresh, "invalidated");
});
