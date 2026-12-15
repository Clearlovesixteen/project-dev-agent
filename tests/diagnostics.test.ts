import { PUBLISHED_DIAGNOSTICS } from "../src/runtime/published-diagnostics.js";
import { capturePublishedUpload } from "./helpers/published-collector.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { utimes, readdir, mkdtemp, readFile, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { DiagnosticWriter, observeTool } from "../src/observability/writer.js";
import { DIAGNOSTIC_NOTICE, RuntimeSettings, runtimeFiles } from "../src/runtime/config.js";
import { uploadQueue } from "../src/observability/upload-queue.js";
import { importedInsights } from "../src/observability/insights.js";
import { uploadDiagnostics } from "../src/observability/uploader.js";

async function home(t: test.TestContext) { const path = await mkdtemp(join(tmpdir(), "pda-diagnostics-")); t.after(() => rm(path, { recursive: true, force: true })); return path; }

test("升级当日普通日志已满，后续错误和拒绝仍能查询、续传且可见容量缺口", async t => {
  const root = await home(t), writer = new DiagnosticWriter(root), settings = new RuntimeSettings(root);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true, notice_version: DIAGNOSTIC_NOTICE } });
  await writer.record("health.checked");
  const seed = (await writer.read()).events[0]!;
  const name = seed.occurred_at.slice(0, 10) + ".jsonl", path = join(root, "project-dev-agent/telemetry/events", name);
  // 模拟升级前已占满的日志与已确认游标，旧行内容和位置必须保留。
  const original = JSON.stringify(seed).padEnd(1_048_575) + "\n";
  await writeFile(path, original);
  await writer.recordMany([
    { name: "hook.received", input: {} },
    { name: "tool.finished", input: { outcome: "error", reason: "TASK_INPUT_INVALID" } },
    { name: "hook.finished", input: { outcome: "incomplete", reason: "WRITE_CHECK_COMPLETED", context: { version: 1, stage: "scope", decision: "deny" } } },
  ]);
  await writer.record("hook.received");
  assert.equal(await readFile(path, "utf8"), original);
  const report = await writer.read();
  assert.equal(report.truncated, true);
  assert.equal(report.invalid, 0);
  assert.equal(importedInsights(report.events, 7, seed.trace_id).coverage.truncated, true);
  assert.deepEqual(report.events.map(event => event.reason_code).sort(), ["DAILY_VOLUME_LIMIT","OK","TASK_INPUT_INVALID","WRITE_CHECK_COMPLETED"]);
  const files = await runtimeFiles(root), epoch = seed.upload_epoch!;
  const queue = await uploadQueue(files, epoch, { [name]: 1 }, 50);
  assert.deepEqual(queue.pages.flatMap(page => page.events.map(event => event.reason_code)).sort(),
    ["DAILY_VOLUME_LIMIT","TASK_INPUT_INVALID","WRITE_CHECK_COMPLETED"]);
  assert.equal((await uploadQueue(files, epoch, queue.positions, 50)).pages.length, 0);
});

// 测试宿主继承的 CODEX_HOME 可能正是用户的目录。只有显式注入的夹具可以落盘。
test("测试进程继承环境目录时，隐式诊断保持静默，显式夹具仍可写入", async t => {
  const directory = await home(t), previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  await new RuntimeSettings(directory).configure({ apply: true, expected_revision: null, diagnostics: { local: true, upload: false } });
  assert.equal(await new DiagnosticWriter().record("hook.received"), false);
  const explicit = new DiagnosticWriter(directory);
  assert.equal(await explicit.record("hook.received"), true);
  assert.equal((await explicit.read()).events.length, 1);
});

test("诊断设置单独保存，只接受发布者入口并区分采集告知，状态不返回凭证", async (t) => {
  const root = await home(t), settings = new RuntimeSettings(root);
  assert.equal((await settings.status()).mode, "auto");
  await assert.rejects(settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true, notice_version: null } }), { code: "DIAGNOSTICS_SETUP_REQUIRED" });
  await settings.configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: {
    upload: true } });
  assert.ok(!JSON.stringify(await settings.status()).includes(PUBLISHED_DIAGNOSTICS.ingest_key));
  assert.ok((await settings.current()).diagnostics.enabled_at);
  await assert.rejects(settings.configure({ apply: true, expected_revision: null, mode: "manual" }), { code: "RUNTIME_CHANGED" });
  await assert.rejects(readFile(join(root, "project-dev-agent/settings.json")), { code: "ENOENT" });
});

test("白名单事件拒绝原始输入，路径和身份去标识；并发追加不会覆盖其他事件", async (t) => {
  const root = await home(t), writer = new DiagnosticWriter(root), secret = "a-user-prd-and-private-path";
  await Promise.all(Array.from({ length: 40 }, (_, index) => writer.record("context.lookup", { project: secret, session: secret, trace: `trace-${index}`, attributes: { selected_count: index } })));
  const result = await writer.read();
  assert.equal(result.events.length, 40); assert.equal(result.invalid, 0);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(await writer.record("context.lookup", { attributes: { raw_prompt: secret } as never }), false);
  assert.equal((await writer.read()).events.length, 40);
});

test("读取诊断时忽略追加锁文件，并保留工具的 degraded 结果", async (t) => {
  const root = await home(t), writer = new DiagnosticWriter(root);
  await writer.record("context.lookup");
  await writeFile(join(root, "project-dev-agent/telemetry/events/2099-01-01.jsonl.lock"), "writer lock");
  await writeFile(join(root, "project-dev-agent/telemetry/events/2099-01-01.jsonl.lock.recover"), "recovery lock");
  const degraded = await observeTool(writer, "project_context", undefined, async () => ({ outcome: "degraded", code: "CONTEXT_PARTIAL" }));
  assert.equal(degraded.code, "CONTEXT_PARTIAL");
  const result = await writer.read();
  assert.equal(result.invalid, 0);
  const finished = result.events.find(event => event.event_name === "tool.finished" && event.reason_code === "CONTEXT_PARTIAL");
  const lookup = result.events.find(event => event.event_name === "context.lookup" && event.reason_code === "CONTEXT_PARTIAL");
  assert.equal(finished?.outcome, "degraded");
  assert.equal(lookup?.outcome, "degraded");
  assert.equal(finished?.context?.decision, "degraded");
});

test("同一钩子的诊断批量写入保留事件顺序并跳过单条坏记录", async (t) => {
  const root = await home(t), writer = new DiagnosticWriter(root);
  assert.equal(await writer.recordMany([
    { name: "hook.received", input: { trace: "batch-trace" } },
    { name: "context.lookup", input: { trace: "batch-trace", attributes: { selected_count: 2 } } },
    { name: "hook.finished", input: { trace: "batch-trace", attributes: { selected_count: "bad" } as never } },
  ]), true);
  const events = (await writer.read()).events;
  assert.deepEqual(events.map(event => event.event_name), ["hook.received", "context.lookup"]);
  assert.ok(!JSON.stringify(events).includes('"bad"'));
});

test("结构化工具错误被记录，采集文件不可写时仍保留原工具结果", async (t) => {
  const root = await home(t), writer = new DiagnosticWriter(root);
  const result = await observeTool(writer, "project_context", "/private/project", async () => ({ outcome: "error", code: "EXPECTED_FAILURE" }));
  assert.equal(result.code, "EXPECTED_FAILURE");
  assert.equal((await writer.read()).events[0]?.outcome, "error");
  const settings = new RuntimeSettings(root), config = await settings.current();
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { local: false } });
  assert.equal(await writer.record("hook.received"), false);
  assert.equal((await observeTool(writer, "project_context", undefined, async () => ({ outcome: "ok", code: "PRESERVED" }))).code, "PRESERVED");
  assert.equal(config.mode, "auto");
});

test("符号链接与损坏的运行配置不触发越界写入或覆盖", async (t) => {
  const root = await home(t), outside = await home(t);
  await symlink(outside, join(root, "project-dev-agent"));
  assert.equal(await new DiagnosticWriter(root).record("hook.received"), false);
  await assert.rejects(readFile(join(outside, "telemetry/identity.json")), { code: "ENOENT" });
  await rm(join(root, "project-dev-agent")); await mkdir(join(root, "project-dev-agent"));
  await writeFile(join(root, "project-dev-agent/runtime.json"), "corrupt");
  await assert.rejects(new RuntimeSettings(root).configure({ apply: true, expected_revision: null }), { code: "RUNTIME_CONFIG_INVALID" });
  assert.equal(await readFile(join(root, "project-dev-agent/runtime.json"), "utf8"), "corrupt");
});

test("后台发送必须先启用，接收端确认后前移游标，关闭和重新启用不上传先前本地内容", async (t) => {
  const root = await home(t), writer = new DiagnosticWriter(root), settings = new RuntimeSettings(root);
  let requests = 0, received = 0;
  const server = createServer(async (request, response) => {
    requests++; assert.equal(request.headers.authorization, "Bearer " + PUBLISHED_DIAGNOSTICS.ingest_key);
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); received += body.events.length;
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ batch_id: body.batch_id, acknowledged: body.events.length }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => { server.closeAllConnections(); server.close(); });
  capturePublishedUpload(t, server);
  await writer.record("hook.received");
  assert.equal((await uploadDiagnostics(root)).state, "disabled"); assert.equal(requests, 0);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: {
    upload: true, notice_version: DIAGNOSTIC_NOTICE } });
  await writer.record("context.lookup", { attributes: { selected_count: 1 } });
  assert.equal((await uploadDiagnostics(root)).sent, 1); assert.equal(received, 1);
  assert.equal((await uploadDiagnostics(root)).sent, 0); assert.equal(requests, 1);
  const config = await settings.current();
  await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { upload: false } });
  await writer.record("context.lookup");
  assert.equal((await uploadDiagnostics(root)).state, "disabled"); assert.equal(requests, 1);
});

test("错误确认不推进队列并进入退避；关闭后重新启用只发送新周期事件", async t => {
  const root = await home(t), settings = new RuntimeSettings(root), writer = new DiagnosticWriter(root);
  let requests = 0, accepted: unknown[] = [], correct = false;
  const server = createServer(async (request, response) => {
    requests++; const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const batch = JSON.parse(Buffer.concat(chunks).toString());
    if (correct) accepted = batch.events;
    response.end(JSON.stringify({ batch_id: correct ? batch.batch_id : "wrong", acknowledged: batch.events.length }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => { server.closeAllConnections(); server.close(); });
  capturePublishedUpload(t, server);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true, notice_version: DIAGNOSTIC_NOTICE } });
  await writer.record("hook.received");
  assert.equal((await uploadDiagnostics(root)).state, "unavailable"); assert.equal(requests, 1);
  const failedHealth = (await settings.status()).diagnostics.upload_health;
  assert.equal(failedHealth.state, "backoff"); assert.equal(failedHealth.last_error, "UPLOAD_ACK_MISMATCH");
  assert.equal(failedHealth.failures, 1); assert.ok(failedHealth.next_attempt_at);
  assert.equal((await uploadDiagnostics(root)).state, "backoff"); assert.equal(requests, 1);
  let config = await settings.current();
  await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { upload: false } });
  await writer.record("context.lookup", { reason: "DURING_DISABLED" });
  config = await settings.current();
  await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { upload: true } });
  assert.notEqual((await settings.current()).diagnostics.upload_epoch, config.diagnostics.upload_epoch);
  await writer.record("context.emitted", { reason: "NEW_EPOCH" }); correct = true;
  assert.equal((await uploadDiagnostics(root)).sent, 1); assert.equal(accepted.length, 1);
  assert.equal((accepted[0] as { reason_code: string }).reason_code, "NEW_EPOCH");
  const recoveredHealth = (await settings.status()).diagnostics.upload_health;
  assert.equal(recoveredHealth.state, "ok"); assert.equal(recoveredHealth.last_error, null);
});

test("超过 160 个临时文件不漏掉优先日志，健康检查只读，清理避开新文件、锁和链接", async t => {
  const root = await home(t), settings = new RuntimeSettings(root), writer = new DiagnosticWriter(root);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true, notice_version: DIAGNOSTIC_NOTICE } });
  const directory = join(root, "project-dev-agent/telemetry/events");
  await mkdir(directory, { recursive: true });
  const temp = () => ".write-" + randomUUID() + ".tmp";
  const old = Array.from({ length: 208 }, temp), recent = temp(), linked = temp();
  for (const name of old) {
    await writeFile(join(directory, name), "temp"); await utimes(join(directory, name), 1, 1);
  }
  await writeFile(join(directory, recent), "active");
  await symlink(join(directory, recent), join(directory, linked));
  await writeFile(join(directory, "2099-01-01.jsonl.lock"), "lock");
  await writer.record("health.checked");
  const seed = (await writer.read()).events[0]!;
  const name = seed.occurred_at.slice(0, 10) + ".priority.jsonl";
  await writeFile(join(directory, name), JSON.stringify({ ...seed, event_id: randomUUID() }) + "\n");
  const epoch = (await settings.current()).diagnostics.upload_epoch!;
  const first = await settings.status();
  assert.equal(first.diagnostics.upload_health.state, "pending");
  assert.equal(first.diagnostics.upload_health.backlog?.priority, 1);
  assert.equal(first.diagnostics.upload_health.cursor, "missing");
  assert.equal((await writer.read()).events.length, 2);
  const queue = await uploadQueue(await runtimeFiles(root), epoch, {}, 50);
  assert.equal(queue.pages[0]?.events.length, 2);
  assert.equal(queue.positions[name], 1);
  assert.equal(await writer.prune(), true);
  const left = await readdir(directory);
  assert.ok([recent, linked, name, "2099-01-01.jsonl.lock"].every(item => left.includes(item)));
  assert.ok(!old.some(item => left.includes(item)));
});
