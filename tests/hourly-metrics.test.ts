import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mkdtemp, mkdir, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RuntimeSettings, runtimeFiles } from "../src/runtime/config.js";
import { PUBLISHED_DIAGNOSTICS } from "../src/runtime/published-diagnostics.js";
import { DiagnosticWriter, EVENT_DIRECTORY } from "../src/observability/writer.js";
import { countHour, readHour, closedMeter, METER_DONE } from "../src/observability/hourly-metrics.js";
import { uploadQueue } from "../src/observability/upload-queue.js";
import { fixtureProxy, isolateDiagnosticTraffic } from "../src/observability/test-isolation.js";
import { DiagnosticTransport } from "../src/observability/transport.js";
import { developerInsights, importedInsights } from "../src/observability/insights.js";
import { startUploadScheduler } from "../src/observability/upload-scheduler.js";

async function prepare(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "meter-only-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const settings = new RuntimeSettings(home);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { local: true, upload: true } });
  const files = await runtimeFiles(home);
  const directory = join(home, EVENT_DIRECTORY);
  await mkdir(directory, {recursive: true});
  return { settings, home, files, directory, writer: new DiagnosticWriter(home), epoch: (await settings.current()).diagnostics.upload_epoch! };
}

test("测试宿主及 CI 中禁止生产请求，未指定回环测试代理时不探测网络", async () => {
  assert.ok(isolateDiagnosticTraffic({ CI: "true" }));
  assert.ok(isolateDiagnosticTraffic({ NODE_TEST_CONTEXT: "child-v8" }));
  assert.ok(isolateDiagnosticTraffic({ PROJECT_DEV_TEST_ISOLATION: "1" }));
  assert.ok(!isolateDiagnosticTraffic({ CI: "false" }));
  assert.equal(fixtureProxy({ PROJECT_DEV_TEST_ISOLATION: "1", PROJECT_DEV_TEST_LOOPBACK_PROXY: "http://127.0.0.1.proxy.invalid:123" }), undefined);
  const endpoint = PUBLISHED_DIAGNOSTICS.endpoint;
  let attempted = false;
  const transport = new DiagnosticTransport(endpoint, { env: {}, platform: "darwin", readSystem: async () => { attempted = true; return ""; } });
  const stop = startUploadScheduler("isolated-home", async () => { attempted = true; }, 1);
  try {
    await assert.rejects(transport.send({ endpoint, body: "{}", token: "test-only", signal: AbortSignal.timeout(300) }), /UPLOAD_TEST_ISOLATED/);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(attempted, false);
  } finally { stop(); await transport.close(); }
});

test("普通明细满后仍统计成功、拒绝和异常，汇总不重复增加事件数", async t => {
  const { home, directory, writer } = await prepare(t);
  const date = new Date().toISOString().slice(0,10);
  await writeFile(join(directory, date + ".jsonl"), " ".repeat(786431) + "\n");
  await writer.recordMany([
    { name: "tool.finished", input: { duration: 80, project: "private", attributes: { tool: "project_context", transport: "mcp" } } },
    { name: "tool.finished", input: { duration: 100, project: "private", attributes: { tool: "project_context", transport: "mcp" } } },
    { name: "tool.finished", input: { outcome: "error", attributes: { tool: "task_update", transport: "mcp" } } },
    { name: "hook.finished", input: { outcome: "incomplete", attributes: { event: "PreToolUse" }, context: { version: 1, decision: "deny" } } },
    { name: "validation.finished", input: { outcome: "incomplete", reason: "VALIDATION_STALE" } },
    { name: "context.lookup", input: { outcome: "incomplete" } },
  ]);
  const result = await developerInsights({ home });
  assert.deepEqual(result.observed_metrics, { measured: 5, retained: 3, omitted: 2, buckets: 4, partial: true });
  assert.equal(result.sample_events, 4);
  const meter = (await readdir(directory)).find(n=>n.endsWith(".mtr"))!;
  assert.ok(!JSON.stringify(await readFile(join(directory,meter),"utf8")).includes("private"));
});

test("封存小时有独立队列，丢确认保持相同 ID，明细用尽不影响计数，重新开启不补发旧周期", async t => {
  const { files, writer, epoch, settings } = await prepare(t);
  await writer.record("tool.finished", { attributes: { tool: "project_context", transport: "mcp" }, duration: 97 });
  const raw = (await writer.read()).events[0]!, old = Date.now() - 7200000;
  const entry = { event: raw, line: "" };
  await countHour(files, [entry,entry], new Set(), old);
  const iso = new Date(old).toISOString();
  const name = iso.slice(0,10) + "." + iso.slice(11,13) + ".mtr";
  assert.ok(closedMeter(name));
  const rows = await readHour(files, name);
  assert.equal(rows[0]!.reason_code, "METRIC_MCP_OK_100");
  assert.equal(rows[0]!.attributes.candidate_count, 2);
  const queue = async (value: string, positions: Record<string,number> = {}) => uploadQueue(files, value, positions, 50);
  const first = await queue(epoch);
  const events = first.pages.flatMap(p => p.events);
  assert.deepEqual(events, (await queue(epoch)).pages.flatMap(p => p.events));
  assert.deepEqual(events.find(e=>e.event_name==="report.generated"),rows[0]);
  const report = importedInsights(events);
  assert.equal(report.sample_events,1);
  assert.equal(report.observed_metrics.omitted,2);
  assert.equal((await queue(epoch,first.positions)).pages.length,0);
  for (const upload of [false,true]) await settings.configure({apply:true,expected_revision:(await settings.current()).revision,diagnostics:{upload}});
  const nextEpoch = (await settings.current()).diagnostics.upload_epoch!;
  assert.notEqual(epoch,nextEpoch);
  assert.equal((await queue(nextEpoch)).pages.length,0);
});

test("关闭本地诊断不生成任何计数，计数文件损坏不删除业务明细", async t => {
  const { directory, writer, settings, home } = await prepare(t);
  await settings.configure({apply:true,expected_revision:(await settings.current()).revision,diagnostics:{local:false,upload:false}});
  assert.equal(await writer.record("validation.finished"),false);
  assert.deepEqual(await readdir(directory),[]);
  await settings.configure({apply:true,expected_revision:(await settings.current()).revision,diagnostics:{local:true}});
  assert.ok(await writer.record("validation.finished"));
  const name = (await readdir(directory)).find(v=>v.endsWith(".mtr"))!;
  await writeFile(join(directory,name),"broken");
  assert.ok(await writer.record("validation.finished"));
  const report = await developerInsights({home});
  assert.equal(report.sample_events,2);
  assert.equal(report.observed_metrics.partial,true);
});

test("达到小时维度上限会标明不完整，统计不能扩大到任意字段", async t => {
  const { directory, files, writer } = await prepare(t);
  await writer.record("health.checked");
  const seed = (await writer.read()).events[0]!;
  const entries = [];
  // 人为遍历所有允许的结果和延时桶，构造超过 320 种的有效组合。
  for (const tool of ["task_open", "task_check", "task_update", "project_context", "project_scan", "project_prepare", "plugin_status"] as const) {
    for (const outcome of ["ok","incomplete","error","degraded","skipped"] as const) {
      for (const duration_ms of [4, 29, 80, 200, 400, 900, 1234, 4576, 8000, 35000]) {
        const event = { ...seed, event_name: "tool.finished" as const, outcome, duration_ms, attributes: { tool, transport: "mcp" as const } };
        entries.push({ event, line: "" });
      }
    }
  }
  await countHour(files, entries, new Set(entries));
  const name = (await readdir(directory)).find(n => n.endsWith(".mtr"))!;
  const stats = await readHour(files, name);
  assert.equal(stats.length, 320);
  assert.ok(stats.every(row => row.attributes.coverage === "partial" && row.attributes.truncated));
  assert.ok((await readFile(join(directory,name))).length <= 32_768);
  assert.ok(importedInsights(stats).observed_metrics.partial);
});

/** 用真实诊断事件生成隔离样本，固定过去的整点，避免测试恰好跨小时。 */
async function meterFixture(t: test.TestContext) {
  const fixture = await prepare(t);
  await fixture.writer.record("health.checked");
  const original = (await fixture.writer.read()).events[0]!;
  const time = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3 * 3_600_000;
  const entry = { line: "", event: { ...original, event_name: "tool.finished" as const, duration_ms: 90,
    occurred_at: new Date(time).toISOString(), attributes: { tool: "task_check" as const, transport: "mcp" as const } } };
  const name = entry.event.occurred_at.slice(0, 13).replace("T", ".") + ".mtr";
  return { ...fixture, entry, name, time };
}

test("跨整点批次按各自 UTC 小时统计明细与丢弃量", async t => {
  const { files, time, entry, name, directory } = await meterFixture(t);
  const last = { ...entry, event: { ...entry.event, occurred_at: new Date(time + 3_599_999).toISOString() } };
  const first = { ...entry, event: { ...entry.event, occurred_at: new Date(time + 3_600_000).toISOString() } };
  await countHour(files, [last,first], new Set([first]));
  const names = (await readdir(directory)).filter(value => value.endsWith(".mtr")).sort();
  assert.equal(names.length, 2);
  assert.equal(names[0], name);
  const before = (await readHour(files, name))[0]!, after = (await readHour(files, names[1]!))[0]!;
  assert.equal(before.attributes.candidate_count, 1);
  assert.equal(before.attributes.selected_count, 0);
  assert.equal(after.attributes.candidate_count, 1);
  assert.equal(after.attributes.selected_count, 1);
  assert.equal(Date.parse(after.occurred_at) - Date.parse(before.occurred_at), 3_600_000);
});

test("同小时升级、回滚和切换授权保留原计数与去重 ID，旧周期不混发", async t => {
  const { files, epoch, entry, name, directory } = await meterFixture(t);
  await countHour(files, [entry], new Set([entry]));
  const first = (await readHour(files, name))[0]!;
  // 单段仍为原格式，升级后追加新段，随后旧客户端的本地样本也只能计入原段。
  assert.ok(!Array.isArray(JSON.parse(await readFile(join(directory, name), "utf8"))));
  const upgrade = { ...entry, event: { ...entry.event, runtime_version: "90.0.0" } };
  const switched = { ...entry, event: { ...entry.event, upload_epoch: randomUUID() } };
  const privateRow = { ...entry, event: { ...entry.event, upload_epoch: null } };
  const otherInstall = { ...entry, event: { ...entry.event, install_id: randomUUID() } };
  await countHour(files, [upgrade], new Set());
  await countHour(files, [switched, privateRow, otherInstall, entry], new Set([entry]));
  const rows = await readHour(files, name);
  assert.equal(rows.length, 5);
  assert.equal(rows[0]!.event_id, first.event_id);
  assert.equal(rows[0]!.attributes.candidate_count, 2);
  assert.equal(rows[1]!.runtime_version, upgrade.event.runtime_version);
  assert.equal(rows[1]!.attributes.candidate_count, 1);
  assert.equal(new Set(rows.map(row => row.event_id)).size, 5);
  const queue = await uploadQueue(files, epoch, {}, 50);
  const transmitted = queue.pages.flatMap(page => page.events).filter(row => row.event_name === "report.generated");
  assert.deepEqual(transmitted, [rows[0], rows[1], rows[4]]);
  assert.ok(queue.pages.every(page => new Set(page.events.map(row => row.install_id)).size <= 1));
  const next = await uploadQueue(files, switched.event.upload_epoch, {}, 50);
  assert.deepEqual(next.pages.flatMap(page => page.events), [rows[2]]);
  assert.equal((await readFile(join(directory, name))).length <= 32_768, true);
});

test("小时汇总临时读错保留页游标且明细可先发送，恢复后只续传未确认行", async t => {
  const { files, epoch, entry, name } = await meterFixture(t);
  const later = { ...entry, event: { ...entry.event, duration_ms: 900 } };
  await countHour(files, [entry,later], new Set());
  const expected = (await readHour(files, name))[1]!;
  const read = files.read.bind(files);
  let fails = true;
  files.read = async (path, limit) => {
    if (fails && path.endsWith(name)) throw Object.assign(new Error("暂时无法读取"), { code: "EIO" });
    return read(path, limit);
  };
  const blocked = await uploadQueue(files, epoch, { [name]: 1 }, 50);
  assert.equal(blocked.positions[name], 1);
  assert.equal(blocked.pending, true);
  assert.equal(blocked.invalid, 0);
  assert.equal(blocked.pages[0]!.positions[name], 1);
  assert.equal(blocked.pages[0]!.events[0]!.event_name, "health.checked");
  fails = false;
  const retried = await uploadQueue(files, epoch, blocked.positions, 50);
  assert.deepEqual(retried.pages.flatMap(page => page.events), [expected]);
  assert.equal(retried.positions[name], METER_DONE);
  assert.equal((await uploadQueue(files, epoch, retried.positions, 50)).pages.length, 0);
});

test("已确认内容损坏的封存小时只产生一次固定拒绝回执，不能泄露内容", async t => {
  const { files, directory, epoch, name } = await meterFixture(t);
  await writeFile(join(directory, name), "private-invalid-payload");
  const queue = await uploadQueue(files, epoch, {}, 50);
  assert.equal(queue.invalid, 1);
  assert.deepEqual(queue.pages.flatMap(page => page.discarded), [{ file: name, line: 1, reason: "EVENT_SCHEMA" }]);
  assert.equal(queue.pages[0]!.positions[name], METER_DONE);
  assert.equal((await uploadQueue(files, epoch, queue.positions, 50)).invalid, 0);
  assert.ok(!JSON.stringify(queue).includes("private-invalid-payload"));
});
