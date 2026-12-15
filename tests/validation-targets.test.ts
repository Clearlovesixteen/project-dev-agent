import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TaskService } from "../src/task-service.js";
import { bindWorktree } from "../src/git/baseline.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { validationReview } from "../src/quality/validation-review.js";
import { recordValidationPlan } from "../src/quality/validation-plan.js";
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

test("只补业务绑定复用真实命令记录，描述、需求和快照变化均不能借用", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const binding = await bindWorktree(f.path), service = new TaskService(binding);
  const task = TaskSchema.parse((await service.open({ ...request, validation_plan: { checks: ["test", "build", "batch", "ui"].map(check) } })).data);
  const prior = task.validation_plans![0]!;
  for (const item of prior.plan.checks) assert.equal((await runValidation(binding, task.id, item.id)).data.state, "passed");
  const snapshot = ((await service.check({})).data as { review_snapshot: string }).review_snapshot;
  const linked = { ...task.acceptance_criteria[0]!, business_check: { model_id: "orders", rule_id: "edit",
    rule_fingerprint: "a".repeat(64), scenario_id: "scenario-" + "a".repeat(24) } };
  const plan = await recordValidationPlan(binding, prior.plan, [linked], prior);
  const rebound = { ...task, validation_plans: [prior, plan], acceptance_criteria: [linked] };
  const current = await validationReview(binding, rebound, snapshot, []);
  assert.equal(current.state, "checked");
  assert.ok(current.checks.every(item => item.business_binding_changed && item.source_plan_version === prior.version));
  assert.ok((await validationReview(binding, rebound, "b".repeat(64), [])).checks.every(c => c.state === "stale"));
  const renamed = { ...linked, description: "新的验收条件" };
  const changed = await recordValidationPlan(binding, plan.plan, [renamed], plan);
  assert.ok((await validationReview(binding, { ...rebound, acceptance_criteria: [renamed], validation_plans: [prior, changed] }, snapshot, []))
    .checks.every(item => item.state === "not_run"));
  assert.notEqual((await recordValidationPlan(binding, plan.plan, [{ ...linked, requirement_check: { id: "new" } }], plan)).version, plan.version);
});
