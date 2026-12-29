import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { bindWorktree } from "../src/git/index.js";
import { TaskService } from "../src/task-service.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { validationGuidance } from "../src/quality/validation-guidance.js";
import { compactReview } from "../src/tools/task-review.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";

test("不同验证状态不再统一建议运行所有检查", () => {
  const cases = [
    ["plan_stale", "repair_validation_plan"], ["unfinished", "recover_interrupted_validation"],
    ["failed", "inspect_validation_result"], ["timed_out", "inspect_validation_result"],
    ["start_failed", "inspect_validation_result"], ["cancelled", "inspect_validation_result"],
    ["stale", "inspect_stale_validation"], ["not_run", "run_validation"],
  ] as const;
  for (const [state, action] of cases) {
    // 一项已通过的检查不应因为另一项失败而出现在补跑清单里。
    const input = { state: "pending" as const, required: true, plan_version: "v", truncated: false, limitation: "",
      checks: [{id:"done",state:"passed" as const,description:"已验证",acceptance_ids:["a"]},
        {id:"todo",state,description:"待验证",acceptance_ids:["b"]}] };
    const result = validationGuidance(input);
    assert.equal(result.action, action);
    const active = validationGuidance({...input,active_check_id:"other"});
    assert.equal(active.action,"inspect_running_validation");
    assert.equal(active.details?.check_id,"other");
    assert.equal(result.tool === "terminal", state === "not_run");
    assert.equal(JSON.stringify(result).includes("done"), false);
    assert.equal(validationGuidance({...input, truncated:true}).action, "inspect_validation_history");
    assert.notEqual(validationGuidance({...input, run_limit_reached:true}).tool, "terminal");
  }
});

test("命令通过后再改代码只提示核对快照，新运行和新修订解除重复提示，续接保持轻量", async t => {
  const f = await createGitFixture(); t.after(f.cleanup);
  const binding = await bindWorktree(f.path), service = new TaskService(binding);
  const opened = await service.open(await withImplementationBasis(f.path, {
    requirement: "检查认证入口的修改", acceptance_criteria: [{id:"auth",description:"验证认证模块"}],
  }));
  const task = opened.data as { id: string; revision: number };
  const check = async () => compactReview(await service.check({task_id:task.id})).data as any;
  const resume = await service.check({task_id:task.id,mode:"resume"});
  assert.equal((resume.data as any).quality_checked, false);
  assert.equal((resume.data as any).quality, undefined);
  const run = await runValidation(binding,task.id,"project-tests");
  assert.equal(run.data.state,"passed");
  await writeFile(join(f.path,"src/other.js"),"// 验证结束后的新改动\n");
  const first = await check(), second = await check();
  assert.equal(first.quality.execution.checks[0].stale_reason,"snapshot_changed");
  assert.equal(first.quality.acceptance_coverage.gaps[0].state,"stale");
  assert.ok(first.recovery_actions.some((a:any) => a.action === "inspect_stale_validation" && a.details.run_id === run.data.id));
  assert.equal(second.retry_state.repeated,true);
  const saved = await service.update({task_id:task.id,expected_revision:task.revision,change_items:[
    {id:"item",target_path:"src/other.js",action:"modify",requirement:"认证入口",rationale:"记录本次修改",
      sources:[{kind:"code",reference:"src/auth.js"}]},
  ]});
  assert.equal(saved.outcome,"ok",JSON.stringify(saved.diagnostics));
  assert.equal((await check()).retry_state.repeated,false);
  for (let i=0;i<2;i++) {
    const latest = await runValidation(binding, task.id, "project-tests");
    const after = await check();
    assert.equal(after.quality.execution.checks[0].run_id,latest.data.id);
    assert.equal(after.quality.execution.state,"checked");
    assert.equal(after.retry_state.repeated,false);
    assert.equal((await check()).retry_state.repeated,true);
  }
});
