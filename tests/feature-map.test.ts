import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { provideContext } from "../src/context/provider.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { bindWorktree } from "../src/git/index.js";
import { digest } from "../src/knowledge/document.js";
import { findToolRoot } from "../src/package-root.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { UnderstandingService } from "../src/understanding/service.js";
import { readMap } from "../src/understanding/store.js";
import { createGitFixture, fixtureProcessEnvironment } from "./helpers/create-git-fixture.js";

const page = "src/pages/orders/Edit.ts", spec = "tests/edit.test.ts";
const source = `let pending = false;
export async function saveOrder(editable: boolean, send: () => Promise<void>) {
  if (!editable || pending) return;
  pending = true;
  try { await send(); } finally { pending = false; }
}`;
const check = `import { saveOrder } from '../src/pages/orders/Edit';
import assert from 'node:assert/strict';
import test from 'node:test';
async function verifySaveOnce() {
  let calls = 0;
  const send = async () => { calls++; };
  await Promise.all([saveOrder(true, send), saveOrder(true, send)]);
  assert.equal(calls, 1);
}
test('编辑弹窗保存防重', verifySaveOnce);`;
const query = { view: "compact", paths: [page], query: "编辑弹窗保存" };
const flow = { name: "编辑弹窗保存", steps: ["进入可编辑订单", "打开编辑弹窗", "连续点击保存两次"] };
const rule = { id: "save-once", description: "编辑弹窗保存防重", responsibility: "frontend", basis: "observed",
  source_ids: ["code", "spec"], conditions: ["记录允许编辑"], exceptions: ["前一次请求已结束时允许再次保存"],
  assertion: { subject: "编辑弹窗", property: "重复点击的请求数", value: "1" },
  semantics: { subject: "order", action: "save", when: { field: "editable", op: "eq", value: true }, expected: "在途时只发送一次请求",
    cases: [], preserves: [], source_ids: ["code"] },
  bindings: [{ id: "save", role: "entry", path: page, symbol: "saveOrder", source_ids: ["code"] },
    { id: "verify", role: "test", path: spec, symbol: "verifySaveOnce", source_ids: ["spec"] }] };

// 真实扫描和模型保存会核实文件哈希、准确行号和符号范围，导航不得自行补建任何索引。
async function setup(t: TestContext) {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root), service = new UnderstandingService(binding);
  for (const [path, text] of [[page, source], [spec, check]] as const) {
    await mkdir(join(binding.root, path, ".."), { recursive: true });
    await writeFile(join(binding.root, path), text);
  }
  assert.equal((await service.scan({})).outcome, "ok");
  const model = { id: "edit-order", schema_version: 3, scan_id: (await readMap(files))!.scan_id, expected_revision: 0,
    revision_reason: "核对编辑弹窗的入口和已有测试", module: "orders", title: "编辑弹窗保存", scope: ["src/pages/orders"],
    summary: "连续保存时检查请求次数", entities: [], flows: [flow], questions: [], rules: [rule], relations: [],
    related_paths: [page, spec], sources: [
      { id: "code", kind: "code", path: page, sha256: digest(source), line: 3, quote: "if (!editable || pending) return;" },
      { id: "spec", kind: "code", path: spec, sha256: digest(check), line: 8, quote: "assert.equal(calls, 1);" },
    ] };
  const record = async (extra: object = {}) => {
    const saved = await service.record({ ...model, ...extra });
    assert.equal(saved.outcome, "ok", JSON.stringify(saved));
    return saved.data as { snapshot_id: string };
  };
  const lookup = async (input: object = query) => (await service.context({ ...input, feature_map: true })).data as any;
  return { fixture, files, service, model, record, lookup };
}

test("默认输出不变，显式地图复用同一轮来源，无额外项目文件读取", async t => {
  const { files, model, record, lookup } = await setup(t);
  await record();
  const read = files.read.bind(files), reads: string[] = [];
  files.read = (path, maximum) => { reads.push(path); return read(path, maximum); };
  const original = await provideContext(files, query), baseline = reads.splice(0).sort();
  assert.ok(!("feature_map_v1" in original));
  assert.deepEqual(await provideContext(files, { ...query, feature_map: false }), original);
  assert.deepEqual(reads.splice(0).sort(), baseline);
  const enabled = await provideContext(files, { ...query, feature_map: true });
  assert.deepEqual(reads.splice(0).sort(), baseline);
  assert.ok(Buffer.byteLength(JSON.stringify(enabled)) <= 12_000);
  const map = (enabled as any).feature_map_v1;
  assert.equal(map.status, "candidate"); assert.equal(map.effective, false); assert.deepEqual(map.gaps, []);
  assert.deepEqual(map.entries, [{ path: page, line: 3, source_id: "code", via: "binding", binding_id: "save", symbol: "saveOrder" }]);
  assert.deepEqual(map.tests, [{ path: spec, line: 8, source_id: "spec", via: "binding", binding_id: "verify", symbol: "verifySaveOnce" }]);
  assert.deepEqual(map.model_flow, flow); assert.equal(map.action, "save"); assert.equal(map.expected, rule.semantics.expected);
  assert.deepEqual(map.conditions, rule.conditions); assert.deepEqual(map.exceptions, rule.exceptions);
  assert.deepEqual(map.details_request, { model_id: model.id, model_revision: 1, rule_ids: [rule.id] });
  assert.deepEqual((await lookup(map.details_request)).feature_map_v1, map);
  assert.deepEqual((await lookup({ view: "full", query: "编辑弹窗保存" })).feature_map_v1, map);
});

test("真实 MCP 公开 feature_map 参数，按需返回导航且不替代实现查询", async t => {
  const { fixture, record } = await setup(t); await record();
  const client = new Client({ name: "feature-map", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    env: { ...fixtureProcessEnvironment(fixture.root), PROJECT_DEV_PLUGIN_ROOT: await findToolRoot() },
    args: [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "serve", "--workspace", fixture.root], stderr: "pipe" }));
  try {
    const tool = (await client.listTools()).tools.find(item => item.name === "project_context");
    assert.ok(tool?.inputSchema.properties?.feature_map);
    const result = await client.callTool({ name: "project_context", arguments: { project: fixture.path, ...query, feature_map: true } });
    const data = ToolResultSchema.parse(result.structuredContent).data as any;
    assert.equal(data.context_query_kind, "implementation"); assert.ok(data.implementation_context);
    assert.equal(data.feature_map_v1.entries[0].symbol, "saveOrder");
  } finally { await client.close(); }
});

test("无命中、排除、目标冲突、历史快照和来源变化均不返回操作", async t => {
  const { files, model, record, lookup } = await setup(t);
  const { snapshot_id } = await record();
  const detail = { model_id: model.id, rule_ids: [rule.id] };
  for (const [request, gap] of [
    [{ paths: ["src/service.js"] }, "no_match"], [{ paths: [".env"] }, "paths_excluded"],
    [{ ...detail, paths: ["src/service.js"] }, "target_or_evidence_mismatch"],
    [{ ...detail, model_snapshot_id: snapshot_id }, "needs_review"],
    [{ ...query, query: "仓储调拨" }, "target_or_evidence_mismatch"],
    [{ ...query, query: "编辑弹窗删除" }, "target_or_evidence_mismatch"],
    [{ ...query, paths: [page, "src/pages/orders/Other.ts"] }, "unindexed_path"],
  ] as const) {
    const map = (await lookup(request)).feature_map_v1;
    assert.deepEqual(map.gaps, [gap]); assert.equal(map.entries, undefined); assert.equal(map.model_flow, undefined);
  }
  await writeFile(join(files.root, spec), check + "\n// 测试已变化");
  for (const input of [query, detail]) {
    const map = (await lookup(input)).feature_map_v1;
    assert.equal(map.status, "needs_review"); assert.equal(map.tests, undefined); assert.equal(map.expected, undefined);
  }
  await unlink(join(files.root, page));
  const map = (await lookup()).feature_map_v1;
  assert.equal(map.status, "needs_review"); assert.equal(map.entries, undefined);
});

test("没有流程与语义时只列来源，测试直接导入不能冒充覆盖或推断执行顺序", async t => {
  const { record, lookup } = await setup(t);
  const { bindings, semantics, ...v2 } = rule;
  await record({ schema_version: 2, flows: [], rules: [{ ...v2, source_ids: ["code"] }],
    relations: [{ id: "link", rule_ids: [rule.id], kind: "used_by", target_path: spec, source_ids: ["spec"], reason: "不能生成操作顺序" }] });
  const map = (await lookup()).feature_map_v1;
  assert.equal(map.status, "needs_review"); assert.equal(map.entries[0].via, "source");
  assert.deepEqual(map.tests, [{ path: spec, line: 1, via: "direct_import" }]);
  assert.deepEqual(map.gaps, ["test_import_only", "flow_missing", "action_or_expected_missing"]);
  assert.equal(map.model_flow, undefined); assert.equal(map.expected, undefined);
  assert.ok(!JSON.stringify(map).includes("不能生成操作顺序"));
});

test("同分候选、推断规则和断言冲突不自动选择实施依据", async t => {
  const { model, record, lookup } = await setup(t);
  await record({ rules: [rule, { ...rule, id: "maybe", basis: "inferred" }] });
  assert.deepEqual((await lookup()).feature_map_v1.gaps, ["ambiguous_rule"]);
  const detail = { model_id: model.id, rule_ids: ["maybe"] };
  assert.deepEqual((await lookup(detail)).feature_map_v1.gaps, ["behavior_not_observed"]);
  await record({ id: "opposite", rules: [{ ...rule, assertion: { ...rule.assertion, value: "2" } }] });
  const map = (await lookup({ ...detail, rule_ids: [rule.id] })).feature_map_v1;
  assert.deepEqual(map.gaps, ["rule_conflict"]); assert.equal(map.expected, undefined);
});

test("超长规则按整条退回详情，保留可追溯位置，不截断例外条件", async t => {
  const { record, lookup } = await setup(t);
  await record({ rules: [{ ...rule, exceptions: ["例外".repeat(480)] }] });
  const output = await lookup(), map = output.feature_map_v1;
  assert.ok(Buffer.byteLength(JSON.stringify(map)) <= 2_000); assert.equal(output.truncated, true);
  assert.deepEqual(map.gaps, ["details_required"]); assert.equal(map.truncated, true);
  assert.equal(map.entries[0].path, page); assert.equal(map.expected, undefined); assert.equal(map.conditions, undefined);
  assert.deepEqual(map.details_request.rule_ids, [rule.id]);
});
