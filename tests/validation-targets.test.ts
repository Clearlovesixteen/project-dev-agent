import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TaskService } from "../src/task-service.js";
import { bindWorktree } from "../src/git/baseline.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { TaskSchema } from "../src/domain/task.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";

const request = {
  requirement: "分别验证客户端与接口",
  acceptance_criteria: [{ id: "behavior", description: "两项检查都通过" }],
};
const check = (id: string) => ({
  id,
  description: "独立运行检查",
  command: "node",
  args: ["--version"],
  cwd: ".",
  acceptance_ids: ["behavior"],
});

test("子包接管同名脚本后旧验证计划失效", async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  const b = await bindWorktree(f.path),
    s = new TaskService(b);
  await mkdir(join(f.path, "frontend"));
  const manifest = JSON.stringify({ scripts: { verify: "node --version" } });
  await writeFile(join(f.path, "package.json"), manifest);
  const item = { ...check("web"), command: "npm", args: ["run", "verify"], cwd: "frontend" };
  const task = TaskSchema.parse((await s.open({ ...request, validation_plan: { checks: [item] } })).data);
  assert.equal((await runValidation(b, task.id, "web")).data.state, "passed");
  await writeFile(join(f.path, "frontend/package.json"), manifest);
  await assert.rejects(runValidation(b, task.id, "web"), { code: "VALIDATION_PLAN_STALE" });
});

test("同一代码快照下只更新 UI 命令仍保留 API 的成功收据", async (t) => {
  const f = await createGitFixture();
  t.after(f.cleanup);
  const b = await bindWorktree(f.path),
    s = new TaskService(b),
    ui = check("ui"),
    api = check("api");
  const task = TaskSchema.parse((await s.open({ ...request, validation_plan: { checks: [ui, api] } })).data);
  for (const c of [ui, api]) assert.equal((await runValidation(b, task.id, c.id)).data.state, "passed");
  assert.equal(
    (
      await s.update({
        task_id: task.id,
        expected_revision: task.revision,
        validation_plan: { checks: [{ ...ui, args: ["-v"] }, api] },
      })
    ).outcome,
    "ok",
  );
  const result = (await s.check({})).data as {
    quality: { execution: { checks: { id: string; state: string }[] } };
  };
  assert.deepEqual(
    result.quality.execution.checks.map((c) => c.state),
    ["not_run", "passed"],
  );
});
