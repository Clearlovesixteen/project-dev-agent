import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";
import { PluginSettings } from "../src/plugin-settings.js";
import { RuntimeSettings } from "../src/runtime/config.js";
import { createServer } from "../src/server.js";
import { handleHook } from "../src/hooks/handler.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { TaskSchema } from "../src/domain/task.js";
import { bindWorktree } from "../src/git/index.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { businessDeltaScenarios } from "../src/quality/business-deltas.js";

const path = "src/permit.mjs", testPath = "test/permit.test.mjs";
const before = "export const permit = active => false;";
const partial = "export const permit = active => true;";
const fixed = "export const permit = active => active;";
const actor = { session_id: "main-session", agent_id: "main", turn_id: "turn-1" };
const denied = (output: Record<string, unknown>) => (output.hookSpecificOutput as { permissionDecision?: string })?.permissionDecision === "deny";

/** 从真实项目准备、业务计划、验证运行到原生回执全程走正式入口。补丁由测试宿主实际写入。 */
async function setup(t: test.TestContext, environment = false, unresolved = false) {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const root = fixture.path, home = join(fixture.root, "agent-home");
  await mkdir(home);
  await mkdir(join(root, ".project-dev"), { recursive: true });
  await writeFile(join(root, ".project-dev/project.yaml"), "schema_version: 1\nassistance:\n  guided_repair: true\n");
  await new RuntimeSettings(home).configure({ apply: true, expected_revision: null, diagnostics: { upload: false } });
  const plugin = new PluginSettings(home), server = createServer(project => plugin.bind(project), undefined, plugin);
  const client = new Client({ name: "guided-repair-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair(); await server.connect(right); await client.connect(left);
  t.after(() => client.close()); t.after(() => server.close());
  let sequence = 0;
  const hook = (input: object) => handleHook({ cwd: root, ...actor, ...input }, "/installed/project-dev-agent", home);
  const call = async (name: string, values: object, identity: object = {}) => {
    const original = { project: root, ...values };
    const prepared = await hook({ ...identity, hook_event_name: "PreToolUse", tool_name: "mcp__project_dev__" + name, tool_input: original, tool_use_id: "mcp-" + sequence++ });
    const native = prepared.hookSpecificOutput as { updatedInput?: Record<string, unknown> } | undefined;
    assert.ok(!denied(prepared), JSON.stringify(prepared));
    const result = await client.callTool({ name, arguments: native?.updatedInput ?? original });
    assert.ok(result.structuredContent, JSON.stringify(result.content).slice(0, 500));
    return ToolResultSchema.parse(result.structuredContent);
  };
  const ok = async (name: string, values: object) => {
    const result = await call(name, values);
    assert.equal(result.outcome, "ok", JSON.stringify(result).slice(0, 1200));
    return result.data;
  };
  await ok("project_prepare", { apply: true });
  await ok("project_scan", {});
  await ok("project_context", { paths: ["src/auth.js"] });
  const requirement = "只允许激活的账户登录，未激活账户必须拒绝登录。";
  const acceptance_ids = ["active", "inactive"];
  const { validation_plan, ...open } = await withImplementationBasis(root, {
    requirement, business_model_policy: 1, scope_paths: ["src", "test"],
    requirement_sources: [{ id: "input", kind: "request", quote: requirement }],
    acceptance_criteria: acceptance_ids.map(id => ({ id, description: "核对账户状态 " + id, requirement_check: { kind: "business", source_ids: ["input"] } })),
  });
  let task = TaskSchema.parse(await ok("task_open", open));
  const update = async (values: object) => {
    task = TaskSchema.parse(await ok("task_update", { task_id: task.id, expected_revision: task.revision, ...values }));
  };
  const rule = { model_id: "auth", rule_id: "permit" }, source_ids = ["user-request"];
  const names = ["激活账户可以登录", "未激活账户不能登录"];
  await update({
    business_deltas: [{ id: "new", ...rule, base_revision: 0, operation: "add", reason: requirement, acceptance_ids,
      new_model: { module: "account", title: "登录权限", scope: ["src"], summary: requirement, entities: [], flows: [], questions: [] },
      sources: [{ id: source_ids[0], kind: "task", task_id: task.id, requirement_source_id: "input", quote: requirement }],
      proposed_rule: { id: rule.rule_id, description: requirement, responsibility: "frontend", basis: "intended",
        conditions: ["账户已激活"], exceptions: ["未激活禁止登录"], source_ids,
        bindings: [{ id: "gate", path, symbol: "permit", role: "enforces", source_ids, planned: true }],
        semantics: { subject: "account", action: "login", expected: "允许登录", source_ids, preserves: [],
          when: { field: "active", op: "eq", value: true },
          cases: acceptance_ids.map((id, index) => ({ id, description: names[index], facts: { active: !index }, expected: index ? "denied" : "allowed", source_ids })) } } }],
    business_assessment: { state: "changed", reason: requirement, model_ids: ["auth"], delta_ids: ["new"] },
  });
  const scenarios = businessDeltaScenarios(task.business_deltas![0]!);
  await update({
    acceptance_criteria: task.acceptance_criteria.map((item, i) => ({ ...item, business_delta_check: scenarios[i]!.business_delta_check })),
    change_items: [path, testPath].map((target_path, index) => ({ id: "edit-" + index, action: "modify", target_path, requirement,
      rationale: requirement, sources: [{ kind: "code", reference: target_path }] })),
    business_plan: {
      input_items: [{ id: "request", source_id: "input", kind: "behavior", quote: requirement, acceptance_ids },
        ...(unresolved ? [{ id: "unknown", source_id: "input", kind: "unresolved", quote: requirement, acceptance_ids }] : [])],
      rules: [{ ...rule, delta_id: "new" }],
      decisions: [{ id: "implement", ...rule, binding_id: "gate", action: "modify", reason: requirement, acceptance_ids }],
      related_checks: [], supporting_changes: [{ path: testPath, reason: "新增命名场景", acceptance_ids }],
      scenarios: acceptance_ids.map((id, index) => ({ id, ...rule, case_id: id, acceptance_id: id, check_id: "accounts", test_file: testPath, test_name: names[index] })),
    },
  });
  await writeFile(join(root, path), before + "\n");
  await mkdir(join(root, "test"), { recursive: true });
  await writeFile(join(root, testPath), [
    "import test from 'node:test'; import assert from 'node:assert/strict'; import {permit} from '../src/permit.mjs';",
    environment ? "test('激活账户可以登录', () => { throw new Error('service unavailable') });"
      : "test('激活账户可以登录', () => assert.equal(permit(true),true));",
    "test('未激活账户不能登录', () => assert.equal(permit(false),false));", "",
  ].join("\n"));
  const check = { id: "accounts", description: "运行账户命名场景", command: "node", args: ["--test", testPath], behavior_report: "node-test", acceptance_ids };
  await update({ validation_plan: { checks: [check] } });
  const binding = await bindWorktree(root);
  const run = async () => (await runValidation(binding, task.id, check.id)).data;
  const request = (run_id: string, old_line = before, new_line = partial, scenario_id = "active") =>
    ({ action: "prepare", path, old_line, new_line, run_id, scenario_id, cause: "账户状态判断分支遗漏", expected_result: "激活状态和登录资格一致" });
  const repair = async (guided_repair: object, identity: object = {}) => {
    const reply = await call("task_update", { task_id: task.id, expected_revision: task.revision, response_view: "compact", guided_repair }, identity);
    assert.equal(reply.outcome, "ok", JSON.stringify(reply).slice(0, 500));
    return (reply.data as any).guided_repair;
  };
  const status = async () => (await ok("task_check", { task_id: task.id, mode: "resume", guided_repair: { action: "status" } }) as any).guided_repair;
  const patch = (tool_use_id: string, old = before, next = partial) => ({ tool_use_id, tool_name: "apply_patch",
    tool_input: { patch: ["*** Begin Patch", "*** Update File: " + path, "@@", "-" + old, "+" + next, "*** End Patch"].join("\n") } });
  const pre = (input: object) => hook({ ...input, hook_event_name: "PreToolUse" });
  const post = (input: object, tool_response: object = { success: true }) => hook({ ...input, hook_event_name: "PostToolUse", tool_response });
  const write = (line: string) => writeFile(join(root, path), line + "\n");
  const ledger = join(root, ".project-dev/local/repairs", task.id + ".json");
  return { root, task, run, request, repair, status, patch, pre, post, write, ledger, update, check, call };
}

test("主会话使用两轮实际修复，争用、事件回放、运行中断、同因和计划修订均不重置额度", async t => {
  const s = await setup(t);
  const first = await s.run();
  assert.equal((await s.repair(s.request(first.id))).state, "advice");
  const repeated = await s.run(), request = s.request(repeated.id);
  assert.equal((await s.repair(request, { agent_id: undefined })).state, "advice");
  const ready = await s.repair(request);
  assert.equal(ready.state, "prepared", JSON.stringify(ready));
  assert.equal((await s.status()).used, 0);
  assert.equal((await s.repair({ action: "cancel" })).state, "cancelled");
  assert.equal((await s.repair(request)).state, "prepared");
  const firstPatch = s.patch("first"), competing = s.patch("competing");
  assert.ok(denied(await s.pre({ ...firstPatch, session_id: "other-session" })));
  assert.ok(denied(await s.pre(s.patch("wrong", before, fixed))));
  const attempts = await Promise.all([s.pre(firstPatch), s.pre(competing)]);
  assert.equal(attempts.filter(denied).length, 1, JSON.stringify(attempts));
  const won = denied(attempts[0]!) ? competing : firstPatch;
  assert.equal((await s.status()).state, "paused");
  assert.ok((await s.post(won)).systemMessage);
  await s.write(partial);
  assert.ok((await s.post(won, {})).systemMessage);
  assert.equal((await s.repair(request)).state, "paused");
  assert.deepEqual(await s.post(won), {});
  assert.deepEqual(await s.post(won), {});
  assert.equal((await s.status()).used, 1);
  await s.write(before);
  await s.run();
  const again = await s.repair(s.request((await s.run()).id));
  assert.equal(again.state, "advice");
  assert.match(again.message, /新场景/);
  await s.write(partial);
  await s.update({ validation_plan: { checks: [{ ...s.check, timeout_ms: 30_000 }] } });
  assert.equal((await s.status()).used, 1);
  await s.run();
  const second = s.request((await s.run()).id, partial, fixed, "inactive");
  const approved = await s.repair(second);
  assert.equal(approved.state, "prepared", JSON.stringify(approved));
  const last = s.patch("last", partial, fixed);
  assert.deepEqual(await s.pre(last), {});
  await s.write(fixed);
  assert.deepEqual(await s.post(last), {});
  assert.equal((await s.repair(second)).state, "exhausted");
  assert.equal((await s.status()).used, 2);
  assert.equal((await s.run()).state, "passed");
  const ledger = JSON.parse(await readFile(s.ledger, "utf8"));
  assert.deepEqual(ledger.completed.map((item: any) => item.round), [1, 2]);
  assert.equal(ledger.completed[0].run_id, repeated.id);
  assert.notEqual(ledger.completed[0].snapshot, ledger.completed[0].after_snapshot);
});

test("环境异常即使连续出现也不能申请修复，损坏记录保留原件", async t => {
  const s = await setup(t, true);
  await s.run();
  const request = s.request((await s.run()).id);
  assert.equal((await s.repair(request)).state, "advice");
  await mkdir(join(s.root, ".project-dev/local/repairs"));
  await writeFile(s.ledger, "{");
  assert.equal((await s.status()).state, "advice");
  assert.equal((await s.repair(request)).state, "advice");
  assert.equal(await readFile(s.ledger, "utf8"), "{");
});

test("申请后源码变化拒绝自动写入，关闭开关后原写入流程不读取修复额度", async t => {
  const s = await setup(t);
  await s.run();
  const request = s.request((await s.run()).id);
  assert.equal((await s.repair(request)).state, "prepared");
  await s.write(fixed);
  assert.ok(denied(await s.pre(s.patch("stale"))));
  assert.equal((await s.status()).used, 0);
  await writeFile(join(s.root, ".project-dev/project.yaml"), "schema_version: 1\n");
  assert.equal((await s.repair(request)).state, "advice");
  assert.deepEqual(await s.pre(s.patch("ordinary")), {});
  assert.deepEqual(await s.post(s.patch("ordinary")), {});
  await assert.rejects(readFile(s.ledger), { code: "ENOENT" });
});

test("明确失败且快照未变时不计次，保留原写入待确认状态，普通补丁仍可继续", async t => {
  const s = await setup(t);
  await s.run();
  const request = s.request((await s.run()).id);
  assert.equal((await s.repair(request)).state, "prepared");
  const input = s.patch("failed");
  assert.deepEqual(await s.pre(input), {});
  assert.ok((await s.post(input, { success: false })).systemMessage);
  const status = await s.status();
  assert.equal(status.used, 0);
  assert.equal(status.pending, false);
  assert.equal((await s.repair(request)).state, "advice");
  assert.deepEqual(await s.pre(s.patch("ordinary", before, fixed)), {});
});

test("未续接的轮次不能借错误任务、撤销或申请回执取得写入资格", async t => {
  const s = await setup(t);
  const turn = { turn_id: "turn-without-resume" };
  const wrong = await s.call("task_update", { task_id: "wrong", expected_revision: s.task.revision,
    guided_repair: { action: "cancel" } }, turn);
  assert.equal(wrong.outcome, "error");
  assert.ok(denied(await s.pre({ ...turn, ...s.patch("before-resume") })));
  assert.equal((await s.repair({ action: "cancel" }, turn)).state, "advice");
  assert.ok(denied(await s.pre({ ...turn, ...s.patch("after-advice") })));
  await s.call("task_check", { task_id: s.task.id, mode: "resume" }, turn);
  assert.deepEqual(await s.pre({ ...turn, ...s.patch("resumed") }), {});
});

test("已准备后损坏账本仍可撤销，正常补丁继续，原始记录保留", async t => {
  const s = await setup(t);
  await s.run();
  assert.equal((await s.repair(s.request((await s.run()).id))).state, "prepared");
  await mkdir(join(s.root, ".project-dev/local/repairs"), { recursive: true });
  await writeFile(s.ledger, "{");
  assert.ok(denied(await s.pre(s.patch("damaged"))));
  assert.equal((await s.repair({ action: "cancel" })).state, "cancelled");
  assert.deepEqual(await s.pre(s.patch("manual")), {});
  assert.equal(await readFile(s.ledger, "utf8"), "{");
});

test("未澄清的需求即使关联真实断言失败也只能给建议", async t => {
  const s = await setup(t, false, true);
  await s.run();
  const result = await s.repair(s.request((await s.run()).id));
  assert.equal(result.state, "advice");
  assert.match(result.message, /业务计划/);
  await assert.rejects(readFile(s.ledger), { code: "ENOENT" });
});

test("预留前出现新运行必须重新核对，旧意图不扣次数", async t => {
  const s = await setup(t);
  await s.run();
  assert.equal((await s.repair(s.request((await s.run()).id))).state, "prepared");
  await s.run();
  assert.ok(denied(await s.pre(s.patch("late-run"))));
  assert.equal((await s.status()).used, 0);
});

test("挂起再恢复不会让前一次修订的失败重新成为修复依据", async t => {
  const s = await setup(t);
  const first = await s.run();
  assert.equal(first.repair_revision, s.task.revision);
  await s.update({ phase: "suspended", suspend_reason: "等待开发者核对需求" });
  await s.update({ phase: "active" });
  // 代码、业务计划、命令和运行输出都没变，只有任务修订变化。
  const latest = await s.run();
  assert.notEqual(latest.repair_revision, first.repair_revision);
  const result = await s.call("task_update", { task_id: s.task.id, expected_revision: latest.repair_revision,
    guided_repair: s.request(latest.id) });
  assert.equal((result.data as any).guided_repair.state, "advice");
  assert.equal((await s.status()).used, 0);
});
