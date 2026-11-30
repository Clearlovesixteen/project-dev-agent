import assert from "node:assert/strict";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { bindWorktree } from "../src/git/index.js";
import { collectSourceStamp } from "../src/project-knowledge/source-stamp.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

test("same HEAD with different dirty content receives different source stamps", async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), first = await collectSourceStamp(binding);
  await appendFile(`${fixture.path}/src/index.ts`, "\n// dirty one\n");
  const second = await collectSourceStamp(binding);
  assert.equal(first.head, second.head);
  assert.notEqual(first.stamp_id, second.stamp_id);
  assert.ok(second.entries.some((entry) => entry.path === "src/index.ts" && entry.kind === "file"));
});

test("new, deleted, untracked and renamed paths are included without reading excluded directories", async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path);
  await writeFile(`${fixture.path}/new-local.txt`, "new");
  await rm(`${fixture.path}/src/system.js`);
  const stamp = await collectSourceStamp(binding);
  assert.equal(stamp.entries.find((entry) => entry.path === "new-local.txt")?.kind, "file");
  assert.equal(stamp.entries.find((entry) => entry.path === "src/system.js")?.kind, "missing");
  assert.equal(stamp.entries.some((entry) => entry.path.split("/").includes("node_modules") || entry.path.split("/").includes(".git")), false);
  assert.ok(stamp.status.untracked >= 1 && stamp.status.deleted >= 1);
});

test("unchanged capture is stable and records configuration fingerprints", async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), first = await collectSourceStamp(binding), second = await collectSourceStamp(binding);
  assert.equal(first.stamp_id, second.stamp_id);
  assert.ok(first.configuration.some((entry) => entry.path.endsWith("package.json")));
});

test("按路径核对模型时可以额外纳入配置和依赖声明", async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  await writeFile(`${fixture.path}/package.json`, '{"dependencies":{"react":"19"}}');
  const binding = await bindWorktree(fixture.path), stamp = await collectSourceStamp(binding, { paths: ["src/index.ts"], includeConfiguration: true });
  assert.ok(stamp.entries.some((entry) => entry.path === "src/index.ts"));
  assert.ok(stamp.configuration.some((entry) => entry.path === "package.json"));
});

test("a file changed during analysis returns VIEW_CHANGED", async (t) => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path);
  await assert.rejects(collectSourceStamp(binding, { onCaptured: () => appendFile(`${fixture.path}/src/index.ts`, "\n// changed while reading\n") }), (error: unknown) => error instanceof Error && "code" in error && error.code === "VIEW_CHANGED");
});

// 两次指纹读取期间新增的配置不在初始范围内，必须重新发现，不能发布遗漏依赖的视图。
test("局部模型校验期间新增依赖声明时要求重新读取", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path);
  await assert.rejects(collectSourceStamp(binding, {
    paths: ["src/service.js"], includeConfiguration: true,
    onCaptured: async () => {
      await mkdir(`${fixture.path}/new-package`);
      await writeFile(`${fixture.path}/new-package/package.json`, '{"dependencies":{"new-library":"1.0.0"}}');
    },
  }), (error: unknown) => error instanceof Error && "code" in error && error.code === "VIEW_CHANGED");
});

// 并行读取不能让较晚完成的文件抢占前序文件的容量，临界来源仍须保留确定的部分覆盖。
test("源码指纹在总量上限附近按路径稳定截断，不把超额来源当成有效证据", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  await mkdir(`${fixture.path}/large-sources`);
  const contents = Buffer.alloc(8 * 1024 * 1024, 97);
  const paths = [];
  for (let index = 0; index < 17; index++) {
    const path = `large-sources/${String(index).padStart(2, "0")}.txt`;
    await writeFile(`${fixture.path}/${path}`, contents);
    paths.push(path);
  }
  const binding = await bindWorktree(fixture.path);
  const first = await collectSourceStamp(binding, { paths });
  const second = await collectSourceStamp(binding, { paths });
  assert.equal(first.stamp_id, second.stamp_id);
  assert.equal(first.coverage.complete, false);
  assert.equal(first.coverage.read, 16);
  assert.equal(first.coverage.unreadable, 1);
  assert.ok(first.coverage.bytes <= 128 * 1024 * 1024 + 64 * 1024);
  assert.deepEqual(first.entries.slice(0, 16).map(entry => entry.kind), Array(16).fill("file"));
  assert.equal(first.entries[16]!.kind, "unreadable");
  assert.equal(first.entries[16]!.sha256, null);
});
