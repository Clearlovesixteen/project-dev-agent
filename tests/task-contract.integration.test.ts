import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { TaskSchema } from "../src/domain/task.js";
import { digest } from "../src/knowledge/document.js";
import { runtimeReceipt } from "../src/runtime/version-receipt.js";
import { VERSION } from "../src/version.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

// 重放旧引用、修正、原样重试及源码变化，覆盖 SDK 的发现、校验、持久化与回执。
test("任务 MCP 汇总旧格式错误，精简引用绑定真实原文，纠正后可继续", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const home = join(fixture.root, "codex"); await mkdir(home);
  const client = new Client({ name: "contract-regression", version: "1" }); t.after(() => client.close());
  const script = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, "serve", "--project", fixture.path],
    env: { HOME: home, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: home, PATH: process.env.PATH ?? "" }, stderr: "pipe" }));
  const tools = (await client.listTools()).tools;
  for (const name of ["task_open", "task_update"]) {
    const schema = tools.find(tool => tool.name === name)!.inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties!.implementation_basis);
    assert.ok(schema.required?.includes(name === "task_open" ? "requirement" : "expected_revision"));
  }
  const call = async (name: string, args: Record<string, unknown>) => ToolResultSchema.parse(
    (await client.callTool({ name, arguments: args })).structuredContent);
  const open = { requirement: "按仓库惯例复用已有服务", acceptance_criteria: [{ id: "access", description: "沿用锁定的行为" }] };
  const legacy = { references: [{ path: "/outside", reason: "private legacy string" }], decisions: [{ id: "d", decision: "旧格式" }] };
  const failed = await call("task_open", { ...open, implementation_basis: legacy });
  assert.equal(failed.code, "TASK_INPUT_INVALID");
  assert.equal((failed.data as any).guidance_v1, undefined);
  assert.equal(failed.diagnostics.length, 1);
  assert.match(failed.diagnostics[0]!.message, /quote/);
  assert.doesNotMatch(JSON.stringify(failed), /private legacy string/);
  assert.equal((await call("task_open", { implementation_basis: legacy, ...open })).code, "TASK_INPUT_RETRY_STOPPED");
  // 已交付的静态说明可以压缩。每次都列出真实缺项；其他会话、项目、工具或遗失标识要回全文。
  const broken = { ...open, implementation_basis: legacy, response_view: "compact", project: fixture.path,
    interaction: { session_id: "owner", turn_id: "turn" } };
  const initial = await call("task_open", broken);
  const guide = (initial.data as any).guidance_v1;
  assert.equal(guide.contract_state, "full"); assert.match(guide.contract_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(guide.reference_issues[0], { index: 0, fields: ["id", "path", "quote", "reason"], reason: "invalid_fields" });
  const usingContract = { ...broken, guidance_contract_id: guide.contract_id };
  const repeated = await call("task_open", usingContract);
  assert.equal(repeated.code, "TASK_INPUT_RETRY_STOPPED");
  assert.equal((repeated.data as any).guidance_v1.contract_state, "reference");
  assert.deepEqual((repeated.data as any).guidance_v1.reference_issues, guide.reference_issues);
  assert.ok(repeated.diagnostics[0]!.message.length < initial.diagnostics[0]!.message.length);
  for (const args of [{ ...usingContract, interaction: { session_id: "other" } },
    { ...usingContract, project: join(fixture.root, "other") }, { ...broken, guidance_contract_id: "0".repeat(64) }, broken]) {
    assert.equal(((await call("task_open", args)).data as any).guidance_v1.contract_state, "full");
  }
  assert.equal(((await call("task_update", usingContract)).data as any).guidance_v1.contract_state, "full");
  assert.equal((await call("task_check", {})).code, "NO_ACTIVE_TASK");

  const path = "AGENTS.md", text = await readFile(join(fixture.path, path), "utf8");
  const lines = text.split(/\r?\n/), index = lines.findIndex(line => line.trim() && lines.filter(item => item.includes(line.trim())).length === 1);
  assert.ok(index >= 0);
  const ref = { id: "convention", path, quote: lines[index]!.trim() };
  const decisions = [{ id: "d", constraint: "项目约束", implementation: "复用既有结构", acceptance_id: "access", reference_ids: [ref.id] }];
  // 重放先前超过两分钟的真实计划。有效的较长超时按原值保存，摘要不能冒充需求原文。
  const check = { id: "verify", description: "检查本次实现", command: "node", args: ["--check", path], acceptance_ids: ["access"] };
  const plan = { checks: [{ ...check, timeout_ms: 180_000 }] };
  const input = { ...open, validation_plan: plan, implementation_basis: { references: [ref], decisions } };
  const invalidQuote = await call("task_open", { ...input, requirement_sources: [{ id: "s1", kind: "request", quote: "改写的摘要" }] });
  assert.equal(invalidQuote.code, "REQUIREMENT_SOURCE_INVALID");
  assert.match(invalidQuote.diagnostics[0]!.message, /s1.*省略 quote/);
  const opened = TaskSchema.parse((await call("task_open", input)).data);
  assert.equal(opened.validation_plans?.[0]?.plan.checks[0]?.timeout_ms, 180_000);
  assert.deepEqual(opened.implementation_bases![0]!.basis.references[0], { ...ref, line: index + 1, sha256: digest(text) });
  const update = { task_id: opened.id, expected_revision: opened.revision };
  // 在实际 SDK 边界断言限额提示；未知键、来源正文不能出现在错误回执。
  const overPaths = await call("project_context", { paths: Array.from({ length: 31 }, (_, i) => "src/" + i + ".ts") });
  assert.equal(overPaths.code, "PROJECT_INPUT_INVALID");
  assert.match(overPaths.diagnostics[0]!.message, /paths.*30.*31.*分批/);
  const sources = Array.from({ length: 11 }, (_, i) => ({ id: "s" + i, kind: "code", path, line: 1,
    quote: "sensitive-source", sha256: "b".repeat(64) }));
  const overSources = await call("project_model_apply", { ...update, delta_id: "draft", sources });
  assert.match(overSources.diagnostics[0]!.message, /sources.*10.*11.*source_ids/);
  assert.doesNotMatch(JSON.stringify(overSources), /sensitive-source/);
  const wrongDelta = await call("task_update", { ...update, response_view: "compact", business_deltas: [{
    id: "delta", model_id: "model", rule_id: "rule", base_revision: 1, operation: "remove", reason: "删除过期规则",
    expected_rule_fingerprint: "c".repeat(64), acceptance_ids: ["access"], sources: [sources[0]], privateUnknownKey: "privateValue" }] });
  const detail = (wrongDelta.data as any).guidance_v1.field_issues.find((issue: any) => issue.reason === "unrecognized_keys");
  assert.equal(detail.field, "business_deltas[0]");
  assert.ok(detail.allowed_fields.includes("base_revision"));
  assert.doesNotMatch(JSON.stringify(wrongDelta), /privateUnknownKey|privateValue|sensitive-source/);
  const planError = await call("task_update", { ...update, business_plan: { rules: [{ model_id: "a", rule_id: "b", privateUnknownKey: true }] } });
  assert.ok((planError.data as any).field_issues.some((item: any) => item.field === "business_plan.rules[0]" && item.allowed_fields.includes("delta_id")));
  assert.doesNotMatch(JSON.stringify(planError), /privateUnknownKey/);
  const excessive = await call("task_update", { ...update, validation_plan: { checks: [{ ...check, timeout_ms: 600_001 }] } });
  assert.equal(excessive.code, "TASK_INPUT_INVALID");
  assert.match(excessive.diagnostics[0]!.message, /timeout_ms.*600000/);
  // 下一次写入沿用同一修订，证明校验失败不会消耗修订或保存无效证据。
  const wrongEvidence = await call("task_update", { ...update, validations: [{ id: "verify", description: "已跑检查", outcome: "passed", evidence: ["成功"] }] });
  assert.equal(wrongEvidence.code, "TASK_INPUT_INVALID");
  assert.match(wrongEvidence.diagnostics[0]!.message, /evidence.*kind.*reference.*summary/);
  assert.equal((await call("task_update", { ...update, implementation_basis: legacy })).code, "TASK_INPUT_INVALID");
  assert.equal((await call("task_update", { ...update, implementation_basis: legacy })).code, "TASK_INPUT_RETRY_STOPPED");
  assert.equal((await call("task_update", { ...update, surprise: true })).code, "TASK_INPUT_INVALID");
  const fixed = { references: [{ ...ref, line: index + 1 }], decisions };
  const conflict = await call("task_update", { ...update, expected_revision: opened.revision + 1, response_view: "compact" });
  assert.equal(conflict.code, "REVISION_CONFLICT");
  assert.equal((conflict.data as any).guidance_v1.task_revision, opened.revision);
  assert.equal((await call("task_update", { ...update, implementation_basis: { ...fixed, references: [{ ...ref, sha256: "0".repeat(64) }] } })).code,
    "IMPLEMENTATION_REFERENCE_INVALID");
  await writeFile(join(fixture.path, path), text + "\n" + ref.quote + "\n");
  const request = { ...update, implementation_basis: { references: [ref], decisions }, response_view: "compact" };
  const first = await call("task_update", request);
  assert.equal(first.code, "IMPLEMENTATION_REFERENCE_INVALID");
  assert.deepEqual((first.data as any).guidance_v1.reference_issues, [
    { index: 0, id: "convention", fields: ["line"], reason: "ambiguous_quote" },
  ]);
  const secondRef = { ...ref, id: "missing", quote: "does not occur in the fixture" };
  const validRef = { ...ref, id: "unchanged", line: index + 1 };
  const batch = await call("task_update", { ...request, implementation_basis: {
    references: [ref, secondRef, validRef], decisions: [{ ...decisions[0], reference_ids: [ref.id, secondRef.id, validRef.id] }],
  } });
  assert.deepEqual((batch.data as any).guidance_v1.reference_issues.map((item: { reason: string }) => item.reason), ["ambiguous_quote", "quote_not_found"]);
  assert.deepEqual((batch.data as any).guidance_v1.verified_reference_ids, [validRef.id]);
  const retry = await call("task_update", request);
  assert.equal(retry.code, "IMPLEMENTATION_REFERENCE_INVALID");
  assert.equal((retry.data as { retry_same_input: boolean }).retry_same_input, false);
  assert.match((retry.data as { required_action: string }).required_action, /核实引用原文/);
  // 参数完全相同，仅修复当前源码。失败结果不能被缓存到下一次任务检查。
  await writeFile(join(fixture.path, path), text);
  const compact = await client.callTool({ name: "task_update", arguments: request });
  assert.equal(ToolResultSchema.parse(compact.structuredContent).outcome, "ok");
  assert.deepEqual(JSON.parse((compact.content as { text: string }[])[0]!.text), compact.structuredContent);
  assert.ok(!JSON.stringify(compact.structuredContent).includes(ref.quote));
});

// 启动以后包可能被替换或清理；目录内的清单不能冒充正在运行的进程身份。
test("关闭候选指引后紧凑错误沿用旧合同，真实校验仍然拒绝无效输入", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const home = join(fixture.root, "codex"); await mkdir(home);
  const client = new Client({ name: "guidance-rollback", version: "1" }); t.after(() => client.close());
  const script = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, "serve", "--project", fixture.path],
    env: { HOME: home, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: home, PATH: process.env.PATH ?? "", PROJECT_DEV_GUIDANCE: "off" }, stderr: "pipe" }));
  const invoke = async (name: string, args: Record<string, unknown>) => ToolResultSchema.parse((await client.callTool({ name, arguments: args })).structuredContent);
  const invalid = await invoke("task_open", { response_view: "compact", requirement: "缺少验收", other: "旧参数" });
  assert.equal(invalid.code, "TASK_INPUT_INVALID"); assert.equal((invalid.data as any).guidance_v1, undefined);
  assert.equal((await invoke("task_check", {})).code, "NO_ACTIVE_TASK");
});

// 版本回执取自实际进程身份，不能由当前目录中的新清单覆盖。
test("版本回执识别原位替换、独立安装预期和旧目录移除", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const root = join(await realpath(fixture.root), "installed"); await mkdir(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "project-dev-agent", version: VERSION }));
  assert.equal((await runtimeReceipt(root)).state, "matched");
  assert.equal((await runtimeReceipt(root, VERSION + "-other")).state, "reload_required");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "project-dev-agent", version: VERSION + "-other" }));
  const receipt = await runtimeReceipt(root);
  assert.equal(receipt.state, "reload_required"); assert.equal(receipt.loaded_version, VERSION);
  assert.equal((await runtimeReceipt(join(root, "removed"))).state, "reload_required");
  assert.equal((await runtimeReceipt(undefined)).state, "unverified");
});
