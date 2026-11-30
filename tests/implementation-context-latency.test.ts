import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { bindWorktree } from "../src/git/index.js";
import { loadConfig } from "../src/knowledge/config.js";
import { implementationContext } from "../src/quality/implementation-context.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { provideContext } from "../src/context/provider.js";
import { MAP_DIR } from "../src/understanding/contracts.js";
import { KnowledgeSchema } from "../src/domain/knowledge.js";
import { digest, renderKnowledge } from "../src/knowledge/document.js";
import { scanProject } from "../src/understanding/scan.js";
import { mapFiles } from "../src/understanding/store.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

// 用真实安全读取和可控磁盘等待复现公共入口逐个读取的延迟，失败文件仍须标为未覆盖。
test("公共入口读取可重叠等待，失败来源仍报告覆盖不完整", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  await mkdir(join(fixture.path, "src/shared"));
  for (const name of ["alpha", "beta", "unreadable"]) {
    await writeFile(join(fixture.path, `src/shared/${name}.js`),
      `import axios from 'axios';\n// 沿用公共请求入口获取账户。\nexport const ${name} = () => axios.get('/accounts');\n`);
  }
  const binding = await bindWorktree(fixture.path);
  const files = new ProjectFiles(binding.root);
  const map = await scanProject(binding);
  const entries = await mapFiles(files, map);
  const { config } = await loadConfig(files);
  const read = files.read.bind(files);
  let active = 0, peak = 0;
  files.read = async (path, maximum) => {
    active++; peak = Math.max(peak, active);
    try {
      await delay(10);
      if (path === "src/shared/unreadable.js") throw new Error("模拟文件暂不可读");
      return await read(path, maximum);
    } finally { active--; }
  };
  const result = await implementationContext(files, entries, config);
  assert.ok(peak > 1, "独立来源的文件等待应当重叠，不能逐条串行读取");
  for (const name of ["alpha", "beta"]) {
    assert.ok(result.shared_entries.some(entry => entry.path === `src/shared/${name}.js`));
    assert.ok(result.request_entries.some(entry => entry.path === `src/shared/${name}.js` && entry.source_state === "current"));
  }
  assert.ok(result.unreadable > 0);
  assert.equal(result.truncated, true);
  assert.equal(result.request_truncated, true);
  assert.ok(result.shared_entries.every(entry => entry.path !== "src/shared/unreadable.js"));
  assert.ok(result.request_entries.every(entry => entry.path !== "src/shared/unreadable.js"));
});

// 请求级缓存只复用同一轮的成功读取，下一轮仍重新读取，避免跨请求隐藏源码变化。
test("单次上下文查询去重配置读取，跨请求不复用旧内容", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root);
  await scanProject(binding);
  const original = files.read.bind(files), counts = new Map<string, number>();
  files.read = async (path, maximum) => {
    const key = `${path}\u0000${maximum ?? 32_768}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return original(path, maximum);
  };
  await provideContext(files, { view: "compact", query: "account", paths: ["src"] });
  assert.equal(counts.get(".project-dev/project.yaml\u000032768"), 1);
  await provideContext(files, { view: "compact", query: "account", paths: ["src"] });
  assert.equal(counts.get(".project-dev/project.yaml\u000032768"), 2);
});

// 用两个真实读取入口的交接信号检查等待是否重叠，不对机器耗时设置通过门槛。
test("源码视图与规则检索同时读取，规则不可用或被排除时保留降级边界", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root);
  await files.create(".project-dev/knowledge/accounts.md", renderKnowledge(KnowledgeSchema.parse({
    schema_version: 1, id: "accounts", title: "沿用账户服务", type: "business_rule", status: "confirmed",
    modules: [], paths: ["src"], applicable_conditions: ["修改账户服务"], rule: "沿用已有账户入口。", rationale: "保持调用一致。",
    sources: [{ kind: "code", reference: "src/service.js", sha256: digest(await files.read("src/service.js")) }],
    confirmed_by: "fixture-reviewer", reviewed_at: "2026-10-13T00:00:00Z",
  })));
  await scanProject(binding);
  const read = files.read.bind(files);
  let mapReading = false, overlapped = false;
  let release!: () => void;
  const knowledgeRead = new Promise<void>(resolve => { release = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  files.read = async (path, maximum) => {
    if (path === `${MAP_DIR}/manifest.json`) {
      mapReading = true;
      await Promise.race([knowledgeRead, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
      mapReading = false;
    }
    if (path.startsWith(".project-dev/knowledge/")) {
      overlapped ||= mapReading;
      release();
    }
    return read(path, maximum);
  };
  t.after(() => { if (timer) clearTimeout(timer); });
  const normal = await provideContext(files, { view: "compact", paths: ["src"] });
  assert.ok(overlapped, "源码等待期间应启动独立的知识读取，不能依次等待");
  assert.equal((normal.knowledge_context as { state: string }).state, "available");
  const excluded = await provideContext(files, { view: "compact", paths: ["node_modules"] });
  assert.equal((excluded.knowledge_context as { state: string }).state, "excluded");

  // compact 的知识故障仍可返回源码入口，完整查询继续显式报错。
  files.read = async (path, maximum) => {
    if (path === ".project-dev/project.yaml") throw new Error("模拟知识配置暂时不可读");
    return read(path, maximum);
  };
  // 未扫描项目的源码分支不读取配置，便于独立覆盖规则检索的故障分支。
  await rm(join(files.root, MAP_DIR, "manifest.json"));
  const degraded = await provideContext(files, { view: "compact", query: "账号" });
  assert.equal((degraded.knowledge_context as { state: string }).state, "unavailable");
  await assert.rejects(provideContext(files, { query: "账号" }), /模拟知识配置暂时不可读/);
});
