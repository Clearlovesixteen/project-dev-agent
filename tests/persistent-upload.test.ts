import { publishedCollectorProxy } from "./helpers/published-collector-proxy.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { RuntimeSettings, DIAGNOSTIC_NOTICE } from "../src/runtime/config.js";
import { DiagnosticWriter } from "../src/observability/writer.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

test("同一长驻打包 MCP 消费独立 Stop 写入的实际事件，无需重启", { timeout: 65_000 }, async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  const home = await mkdtemp(join(tmpdir(), "pda-live-sender-"));
  const client = new Client({ name: "persistent-upload-test", version: "1" });
  // 先结束长驻 MCP 的后台写入，再删除安装目录。
  t.after(async () => { try { await client.close(); } finally { await rm(home, { recursive: true, force: true }); } });
  const ids = new Set<string>();
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const batch = JSON.parse(Buffer.concat(chunks).toString()),
      indexes: number[] = [];
    for (const [n, event] of batch.events.entries()) {
      ids.add(event.event_id);
      indexes.push(n);
    }
    // 公网接收端超过一秒才确认。测试以客户端收到的回执为准，收到请求本身不算发送成功。
    await delay(1350);
    response.end(
      JSON.stringify(
        batch.schema_version === 2
          ? { schema_version: 2, batch_id: batch.batch_id, accepted_indexes: indexes, rejected: [] }
          : { batch_id: batch.batch_id, acknowledged: indexes.length },
      ),
    );
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => {
    receiver.closeAllConnections();
    receiver.close();
  });
  const network = await publishedCollectorProxy(t, home, receiver);
  await new RuntimeSettings(home).configure({
    apply: true,
    expected_revision: null,
    mode: "observe",
    diagnostics: {
      upload: true,
      notice_version: DIAGNOSTIC_NOTICE,
    },
  });
  const writer = new DiagnosticWriter(home);
  assert.ok(await writer.record("health.checked"));
  // 回放已有大量历史日文件的升级场景，确认常驻入口清理过期的普通和优先日志。
  const expired = ["2000-01-01.jsonl", "2000-01-01.priority.jsonl"].map(name => join(home, "project-dev-agent/telemetry/events", name));
  for (const path of expired) await writeFile(path, "");
  const env = { ...process.env, ...network, CODEX_HOME: home } as Record<string, string>;
  const bundle = fileURLToPath(new URL("../../plugins/project-dev-agent/runtime/", import.meta.url));
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(bundle, "cli.mjs"), "serve", "--plugin"],
      env,
      stderr: "pipe",
    }),
  );
  const wait = async (ready: () => boolean | Promise<boolean>, ms: number) => {
    const end = performance.now() + ms;
    while (!await ready() && performance.now() < end) await delay(120);
    assert.ok(await ready(), "等待真实运行事件入库超时");
  };
  await wait(async () => {
    const raw = await readFile(join(home, "project-dev-agent/telemetry/upload.json"), "utf8").catch(() => "");
    return !!raw && Object.values<number>(JSON.parse(raw).positions).some(position => position > 0);
  }, 8000);
  await wait(() => ids.size > 0, 8000);
  for (const path of expired) await assert.rejects(readFile(path), { code: "ENOENT" });
  // 先让进程空闲，再由另一个真实进程产生事件，覆盖没有本进程唤醒信号的情况。
  const hook = spawn(process.execPath, [join(bundle, "hooks.mjs")], { env, stdio: ["pipe", "ignore", "pipe"] });
  const finished = once(hook, "exit");
  hook.stderr.resume();
  hook.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: "persistent-session", cwd: f.path }));
  assert.equal((await finished)[0], 0);
  const event = (await writer.read()).events.find(
    (e) => e.event_name === "hook.finished" && e.attributes.event === "Stop",
  );
  assert.ok(event);
  await wait(() => ids.has(event.event_id), 45_000);
});
