import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { createGitFixture, fixtureProcessEnvironment } from "./helpers/create-git-fixture.js";
import type { ToolResult } from "../src/domain/result.js";

type WireGuide = { field_issues: { field: string; maximum?: number; actual?: number; allowed?: string[]; hint?: string }[];
  plan_issues: { code: string; id: string }[] };
function guideOf(result: ToolResult) { return (result.data as { guidance_v1: WireGuide }).guidance_v1; }

// 用隔离工作树重放桌面版的资源发现与任务请求，只保留故障所需的参数结构。
async function connect(t: import("node:test").TestContext) {
  const f = await createGitFixture(); t.after(f.cleanup);
  const client = new Client({ name: "desktop-replay", version: "1" }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, env: fixtureProcessEnvironment(f.root),
    args: [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "serve", "--project", f.path], stderr: "pipe" }));
  return client;
}

test("桌面资源与模板发现返回真实空清单，任务工具仍可用", async t => {
  const client = await connect(t);
  assert.deepEqual(await client.listResources(), { resources: [] });
  assert.deepEqual(await client.listResourceTemplates(), { resourceTemplates: [] });
  assert.ok((await client.listTools()).tools.some(tool => tool.name === "task_update"));
  await assert.rejects(client.readResource({ uri: "file:///private/example" }), (e: { code?: number }) => e.code === -32002);
});

test("复杂任务第一次失败就列出数量、命名测试命令和缺少场景的条目，并保留原修订", async t => {
  const client = await connect(t);
  const call = async (name: string, args: object) => ToolResultSchema.parse((await client.callTool({
    name, arguments: { response_view: "compact", ...args },
  })).structuredContent);
  const opened = await call("task_open", { requirement: "example", acceptance_criteria: [{ id: "a", description: "example" }] });
  const { id } = opened.data as { id: string };
  const base = { task_id: id, expected_revision: 0 };
  const correction = { id: "c", description: "revision", rationale: "fixture", sources: [{ kind: "document", reference: "private-note" }, { kind: "file", reference: "private-note" }] };
  const business_plan = {
    input_items: [{ id: "auth", kind: "behavior", source_id: "task-request", quote: "example", acceptance_ids: ["a"] }],
    rules: [{ model_id: "m", rule_id: "r" }],
    decisions: [{ id: "d", model_id: "m", rule_id: "r", binding_id: "b", reason: "example", action: "modify", acceptance_ids: ["a"] }],
    scenarios: [{ id: "s", model_id: "m", rule_id: "r", case_id: "allow", acceptance_id: "other", check_id: "ts", test_file: "tests/a.mjs", test_name: "allows" }],
    supporting_changes: Array.from({ length: 22 }, (_, i) => ({ path: "src/file" + i + ".mjs", reason: "private-note", acceptance_ids: ["a"] })),
  };
  const validation_plan = { checks: [{ id: "ts", description: "auth", command: "pnpm", args: ["exec", "tsx", "--test", "tests/a.ts"], acceptance_ids: ["a"], behavior_report: "node-test" }] };
  const args = { ...base, corrections: [correction], business_plan, validation_plan };
  const bad = await call("task_update", args);
  assert.equal(bad.code, "TASK_INPUT_INVALID");
  const guide = guideOf(bad);
  assert.ok(guide.field_issues.some(x => x.field === "business_plan.supporting_changes" && x.maximum === 20 && x.actual === 22));
  assert.ok(guide.field_issues.some(x => x.field === "corrections[0].sources[1].kind" && x.allowed?.join(",") === "code,document,experience"));
  assert.deepEqual(guide.plan_issues.map(x => [x.code, x.id]), [["BUSINESS_TEST_ADAPTER_COMMAND", "ts"], ["BUSINESS_INPUT_SCENARIO", "auth"]]);
  assert.doesNotMatch(JSON.stringify(bad), /private-note/);
  const repeated = await call("task_update", args);
  assert.equal(repeated.code, "TASK_INPUT_RETRY_STOPPED");
  const scoped = await call("task_update", { ...base, corrections: [{ ...correction, sources: [{ kind: "code", reference: "test/example.ts" }] }] });
  assert.equal(scoped.code, "TASK_UPDATED");
  const receipt = scoped.data as { revision: number; business_plan_status: string };
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.business_plan_status, "not_recorded");
  const sourceError = await call("task_open", { requirement: "example", acceptance_criteria: [{ id: "a", description: "example" }],
    requirement_sources: [{ id: "spec", kind: "document", path: "/private/external-spec.md" }] });
  assert.ok(guideOf(sourceError).field_issues.some(x => x.field === "requirement_sources[0].path" && /仓库相对/.test(x.hint ?? "")));
  assert.doesNotMatch(JSON.stringify(sourceError), /external-spec/);
});
