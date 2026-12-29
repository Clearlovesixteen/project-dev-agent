import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { provideContext } from "../src/context/provider.js";
import { TaskSchema } from "../src/domain/task.js";
import { bindWorktree } from "../src/git/index.js";
import { withSampleGit } from "../src/sample/git-isolation.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { TaskService } from "../src/task-service.js";
import { scanProject } from "../src/understanding/scan.js";
import { interactionStorage } from "../src/workflow/interaction.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";

const source = "src/service.js";
const request = { view: "compact", paths: [source], query: "account" };

// 在真正读取来源时更新 HEAD。即使正文完全相同，也不能复用查询入口时看到的提交。
test("查询过程中出现新提交，返回前仍能发现结构索引过期", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root);
  await scanProject(binding);
  assert.equal((await provideContext(files, request)).state, "indexed");
  const read = files.read.bind(files);
  await withSampleGit(fixture.root, async git => {
    let committed = false;
    files.read = async (path, maximum) => {
      const text = await read(path, maximum);
      if (path === source && !committed) {
        await git(binding.root, ["commit", "--allow-empty", "-m", "提交变化，保留所有源码"]);
        committed = true;
      }
      return text;
    };
    const current = await provideContext(files, request);
    assert.ok(committed);
    assert.equal(current.state, "needs_rescan");
    await scanProject(await bindWorktree(fixture.path));
    assert.equal((await provideContext(files, request)).state, "indexed");
  });
});

// 相同提交上的两个工作树可以有不同的本地编辑。配置收紧以后，已命中过的文件也必须停止读取。
test("同一 HEAD 的工作树并发查询不串用来源，排除配置变更立即生效", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const other = join(fixture.root, "并行版本");
  await withSampleGit(fixture.root, git => git(fixture.path, ["worktree", "add", "--detach", other, "HEAD"]));
  const [a, b] = await Promise.all([bindWorktree(fixture.path), bindWorktree(other)]);
  assert.equal(a.head, b.head);
  assert.equal(a.repo_identity, b.repo_identity);
  await Promise.all([scanProject(a), scanProject(b)]);
  const left = new ProjectFiles(a.root), right = new ProjectFiles(b.root);
  const initial = await provideContext(left, request);
  const text = await right.read(source);
  await writeFile(join(b.root, source), text + "\n// 仅第二棵工作树中的修改。\n");
  const [first, second] = await Promise.all([provideContext(left, request), provideContext(right, request)]);
  assert.deepEqual(first, initial);
  assert.equal(first.state, "indexed");
  assert.equal(second.state, "needs_rescan");
  await writeFile(join(b.root, source), text);
  assert.equal((await provideContext(right, request)).state, "indexed");

  const read = right.read.bind(right), reads: string[] = [];
  right.read = (path, maximum) => { reads.push(path); return read(path, maximum); };
  await right.create(".project-dev/project.yaml", "schema_version: 1\nexclude_paths: [src]\n");
  const excluded = await provideContext(right, request);
  assert.equal(excluded.state, "paths_excluded");
  assert.deepEqual(excluded.files, []);
  assert.ok(!reads.includes(source));
  assert.deepEqual(await provideContext(left, request), initial);
});

// 分支名和会话都属于任务视图的身份边界。切换时保留普通只读查询，但不暴露另一份任务的计划。
test("同一提交切分支或切会话仍能读源码，任务位置需重新核对当前身份", async t => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), files = new ProjectFiles(binding.root);
  await scanProject(binding);
  const owner = { session_id: "context-owner" };
  const input = await withImplementationBasis(binding.root, {
    requirement: "核对账户服务的现有规则", acceptance_criteria: [{ id: "account", description: "核对账户服务行为" }],
  });
  const task = TaskSchema.parse((await interactionStorage.run(owner, () => new TaskService(binding).open(input))).data);
  const query = async (actor = owner) => {
    const result = await interactionStorage.run(actor, () => provideContext(files, { ...request, task_id: task.id }));
    assert.equal(result.state, "indexed");
    assert.ok(result.files.some((item: { path: string }) => item.path === source));
    assert.ok("implementation_view_v1" in result && result.implementation_view_v1);
    return result.implementation_view_v1.gaps;
  };
  const initial = await query();
  assert.ok(initial.includes("business_plan_missing"));
  assert.ok((await query({ session_id: "another-context" })).includes("TASK_SESSION_MISMATCH"));
  await withSampleGit(fixture.root, async git => {
    await git(binding.root, ["switch", "-c", "another-version"]);
    assert.equal((await bindWorktree(binding.root)).head, binding.head);
    assert.ok((await query()).includes("BASELINE_BRANCH_CHANGED"));
    await git(binding.root, ["switch", binding.branch!]);
    assert.deepEqual(await query(), initial);
  });
});

// 只跳过明确无归档需求的详情和历史。资料过期的开发查询必须处理，以免误用先前的就绪凭据。
test("归档前筛选仅略过只读详情和历史，保留过期查询和已有开发流程", async () => {
  const { needsParticipation } = await import("../src/workflow/participation.js");
  for (const context_query_kind of ["code_locations", "model_details"]) {
    assert.equal(needsParticipation("project_context", { context_query_kind }), false);
  }
  assert.equal(needsParticipation("project_context", { state: "needs_rescan", context_query_kind: "implementation" }), true);
  assert.equal(needsParticipation("project_context", { state: "paths_excluded" }), true);
  assert.equal(needsParticipation("task_check", { phase: "closed" }), false);
  assert.equal(needsParticipation("task_check", { phase: "active" }), true);
  assert.equal(needsParticipation("task_open", { phase: "active" }), true);
  assert.equal(needsParticipation("task_update", { phase: "closed" }), true);
  assert.equal(needsParticipation("project_scan", {}), false);
});
