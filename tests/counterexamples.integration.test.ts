import assert from "node:assert/strict";
import { mkdir, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolResultSchema } from "../src/domain/result.js";
import { ProjectConfigSchema } from "../src/knowledge/config.js";
import { isolatedReview, type Signals } from "../src/review/isolated-rules.js";
import { createGitFixture, fixtureProcessEnvironment } from "./helpers/create-git-fixture.js";

const capable = ["--permission", "--experimental-permission"].some(flag => process.allowedNodeEnvironmentFlags.has(flag));
const base: Signals = { fresh: true, named: true, sharedTest: false, crossModule: false,
  repeated: true, negative: true, preserve: true, protectedSide: true };

test("受限子进程只接收固定信号，能力不足不签发独立结果", async () => {
  // 同一场景的不同风险有独立反例；空数组和超额请求不会创建子进程。
  assert.equal(await isolatedReview([]), undefined);
  assert.equal(await isolatedReview(Array(6).fill(base)), undefined);
  assert.deepEqual(await isolatedReview([base, { ...base, sharedTest: true }, { ...base, named: false },
    { ...base, fresh: false }, { ...base, crossModule: true, preserve: false }]),
  capable ? [null, "alias", "no_case", "stale", "cross_boundary"] : undefined);
  assert.deepEqual(await isolatedReview([{ ...base, repeated: false }, { ...base, negative: false }]),
    capable ? ["repeat", "failure"] : undefined);
});

test("旧配置不启用辅助能力，项目必须逐项明确选择", () => {
  assert.equal(ProjectConfigSchema.parse({ schema_version: 1 }).assistance, undefined);
  assert.deepEqual(ProjectConfigSchema.parse({ schema_version: 1, assistance: { guided_repair: true } }).assistance,
    { guided_repair: true });
  assert.equal(ProjectConfigSchema.safeParse({ schema_version: 1, assistance: { independent_review: "true" } }).success, false);
});

// 在发布包中验证工具发现、实际传输、压缩后的子进程和最小回执。避免只测 TS 函数，遗漏打包差异。
test("发布包 MCP 的只读复核保留原阻塞和快照，修复不能借只读工具预留或混写", { timeout: 60_000 }, async t => {
  const fixture = await createGitFixture();
  t.after(fixture.cleanup);
  await mkdir(join(fixture.path, ".project-dev"), { recursive: true });
  const config = join(fixture.path, ".project-dev/project.yaml");
  const configure = (enabled: boolean) => writeFile(config, JSON.stringify({ schema_version: 1,
    modules: [{ name: "服务", paths: ["src/service.js"] }, { name: "鉴权", paths: ["src/auth.js"] }],
    assistance: { independent_review: enabled } }));
  await configure(false);
  const transport = new StdioClientTransport({ command: process.execPath, env: fixtureProcessEnvironment(fixture.root),
    args: [join(process.cwd(), "plugins/project-dev-agent/runtime/cli.mjs"), "serve", "--project", fixture.path], stderr: "pipe" });
  const client = new Client({ name: "review-published", version: "1" });
  t.after(async () => { await client.close(); });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  const read = tools.find(tool => tool.name === "task_check")!;
  assert.equal(read.annotations?.readOnlyHint, true);
  assert.ok(read.inputSchema.properties?.counterexample_review);
  assert.ok(tools.find(tool => tool.name === "task_update")?.inputSchema.properties?.guided_repair);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    if (!r.structuredContent) { assert.ok(r.isError); return { outcome: "error", data: undefined as any }; }
    return ToolResultSchema.parse(r.structuredContent) as { outcome: string; data: any };
  };
  const task = (await call("task_open", { requirement: "禁用账号，检查权限与关联服务",
    acceptance_criteria: [{ id: "access", description: "停用后不再允许访问" }] })).data;
  const task_id = task.id;
  const paths = ["src/service.js", "src/auth.js"];
  const changes = paths.map((target_path, i) => ({ id: "file" + i, target_path, action: "modify",
    requirement: "核验停用权限", rationale: "涉及账户状态的写入与读取", sources: [{ kind: "code", reference: target_path }] }));
  assert.equal((await call("task_update", { task_id, expected_revision: 0, change_items: changes })).outcome, "ok");
  await appendFile(join(fixture.path, paths[0]!), "\n// 模拟首次写入\n");
  const request = { risk: "critical_write", acceptance_ids: ["access"] };
  const review = (options: object = {}) => call("task_check", { task_id, counterexample_review: request, ...options });
  assert.equal((await review()).data.quality.counterexample_review.reason, "disabled");
  await configure(true);
  const cross = { ...request, risk: "cross_module" };
  assert.equal((await review({ counterexample_review: cross })).data.quality.counterexample_review.reason, "unconfirmed_modules");
  assert.equal((await review({ counterexample_review: { ...request, acceptance_ids: ["unknown"] } })).data.quality.counterexample_review.reason, "unknown_acceptance");
  await appendFile(join(fixture.path, paths[1]!), "\n// 模拟联动写入\n");
  const control = (await call("task_check", { task_id, response_view: "compact" })).data;
  assert.equal(control.quality.counterexample_review, undefined);
  for (const counterexample_review of [request, cross]) {
    const result = (await review({ response_view: "compact", counterexample_review })).data;
    assert.deepEqual(result.blockers, control.blockers);
    assert.equal(result.review_snapshot, control.review_snapshot);
    const proof = result.quality.counterexample_review;
    assert.equal(proof.mode, capable ? "isolated_rules" : "self_review");
    if (capable) {
      assert.equal(proof.findings[0].snapshot, control.review_snapshot);
      assert.equal(proof.findings[0].acceptance_id, "access");
      assert.deepEqual(Object.keys(proof.findings[0]).sort(), ["acceptance_id", "counterexample", "reproduction", "snapshot"]);
    } else assert.equal(proof.reason, "isolation_unavailable");
  }
  assert.equal((await review({ mode: "resume" })).outcome, "error");
  assert.equal((await review({ counterexample_review: { ...request, role: "review" } })).outcome, "error");
  const cancel = { action: "cancel" };
  assert.equal((await call("task_check", { task_id, mode: "resume", guided_repair: cancel })).outcome, "error");
  assert.equal((await call("task_update", { task_id, expected_revision: 1, guided_repair: cancel, phase: "aborted" })).outcome, "error");
  const single = await call("task_update", { task_id, expected_revision: 1, guided_repair: cancel, response_view: "compact" });
  assert.equal(single.data.guided_repair.state, "advice");
  const resume = (await call("task_check", { task_id, mode: "resume", guided_repair: { action: "status" } })).data;
  assert.equal(resume.guided_repair.state, "advice");
  assert.equal(resume.revision, 1);
  assert.equal(resume.phase, "active");
});
