import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { provideContext } from "../src/context/provider.js";
import { bindWorktree } from "../src/git/index.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { verifiedJson } from "../src/storage/validated-json.js";
import { MAP_DIR } from "../src/understanding/contracts.js";
import { scanProject } from "../src/understanding/scan.js";
import { mapFiles } from "../src/understanding/store.js";
import { lexicalProvider, queryRanking } from "../src/understanding/retrieval.js";
import { inputExamples, inputFieldIssues } from "../src/tools/task-input-diagnostics.js";
import { WireBasis } from "../src/quality/basis-contracts.js";
import { DiagnosticWriter, observeTool } from "../src/observability/writer.js";
import { inputDiagnosticContext } from "../src/observability/tool-context.js";
import { collectTimings, timed } from "../src/observability/timings.js";
import { PhaseTimings } from "../src/observability/diagnostic-context.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

test("结构缓存按工作树分区，调用方不能污染结果，超额或无效数据不进入缓存", () => {
  let count = 0;
  const decode = verifiedJson(8, raw => { count++; return z.array(z.number()).parse(JSON.parse(raw)); });
  decode("tree-1", "[1]")[0] = -1;
  assert.deepEqual(decode("tree-1", "[1]"), [1]);
  assert.equal(count, 1);
  decode("tree-2", "[1]"); decode("tree-1", "[2]");
  decode("tree-1", "[1]"); // 超预算后淘汰最早条目。
  assert.equal(count, 4);
  for (let i = 0; i < 2; i++) {
    assert.throws(() => decode("tree-1", "{}"));
    decode("tree-1", "[1,2,3,4,5]");
  }
  assert.equal(count, 8);
});

test("按请求合并分词与并行加载保持排序和分数，热缓存仍校验磁盘分块", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root);
  const map = await scanProject(binding), entries = await mapFiles(files);
  assert.ok(entries.length > 0);
  for (const query of ["account", "SKU_编码 OrderDraft", "用户", ""]) {
    const ranker = queryRanking(query);
    for (const entry of entries) assert.deepEqual(ranker.rank(entry, query), lexicalProvider.rank(entry, query));
  }
  const phases: z.infer<typeof PhaseTimings> = {};
  const data = await collectTimings(phases, () => provideContext(files, { view: "compact", paths: ["src/service.js"], query: "account" }));
  assert.equal(data.state, "indexed");
  for (const phase of ["knowledge", "index", "candidates", "sources"]) assert.ok(Object.hasOwn(phases, phase), phase);
  const original = entries[0]!.path;
  entries[0]!.path = "bad";
  assert.equal((await mapFiles(files))[0]!.path, original);
  await writeFile(join(binding.root, MAP_DIR, "chunks", map.chunks[0] + ".json"), "[]");
  await assert.rejects(mapFiles(files), { code: "PROJECT_MAP_CORRUPT" });
});

test("多个错误引用不淹没后续决策或验收错误，分组示例不回显正文", () => {
  const schema = z.object({ implementation_basis: WireBasis, paths: z.array(z.string()) });
  const raw = { implementation_basis: { references: Array.from({ length: 10 }, () =>
    ({ path: "secret-path", reason: "secret-text" })) } };
  const parsed = schema.safeParse(raw);
  assert.equal(parsed.success, false);
  const issues = inputFieldIssues(parsed.error, raw, schema);
  assert.equal(issues.length, 12);
  assert.ok(issues.some(i => i.field === "implementation_basis.decisions"));
  assert.ok(issues.some(i => i.field === "paths"));
  const receipt = inputExamples(issues, parsed.error.issues.length);
  assert.equal(receipt.omitted_issues, parsed.error.issues.length - 12);
  assert.ok(Array.isArray(receipt.examples?.find(row => row.field.endsWith("decisions"))?.shape));
  assert.ok(receipt.examples?.find(row => row.field.startsWith("implementation_basis.references[")));
  assert.doesNotMatch(JSON.stringify({ issues, receipt }), /secret-/);
});

test("并行查询与续作的阶段耗时隔离，失败阶段也可定位且不允许附带正文", async t => {
  const home = await mkdtemp(join(tmpdir(), "pda-timings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const writer = new DiagnosticWriter(home);
  const observed = await Promise.all([
    observeTool(writer, "task_check", undefined, async () => {
      await timed("snapshot", async () => new Promise(resolve => setTimeout(resolve, 5)));
      return { outcome: "ok", data: { mode: "resume" } };
    }, "mcp", { context: inputDiagnosticContext("task_check", { mode: "resume" }) },
    () => timed("participation", async () => undefined)),
    observeTool(writer, "project_context", undefined, async () => {
      await assert.rejects(timed("sources", async () => { throw new Error("secret-body"); }));
      return { outcome: "error" };
    }),
  ]);
  assert.equal(observed[0].data.mode, "resume");
  const events = (await writer.read()).events.filter(event => event.event_name === "tool.finished");
  assert.equal(events.length, 2);
  const resume = events.find(event => event.attributes.tool === "task_check")?.context;
  assert.equal(resume?.check_mode, "resume");
  assert.deepEqual(Object.keys(resume.timings_ms!).sort(), ["handler", "participation", "snapshot"]);
  const lookup = events.find(event => event.attributes.tool === "project_context")?.context;
  assert.deepEqual(Object.keys(lookup!.timings_ms!).sort(), ["handler", "sources"]);
  assert.equal(PhaseTimings.safeParse({ sources: 1, command: "secret-body" }).success, false);
  assert.doesNotMatch(JSON.stringify(events), /secret-body/);
});
