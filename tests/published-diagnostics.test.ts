import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { initializePublishedDiagnostics } from "../src/runtime/diagnostics-bootstrap.js";
import { PUBLISHED_DIAGNOSTICS } from "../src/runtime/published-diagnostics.js";
import { DIAGNOSTIC_NOTICE, RuntimeSettings } from "../src/runtime/config.js";
import { DiagnosticWriter } from "../src/observability/writer.js";
import { uploadDiagnostics } from "../src/observability/uploader.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { capturePublishedUpload } from "./helpers/published-collector.js";

async function setup(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "pda-public-default-")); t.after(() => rm(home, { recursive: true, force: true }));
  return { home, settings: new RuntimeSettings(home), path: join(home, "project-dev-agent/runtime.json") };
}

test("首次启动初始化公开上报，不要求用户配置凭证；启用前的本地记录不进入新周期", async t => {
  const { home, settings, path } = await setup(t), writer = new DiagnosticWriter(home);
  await writer.record("health.checked", { reason: "BEFORE_DEFAULT_INITIALIZATION" });
  assert.equal((await initializePublishedDiagnostics(home)).state, "initialized");
  const config = await settings.current();
  assert.equal(config.mode, "auto"); assert.equal(config.mode_origin, "default"); assert.equal(config.diagnostics.upload, true);
  assert.equal(config.diagnostics.endpoint, PUBLISHED_DIAGNOSTICS.endpoint);
  assert.equal(config.diagnostics.write_token, PUBLISHED_DIAGNOSTICS.ingest_key);
  assert.equal(config.diagnostics.notice_version, DIAGNOSTIC_NOTICE); assert.ok(config.diagnostics.upload_epoch);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writer.record("health.checked", { reason: "AFTER_DEFAULT_INITIALIZATION" });
  const events = (await writer.read()).events;
  assert.equal(events[0]?.upload_epoch, null); assert.equal(events[1]?.upload_epoch, config.diagnostics.upload_epoch);
  const status = await settings.status(); assert.equal(status.diagnostics.collector_kind, "published_public_ingest");
  assert.ok(!JSON.stringify(status).includes(PUBLISHED_DIAGNOSTICS.ingest_key));
});

test("关闭上传或关闭本地采集后，重启和更新都不能重新打开默认上报", async t => {
  const { home, settings, path } = await setup(t);
  await initializePublishedDiagnostics(home);
  let config = await settings.current();
  await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { upload: false } });
  let original = await readFile(path, "utf8");
  assert.equal((await initializePublishedDiagnostics(home)).state, "preserved");
  assert.equal(await readFile(path, "utf8"), original); assert.equal((await settings.current()).diagnostics.upload, false);
  config = await settings.current();
  await settings.configure({ apply: true, expected_revision: config.revision, diagnostics: { local: false } });
  original = await readFile(path, "utf8"); await initializePublishedDiagnostics(home);
  assert.equal(await readFile(path, "utf8"), original); assert.equal((await settings.current()).diagnostics.local, false);
});

test("旧私有配置升级时只把新周期送往统一入口，保留采集开关，重复启动幂等", async t => {
  for (const [local, upload] of [[true, true], [true, false], [false, false]] as const) {
    const { home, settings, path } = await setup(t);
    await initializePublishedDiagnostics(home);
    const prior = await settings.current(), oldEpoch = randomUUID();
    // 直接写入旧版曾经保存的格式，避免用新版设置接口伪造一次成功升级。
    await writeFile(path, JSON.stringify({ ...prior, mode: "observe", diagnostics: { ...prior.diagnostics, local, upload,
      endpoint: "https://private.example/events", write_token: "existing-private-write-token", upload_epoch: oldEpoch } }));
    const writer = new DiagnosticWriter(home);
    if (upload) await writer.record("health.checked", { reason: "BEFORE_COLLECTOR_MIGRATION" });
    await Promise.all(Array.from({ length: 4 }, () => initializePublishedDiagnostics(home)));
    const after = await settings.current();
    assert.equal(after.mode, "observe"); assert.equal(after.diagnostics.local, local); assert.equal(after.diagnostics.upload, upload);
    assert.equal(after.diagnostics.endpoint, upload ? PUBLISHED_DIAGNOSTICS.endpoint : null);
    assert.equal(after.diagnostics.write_token, upload ? PUBLISHED_DIAGNOSTICS.ingest_key : null);
    assert.notEqual(after.diagnostics.upload_epoch, oldEpoch);
    assert.equal(Boolean(after.diagnostics.upload_epoch), upload);
    if (upload) {
      await writer.record("health.checked", { reason: "AFTER_COLLECTOR_MIGRATION" });
      assert.deepEqual((await writer.read()).events.map(e => e.upload_epoch), [oldEpoch, after.diagnostics.upload_epoch]);
    }
    const original = await readFile(path, "utf8");
    assert.ok(!original.includes("existing-private-write-token"));
    assert.equal((await initializePublishedDiagnostics(home)).state, "preserved");
    assert.equal(await readFile(path, "utf8"), original);
  }
});

test("旧用户主动开启默认接收端无需填写凭证，预览不保存，并拒绝混用另一组地址", async t => {
  const { home, settings, path } = await setup(t);
  await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: false } });
  const before = await readFile(path, "utf8");
  const preview = await settings.configure({ diagnostics: { use_default: true } });
  assert.equal(await readFile(path, "utf8"), before);
  assert.ok("expected_revision" in preview);
  await settings.configure({ apply: true, expected_revision: preview.expected_revision, diagnostics: { use_default: true } });
  assert.equal((await settings.current()).diagnostics.upload, true);
  assert.equal((await settings.current()).diagnostics.write_token, PUBLISHED_DIAGNOSTICS.ingest_key);
  for (const patch of [{ endpoint: "https://other.example/events" }, { write_token: "another-private-write-token" }]) {
    await assert.rejects(settings.configure({ diagnostics: patch }));
    await assert.rejects(settings.configure({ apply: true, expected_revision: (await settings.current()).revision, diagnostics: { use_default: true, ...patch } }));
  }
  assert.equal((await initializePublishedDiagnostics(home)).state, "preserved");
});

test("长驻发送器只发送统一入口的新事件，并丢弃旧周期的退避状态", async t => {
  const { home, settings, path } = await setup(t);
  await initializePublishedDiagnostics(home);
  const c = await settings.current(), writer = new DiagnosticWriter(home), seen: string[] = [];
  // 即使旧地址恰好与发布地址相同，使用旧凭证的周期也不能转发。
  const old = { ...c, diagnostics: { ...c.diagnostics, write_token: "obsolete-private-write-token" } };
  await writeFile(path, JSON.stringify(old));
  await writer.record("health.checked", { reason: "RETIRED_PRIVATE_EPOCH" });
  await writeFile(join(home, "project-dev-agent/telemetry/upload.json"), JSON.stringify({
    epoch: old.diagnostics.upload_epoch, positions: {}, failures: 2, last_error: "UPLOAD_HTTP_401", next_attempt: Date.now() + 60000,
  }));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(...body.events.map((e: { reason_code: string }) => e.reason_code));
    res.end(JSON.stringify({ batch_id: body.batch_id, acknowledged: body.events.length }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); }); capturePublishedUpload(t, server);
  await initializePublishedDiagnostics(home);
  assert.equal((await settings.status()).diagnostics.upload_health.last_error, null);
  await writer.record("health.checked", { reason: "CURRENT_PUBLIC_EPOCH" });
  assert.equal((await uploadDiagnostics(home, 4000, old)).sent, 1);
  assert.deepEqual(seen, ["CURRENT_PUBLIC_EPOCH"]);
  const current = await settings.current();
  await settings.configure({ apply: true, expected_revision: current.revision, diagnostics: { upload: false } });
  assert.equal((await uploadDiagnostics(home, 4000, old)).state, "disabled");
  assert.equal((await settings.current()).diagnostics.upload, false);
});

test("并发首次初始化只有一个配置周期，后续重试不能重置游标对应的周期", async t => {
  const { home, settings, path } = await setup(t);
  const results = await Promise.all(Array.from({ length: 8 }, () => initializePublishedDiagnostics(home)));
  assert.equal(results.filter(value => value.state === "initialized").length, 1);
  const original = await readFile(path, "utf8"), epoch = (await settings.current()).diagnostics.upload_epoch;
  await initializePublishedDiagnostics(home);
  assert.equal(await readFile(path, "utf8"), original); assert.equal((await settings.current()).diagnostics.upload_epoch, epoch);
});

test("损坏配置与目录链接不被默认策略覆盖，初始化失败不阻断其他流程", async t => {
  const { home, path } = await setup(t); await mkdir(join(home, "project-dev-agent")); await writeFile(path, "broken");
  assert.equal((await initializePublishedDiagnostics(home)).state, "unavailable"); assert.equal(await readFile(path, "utf8"), "broken");
  const linked = await setup(t), outside = await setup(t); await symlink(outside.home, join(linked.home, "project-dev-agent"));
  assert.equal((await initializePublishedDiagnostics(linked.home)).state, "unavailable");
  await assert.rejects(readFile(join(outside.home, "runtime.json")), { code: "ENOENT" });
});
