import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { TaskService } from "../src/task-service.js";
import { TaskSchema } from "../src/domain/task.js";
import { TaskStore } from "../src/storage/task-store.js";
import { bindWorktree } from "../src/git/baseline.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
const base = {
  requirement: "为采购申请实现同步",
  acceptance_criteria: [{ id: "sync", description: "完成的采购申请可同步" }],
};

test("需求组可以作为第一个模块在冷进程导入", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    "await import(" +
      JSON.stringify(new URL("../src/coordination/requirement-groups.js", import.meta.url).href) +
      ")",
  ]);
});

test("分离 HEAD 的任务热查询只需读取索引指向的任务", async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  execFileSync("git", ["switch", "--quiet", "--detach"], { cwd: f.path });
  const b = await bindWorktree(f.path),
    store = new TaskStore(b.root);
  const task = TaskSchema.parse((await new TaskService(b).open(base)).data);
  const reader = store as unknown as { readTask: (path: string) => Promise<unknown> };
  const previous = reader.readTask.bind(store);
  const reads = t.mock.method(reader, "readTask", previous);
  assert.equal((await store.active(null))?.id, task.id);
  assert.equal(reads.mock.callCount(), 1);
  const index = JSON.parse(await readFile(join(b.root, ".project-dev/local/tasks/.active-index.json"), "utf8"));
  assert.equal(index.branches[""], task.id);
});

test("同一份来源并发预留，子任务独立验收并沿用文档明示需求编号", async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  await writeFile(join(f.path, "purchase.md"), "# 采购申请\n需求编号: PUR-410\n");
  execFileSync("git", ["add", "purchase.md"], { cwd: f.path });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "spec"], {
    cwd: f.path,
  });
  const roots = [
    f.path,
    ...["api", "review"].map((name) => {
      const root = join(f.root, name);
      execFileSync("git", ["worktree", "add", "-qb", name, root, "HEAD"], { cwd: f.path });
      return root;
    }),
  ];
  const services = await Promise.all(roots.map(async (root) => new TaskService(await bindWorktree(root))));
  const source = { id: "doc", kind: "document", path: "purchase.md", quote: "需求编号: PUR-410" };
  const original = TaskStore.prototype.create;
  let count = 0;
  let release!: () => void;
  const both = new Promise<void>((r) => {
    release = r;
  });
  // 固定两个独立工作树的交错顺序，不替换文件读写及互斥实现。
  t.mock.method(
    TaskStore.prototype,
    "create",
    async function (this: TaskStore, task: Parameters<TaskStore["create"]>[0]) {
      if (++count === 2) release();
      await both;
      return original.call(this, task);
    },
  );
  const request = { ...base, requirement_sources: [source] };
  const tasks = await Promise.all(
    services
      .slice(0, 2)
      .map(async (s, i) =>
        TaskSchema.parse(
          (
            await s.open({
              ...request,
              requirement_role: i ? "api" : "ui",
              acceptance_criteria: [{ id: i ? "api" : "ui", description: i ? "接口拒绝重复" : "页面展示状态" }],
            })
          ).data,
        ),
      ),
  );
  assert.equal(tasks[0]!.requirement_group_id, tasks[1]!.requirement_group_id);
  const third = TaskSchema.parse((await services[2]!.open(request)).data);
  assert.equal(third.requirement_group_id, tasks[0]!.requirement_group_id);
});

test("需求编号相同但文档标明不同交付版本时保持独立，正文修订可复用原组", async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  const make = (name: string) => {
    const root = join(f.root, name);
    execFileSync("git", ["worktree", "add", "-qb", name, root, "HEAD"], { cwd: f.path });
    return root;
  };
  const roots = [f.path, make("second"), make("third")],
    groups: string[] = [];
  for (const [n, root] of roots.entries()) {
    await writeFile(
      join(root, "purchase.md"),
      "需求编号: PUR-991\n发布版本: " + (n === 1 ? "winter" : "fall") + "\n第 " + n + " 次说明。\n",
    );
    const service = new TaskService(await bindWorktree(root));
    const result = await service.open({
      ...base,
      requirement_sources: [{ id: "spec", kind: "document", path: "purchase.md", quote: "需求编号: PUR-991" }],
    });
    groups.push(TaskSchema.parse(result.data).requirement_group_id!);
  }
  assert.notEqual(groups[0], groups[1]);
  assert.equal(groups[0], groups[2]);
});
