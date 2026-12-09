import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { VERSION } from "../src/version.js";

const execute = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../../plugins/project-dev-agent/", import.meta.url));
const entry = join(packageRoot, "runtime/cli.mjs");

async function markerPaths(directory: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await markerPaths(path));
    else if (entry.name === ".complete") result.push(path);
  }
  return result;
}

test("压缩运行时并发首次启动只发布完整缓存并支持复用", async t => {
  const root = await mkdtemp(join(tmpdir(), "pda-runtime-loader-")); t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"); await mkdir(home, { recursive: true });
  const env = { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex") };
  const run = () => execute(process.execPath, [entry, "doctor"], { cwd: home, env, timeout: 20_000 });
  const [first, second] = await Promise.all([run(), run()]);
  for (const result of [first, second]) {
    const doctor = JSON.parse(result.stdout);
    assert.equal(doctor.outcome, "ok");
    assert.equal(doctor.version, VERSION);
  }
  const markers = await markerPaths(join(home, ".codex/cache/project-dev-agent/runtime"));
  assert.equal(markers.length, 1);
  const cached = await execute(process.execPath, [entry, "doctor"], { cwd: home, env, timeout: 20_000 });
  assert.equal(JSON.parse(cached.stdout).version, VERSION);
});

test("压缩运行时被篡改时拒绝启动", async t => {
  const root = await mkdtemp(join(tmpdir(), "pda-runtime-integrity-")); t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "plugin"); await cp(packageRoot, installed, { recursive: true });
  const archive = join(installed, "runtime/runtime-bundle.tgz");
  const bytes = await readFile(archive); bytes[0] = (bytes[0] ?? 0) ^ 1; await writeFile(archive, bytes);
  await assert.rejects(
    execute(process.execPath, [join(installed, "runtime/cli.mjs"), "doctor"], {
      cwd: root, env: { ...process.env, HOME: root, CODEX_HOME: join(root, ".codex") }, timeout: 20_000,
    }),
    /运行包校验失败/,
  );
});

test("缓存原子替换遇到短暂共享冲突可恢复，持续占用则报错且保留坏文件供修复", async t => {
  const home = await mkdtemp(join(tmpdir(), "pda-runtime-sharing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const preload = new URL("./helpers/busy-runtime-rename.js", import.meta.url).href;
  const run = (stalled = false) => execute(process.execPath, ["--import", preload, entry, "doctor"], {
    cwd: home, env: { ...process.env, CODEX_HOME: home, PDA_FIXTURE_PERSISTENT_LOCK: stalled ? "1" : "0" }, timeout: 10_000,
  });
  assert.equal(JSON.parse((await run()).stdout).version, VERSION);
  const marker = (await markerPaths(join(home, "cache")))[0]!;
  const cached = join(marker, "..", "cli.mjs"), original = await readFile(cached);
  const invalid = Buffer.alloc(original.length, 32);
  await writeFile(cached, invalid);
  // 失败时不能删除后裸写、执行损坏的 CLI 或遗留修复临时文件。
  await assert.rejects(run(true), /fixture: shared file cli\.mjs/);
  assert.deepEqual(await readFile(cached), invalid);
  assert.ok((await readdir(join(marker, ".."))).every(name => !name.startsWith(".repair-")));
  assert.equal(JSON.parse((await run()).stdout).version, VERSION);
  assert.deepEqual(await readFile(cached), original);
});

test("缓存入口截断或同大小改写后并发 doctor 能恢复真实输出", async t => {
  const home = await mkdtemp(join(tmpdir(), "pda-repair-cache-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: home };
  const run = () => execute(process.execPath, [entry, "doctor"], { cwd: home, env, timeout: 20_000 });
  await run();
  const marker = (await markerPaths(join(home, "cache")))[0]!;
  const path = join(marker, "..", "cli.mjs");
  const original = await readFile(path);
  // 遗失、截断及同大小改写都走实际 CLI；占用入口时给出可见失败并保留其他运行资产。
  await rm(path);
  await run();
  await rm(path); await mkdir(path);
  await assert.rejects(run());
  assert.ok((await readFile(join(marker,"..","hooks.mjs"))).length > 0);
  await rm(path,{recursive:true}); await run();
  for (const corrupted of [Buffer.alloc(0), Buffer.alloc(original.length, 32)]) {
    await writeFile(path, corrupted);
    const results = await Promise.all([run(), run()]);
    assert.ok(results.every(result => JSON.parse(result.stdout).version === VERSION));
    assert.deepEqual(await readFile(path), original);
  }
});
