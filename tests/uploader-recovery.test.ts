import { capturePublishedUpload } from "./helpers/published-collector.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { RuntimeSettings, DIAGNOSTIC_NOTICE } from "../src/runtime/config.js";
import { DiagnosticWriter } from "../src/observability/writer.js";
import type { TelemetryEvent } from "../src/observability/contracts.js";
import { uploadDiagnostics } from "../src/observability/uploader.js";

type Batch = { schema_version: 1 | 2; batch_id: string; events: TelemetryEvent[] };
const acknowledge = (response: ServerResponse, batch: Batch) => response.end(JSON.stringify(batch.schema_version === 2
  ? { schema_version: 2, batch_id: batch.batch_id, accepted_indexes: batch.events.map((_, index) => index), rejected: [] }
  : { batch_id: batch.batch_id, acknowledged: batch.events.length }));

/** 所有收件、配置修改与重试均在独立用户目录和回环服务中，不触碰真实上报周期。 */
async function receiver(t: test.TestContext, handle: (batch: Batch, response: ServerResponse, request: number) => Promise<void> | void) {
  const home = await mkdtemp(join(tmpdir(), "pda-upload-recovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls: Batch[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const batch = JSON.parse(Buffer.concat(chunks).toString()) as Batch;
    calls.push(batch); await handle(batch, response, calls.length);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  capturePublishedUpload(t, server);
  const settings = new RuntimeSettings(home), writer = new DiagnosticWriter(home);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true, notice_version: DIAGNOSTIC_NOTICE } });
  const cursor = join(home, "project-dev-agent/telemetry/upload.json");
  const record = async (count: number) => {
    for (let index = 0; index < count; index++) assert.equal(await writer.record("health.checked"), true);
  };
  return { home, writer, settings, calls, cursor, record };
}

test("第二批确认失败后保留第一批游标，重试不重传已经确认的数据", async t => {
  let correct = false;
  const fixture = await receiver(t, (batch, response, request) => {
    if (!correct && request === 2) response.end(JSON.stringify({ batch_id: "wrong", acknowledged: batch.events.length }));
    else acknowledge(response, batch);
  });
  await fixture.record(121);
  const first = await uploadDiagnostics(fixture.home);
  assert.equal(first.state, "unavailable"); assert.equal(first.sent, 50);
  const stored = JSON.parse(await readFile(fixture.cursor, "utf8"));
  assert.ok(Object.values(stored.positions).includes(50));
  assert.equal(stored.failures, 1);
  assert.equal((await uploadDiagnostics(fixture.home)).state, "backoff");
  assert.equal(fixture.calls.length, 2);
  correct = true;
  // 测试不等待真实退避时间，只提前隔离目录中的下次重试时刻，保留已确认位置。
  await writeFile(fixture.cursor, JSON.stringify({ ...stored, next_attempt: 0 }));
  const retried = await uploadDiagnostics(fixture.home);
  assert.equal(retried.state, "ok"); assert.equal(retried.sent, 72); // 71 条原始事件与一条确认失败诊断。
  const confirmed = new Set(fixture.calls[0]!.events.map(event => event.event_id));
  assert.ok(fixture.calls.slice(2).every(batch => batch.events.every(event => !confirmed.has(event.event_id))));
  assert.equal(JSON.parse(await readFile(fixture.cursor, "utf8")).failures, 0);
});

test("多批发送共用总时间预算，后批超时不影响前批进度或无限延长收尾", async t => {
  let recovered = false;
  const fixture = await receiver(t, (batch, response, request) => {
    if (request === 1 || recovered) acknowledge(response, batch);
    // 第二批故意不返回确认，模拟真实接收端超时。
  });
  await fixture.record(101);
  const started = performance.now(), result = await uploadDiagnostics(fixture.home, 500);
  assert.equal(result.state, "unavailable"); assert.equal(result.sent, 50);
  assert.ok(performance.now() - started < 1800, "两批不得各自占用一份完整预算");
  assert.equal(fixture.calls.length, 2);
  const cursor = JSON.parse(await readFile(fixture.cursor, "utf8"));
  assert.ok(Object.values(cursor.positions).includes(50));
  const observed = (await fixture.writer.read()).events;
  const timeout = observed.find(event => event.reason_code === "UPLOAD_TIMEOUT_RESPONSE");
  const age = observed.find(event => event.reason_code === "UPLOAD_QUEUE_AGE");
  assert.ok(timeout && age);
  assert.equal(timeout.context?.stage, "upload");
  assert.equal(timeout.attributes.selected_count, 50);
  assert.equal(timeout.attributes.candidate_count, 51);
  assert.equal(age.trace_id, timeout.trace_id);
  assert.ok(age.duration_ms >= 0);
  assert.equal((await uploadDiagnostics(fixture.home)).state, "backoff");
  recovered = true;
  await writeFile(fixture.cursor, JSON.stringify({ ...cursor, next_attempt: 0 }));
  const retried = await uploadDiagnostics(fixture.home);
  assert.equal(retried.state, "ok"); assert.equal(retried.sent, 53);
  assert.deepEqual(fixture.calls.slice(2).map(batch => batch.events.length), [25, 25, 3]);
  const confirmed = new Set(fixture.calls[0]!.events.map(event => event.event_id));
  assert.ok(fixture.calls.slice(2).every(batch => batch.events.every(event => !confirmed.has(event.event_id))));
});

test("慢回执用掉大半预算，下一页留到下轮且不产生网络失败", async t => {
  let first = true;
  const fixture = await receiver(t, async (batch, response) => {
    if (first) { first = false; await new Promise(resolve => setTimeout(resolve, 560)); }
    acknowledge(response, batch);
  });
  await fixture.record(51);
  const partial = await uploadDiagnostics(fixture.home, 950);
  assert.equal(partial.state, "pending");
  assert.equal(partial.sent, 50);
  assert.equal(fixture.calls.length, 1);
  assert.equal(JSON.parse(await readFile(fixture.cursor, "utf8")).failures, 0);
  assert.equal((await uploadDiagnostics(fixture.home)).sent, 1);
});

test("接收端返回响应头但回执正文未结束时，保留未确认事件并记录回执超时", async t => {
  const fixture = await receiver(t, (_batch, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"batch_id":');
  });
  await fixture.record(1);
  const result = await uploadDiagnostics(fixture.home, 500);
  assert.equal(result.state, "unavailable"); assert.equal(result.sent, 0);
  assert.deepEqual(JSON.parse(await readFile(fixture.cursor, "utf8")).positions, {});
  assert.ok((await fixture.writer.read()).events.some(event => event.reason_code === "UPLOAD_TIMEOUT_ACK"));
});

test("第一批发送期间关闭上报后，不再启动下一批并保留关闭配置", async t => {
  let settings: RuntimeSettings;
  const fixture = await receiver(t, async (batch, response) => {
    const config = await settings.current();
    await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { upload: false } });
    acknowledge(response, batch);
  });
  settings = fixture.settings;
  await fixture.record(101);
  const result = await uploadDiagnostics(fixture.home);
  assert.equal(result.state, "configuration_changed"); assert.equal(result.sent, 50);
  assert.equal(fixture.calls.length, 1);
  assert.equal((await settings.current()).diagnostics.upload, false);
  assert.equal((await uploadDiagnostics(fixture.home)).state, "disabled");
});

test("积压超过四批时有界暂停，下次从已确认位置继续", async t => {
  const fixture = await receiver(t, (batch, response) => { acknowledge(response, batch); });
  await fixture.record(251);
  const first = await uploadDiagnostics(fixture.home);
  assert.equal(first.state, "pending"); assert.equal(first.sent, 200);
  assert.deepEqual(fixture.calls.map(batch => batch.events.length), [50, 50, 50, 50]);
  const next = await uploadDiagnostics(fixture.home);
  assert.equal(next.state, "ok"); assert.equal(next.sent, 51);
  assert.equal(new Set(fixture.calls.flatMap(batch => batch.events.map(event => event.event_id))).size, 251);
});

test("事件文件达到读取窗口时显式返回 pending，避免误报上传完成", async t => {
  const fixture = await receiver(t, (batch, response) => { acknowledge(response, batch); });
  await fixture.record(1);
  const eventPath = join(fixture.home, "project-dev-agent/telemetry/events", `${new Date().toISOString().slice(0, 10)}.jsonl`);
  const event = await readFile(eventPath, "utf8");
  for (let day = 1; day <= 41; day++) {
    await writeFile(join(fixture.home, "project-dev-agent/telemetry/events", `2020-01-${String(day).padStart(2, "0")}.jsonl`), event);
  }
  const result = await uploadDiagnostics(fixture.home);
  assert.equal(result.state, "pending");
  assert.equal(result.sent, 40);
  const rest = await uploadDiagnostics(fixture.home);
  assert.equal(rest.state, "ok");
  assert.equal(rest.sent, 2);
});

test("未知 HTTP 状态和旧版保存的 522 游标都能继续上传", async t => {
  let working = false;
  const fixture = await receiver(t, (batch, response) => {
    if (working) acknowledge(response, batch);
    else { response.writeHead(522); response.end(); }
  });
  await fixture.record(2);
  assert.equal((await uploadDiagnostics(fixture.home)).state, "unavailable");
  const cursor = JSON.parse(await readFile(fixture.cursor, "utf8"));
  assert.equal(cursor.last_error, "UPLOAD_NETWORK_OR_RESPONSE");
  await writeFile(fixture.cursor, JSON.stringify({ ...cursor, next_attempt: 0, last_error: "UPLOAD_HTTP_522" }));
  working = true;
  assert.equal((await uploadDiagnostics(fixture.home)).state, "ok");
  assert.ok(fixture.calls[1]!.events.some(e => e.event_id === fixture.calls[0]!.events[0]!.event_id));
});

test("413 拆批后保留原位置，子批失败重试时接收端按事件 ID 去重", async t => {
  const stored = new Set<string>();
  let fail = true;
  const fixture = await receiver(t, (batch, response, count) => {
    if (batch.events.length > 2) { response.writeHead(413); response.end(); return; }
    for (const event of batch.events) stored.add(event.event_id);
    if (fail && count === 3) { response.writeHead(503); response.end(); return; }
    acknowledge(response, batch);
  });
  await fixture.record(4);
  assert.equal((await uploadDiagnostics(fixture.home)).state, "unavailable");
  assert.equal(stored.size, 4);
  const cursor = JSON.parse(await readFile(fixture.cursor, "utf8"));
  assert.deepEqual(cursor.positions, {});
  await writeFile(fixture.cursor, JSON.stringify({ ...cursor, next_attempt: 0 }));
  fail = false;
  assert.equal((await uploadDiagnostics(fixture.home)).state, "ok");
  assert.ok(fixture.calls[0]!.events.every(e => stored.has(e.event_id)));
});

test("单条 413 需要接收端永久超限凭据，代理返回的 413 继续保留队列", async t => {
  let confirmed = false;
  const fixture = await receiver(t, (_batch, response) => {
    response.writeHead(413, confirmed ? {"X-PDA-Rejection":"BODY_LIMIT"} : {}); response.end();
  });
  await fixture.record(1);
  assert.equal((await uploadDiagnostics(fixture.home)).state,"unavailable");
  const cursor = JSON.parse(await readFile(fixture.cursor,"utf8"));
  assert.deepEqual(cursor.positions,{});
  await writeFile(fixture.cursor,JSON.stringify({...cursor,next_attempt:0})); confirmed = true;
  const retry = await uploadDiagnostics(fixture.home);
  assert.equal(retry.state,"partial"); assert.ok(retry.rejected! >= 1);
});
