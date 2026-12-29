import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { AppError } from "../src/domain/error.js";
import { TaskSchema } from "../src/domain/task.js";
import { assertBaseline, bindTaskBaseline, bindWorktree, type WorktreeBinding } from "../src/git/baseline.js";
import { parseWorktreeProbe, probeWorktree } from "../src/git/worktree-probe.js";
import { bindEnrolledProject, inspectEnrolledProject } from "../src/project-enrollment.js";
import { withSampleGit } from "../src/sample/git-isolation.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

// 每个用例都保留原任务对象，用于检测调用之间错误复用上一次核验的情况。
function taskFor(binding: WorktreeBinding) {
  const now = new Date().toISOString();
  return TaskSchema.parse({
    schema_version: 1, id: "git-probe", revision: 0, repo_identity: binding.repo_identity,
    worktree_path: binding.root, baseline_head: binding.head, baseline_branch: binding.branch, phase: "active",
    requirement: "复核工作树身份", acceptance_criteria: [{ id: "branch", description: "只使用本任务的分支" }],
    created_at: now, updated_at: now,
  });
}

const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;

// 用确定性的输出重现 Git 读取中途切换分支的窗口，不依赖调度器或休眠时间。
test("合并查询不能把两个不同提交拼成当前任务的有效基线", () => {
  const root = resolve("工作树 1"), dir = join(root, ".git");
  const a = "a".repeat(40), b = "b".repeat(40);
  const sample = (check: string, head: string, ref: string, end = "--") =>
    Buffer.from([root, dir, dir, check, head, ref, end, ""].join("\n"));
  assert.equal(parseWorktreeProbe(sample(a, b, "refs/heads/main"), "main"), "changed");
  assert.equal(parseWorktreeProbe(sample(a, b, "HEAD"), null), "changed");
  assert.equal(parseWorktreeProbe(sample(a, a, "refs/tags/t1")), undefined);
  assert.equal(parseWorktreeProbe(sample(a, a, "refs/heads/main", "")), undefined);
  assert.equal(parseWorktreeProbe(sample("abc", "abc", "HEAD")), undefined);
  assert.equal(parseWorktreeProbe(sample(a, a, "refs/heads/name\nextra")), undefined);
  const oid = "a".repeat(64);
  assert.deepEqual(parseWorktreeProbe(sample(oid, oid, "refs/heads/版本/甲")), {
    top: root, common: dir, gitDir: dir, head: oid, branch: "版本/甲",
  });
});

test("同一次提交切换分支与分离头，旧绑定不能放行，新绑定可立即使用", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const original = await bindWorktree(f.path), task = taskFor(original);
  const probe = await probeWorktree(f.path, "main");
  assert.ok(probe && probe.head === original.head && probe.branch === "main");
  await withSampleGit(f.root, async git => {
    await git(f.path, ["switch", "-c", "版本/并行+1"]);
    const alternate = await bindWorktree(f.path);
    assert.equal(alternate.branch, "版本/并行+1");
    assert.equal(alternate.head, original.head);
    await assert.rejects(assertBaseline(original, task), code("BASELINE_BRANCH_CHANGED"));
    assert.deepEqual(await bindTaskBaseline(f.path, taskFor(alternate)), alternate);
    await git(f.path, ["switch", "--detach", f.head]);
    const detached = await bindWorktree(f.path);
    assert.equal(detached.branch, null);
    await assert.rejects(assertBaseline(original, task), code("BASELINE_BRANCH_CHANGED"));
    await assertBaseline(detached, taskFor(detached));
    await git(f.path, ["switch", "main"]);
    await assertBaseline(original, task);
    await assert.rejects(assertBaseline(detached, taskFor(detached)), code("BASELINE_BRANCH_CHANGED"));
  });
});

// 工作文件不可改变修订表达式的含义。合法但存在歧义的分支名须交还 Git 的原有校验。
test("同名文件、标签和少见分支名称降级后仍可正常核验，非分支引用不能冒充分离头", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const original = await bindWorktree(f.path);
  await writeFile(join(f.path, "HEAD"), "仅为工作区文件");
  assert.deepEqual(await bindWorktree(f.path), original);
  await withSampleGit(f.root, async git => {
    // 新 Git 不再允许用 tag 命令创建 HEAD；以完整引用路径还原已有同名标签的真实仓库。
    await git(f.path, ["update-ref", "refs/tags/HEAD", f.head]);
    assert.deepEqual(await bindWorktree(f.path), original);
    await assertBaseline(original, taskFor(original));
    await git(f.path, ["update-ref", "-d", "refs/tags/HEAD"]);
    await git(f.path, ["switch", "-c", "release/v1@qa"]);
    const unusual = await bindWorktree(f.path);
    assert.equal(unusual.branch, "release/v1@qa");
    await assertBaseline(unusual, taskFor(unusual));
    await git(f.path, ["tag", "only-tag", f.head]);
    await git(f.path, ["symbolic-ref", "HEAD", "refs/tags/only-tag"]);
    await assert.rejects(bindWorktree(f.path), code("GIT_OUTPUT_INVALID"));
  });
});

test("双工作树共享仓库身份，私有元数据、路径和任务授权仍分离", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const linked = join(f.root, "UI 工作树");
  await withSampleGit(f.root, git => git(f.path, ["worktree", "add", "--detach", linked, f.head]));
  const [a,b] = await Promise.all([inspectEnrolledProject(f.path), inspectEnrolledProject(linked)]);
  assert.equal(a.entry.repo_identity, b.entry.repo_identity);
  assert.notEqual(a.entry.git_dir, b.entry.git_dir);
  assert.deepEqual(await bindEnrolledProject(b.entry, linked), b.binding);
  assert.deepEqual(Object.keys(b.binding).sort(), ["branch","head","repo_identity","root"]);
  await assert.rejects(bindTaskBaseline(linked, taskFor(a.binding)), code("TASK_BINDING_MISMATCH"));
  await assert.rejects(bindEnrolledProject({ ...b.entry, git_dir: a.entry.git_dir }, linked), code("WORKSPACE_CHANGED"));
  // 模拟指针遭替换，不能直接将主仓元数据当作工作树登记。
  await writeFile(join(linked, ".git"), "gitdir: " + a.entry.git_dir + "\n");
  await assert.rejects(bindEnrolledProject(b.entry, linked));
  await assertBaseline(a.binding, taskFor(a.binding));
});

// HEAD 可能借 refs/heads/HEAD 解析到旧任务分支，尤其是新分支尚无提交时。
// Git 返回的符号全名不能直接代表工作树的 HEAD，入口与最终写前检查都要核对。
test("未提交的新分支与 HEAD 同名引用共存，旧分支任务不能误获写入授权", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const initial = await bindWorktree(f.path), task = taskFor(initial);
  await withSampleGit(f.root, async git => {
    await git(f.path, ["symbolic-ref", "refs/heads/HEAD", "refs/heads/main"]);
    await git(f.path, ["symbolic-ref", "HEAD", "refs/heads/next"]);
    assert.equal(await git(f.path, ["symbolic-ref", "HEAD"]), "refs/heads/next");
    assert.equal((await bindWorktree(f.path)).branch, "next");
    await assert.rejects(assertBaseline(initial, task), code("BASELINE_BRANCH_CHANGED"));
    await git(f.path, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await assertBaseline(initial, task);
  });
});
