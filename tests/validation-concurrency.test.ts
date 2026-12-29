import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bindWorktree } from "../src/git/index.js";
import { TaskService } from "../src/task-service.js";
import { TaskStore } from "../src/storage/task-store.js";
import { TaskSchema } from "../src/domain/task.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { validationReview } from "../src/quality/validation-review.js";
import { reviewSnapshot } from "../src/git/review-snapshot.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { validationRuns } from "../src/quality/validation-store.js";
import { createGitFixture, fixtureProcessEnvironment } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";

// 真实子进程用 Git 已忽略的标记握手，避免把机器负载、调度时序当作业务结果。
const blocking = `
  const fs = require("node:fs"), flag = ".project-dev/local/observed-run";
  fs.appendFileSync(flag, "x");
  const timer = setInterval(() => { if (fs.existsSync(flag + ".end")) clearInterval(timer); }, 10);
`;
const check = (id: string, args = ["-e", "void 0"]) => ({
  id, description: "执行已登记检查", command: "node", args, timeout_ms: 20000, acceptance_ids: ["result"],
});
async function setup(t: TestContext, checks: object[], init?: (root: string) => Promise<void>) {
  const f = await createGitFixture(); t.after(f.cleanup);
  const binding = await bindWorktree(f.path), service = new TaskService(binding);
  await init?.(f.path);
  const input = await withImplementationBasis(f.path, { requirement: "核验本轮检查的执行结果",
    acceptance_criteria: [{ id: "result", description: "检查成功且证据真实" }] });
  const opened = await service.open({ ...input, validation_plan: { checks } });
  assert.equal(opened.outcome, "ok", opened.code);
  const task = TaskSchema.parse(opened.data);
  return { root: f.path, binding, service, task, run: (id: string) => runValidation(binding, task.id, id),
    marker: join(f.path, ".project-dev/local/observed-run") };
}
async function waitFor(marker: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    try { return await readFile(marker, "utf8"); } catch { await delay(20); }
  }
  throw new Error("未观测到计划中的检查启动");
}

test("A 运行时新增 B，A 单项依据未变，保留原始执行版本并只要求补跑 B", async t => {
  const a = check("a", ["-e", blocking]);
  const { run, marker, service, task } = await setup(t, [a]);
  const first = run("a");
  try {
    await waitFor(marker);
    const receipt = await service.update({ task_id: task.id, expected_revision: task.revision,
      validation_plan: { checks: [a, check("b")] } });
    assert.equal(receipt.outcome, "ok", receipt.code);
  } finally { await writeFile(marker + ".end", "ok"); }
  const { data } = await first;
  assert.equal(data.state, "passed");
  assert.equal(data.plan_version, task.validation_plans![0]!.version);
  assert.equal(data.stale_reason, undefined);
  const report = (await service.check({})).data as any;
  assert.deepEqual(report.quality.execution.checks.map((item: any) => item.state), ["passed", "not_run"]);
  assert.equal(report.quality.execution.checks[0].execution_reused, true);
  await run("b");
  assert.equal(((await service.check({})).data as any).quality.execution.state, "checked");
});

test("并发竞争只有一个 A 启动，声明共享资源的 B 等待，互不依赖的 C 可以并行", async t => {
  const shared = { exclusive_resources: ["test-db"] };
  const { run, marker, root, task } = await setup(t, [
    { ...check("a", ["-e", blocking]), ...shared }, { ...check("b"), ...shared }, check("c"),
  ]);
  const jobs = [run("a"), run("a")].map(job => job.catch((error: any) => error));
  try {
    assert.equal(await waitFor(marker), "x");
    const duplicate = await Promise.race(jobs);
    assert.equal(duplicate.code, "VALIDATION_IN_PROGRESS");
    assert.equal(duplicate.data.reason, "same_check");
    // 跨进程重试也只能得到原运行身份，不能把它标成已完成。
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [cli, "validation", "run", "--project", root,
      "--task-id", task.id, "--check-id", "a"], { env: fixtureProcessEnvironment(join(root, ".project-dev/local")) }),
      (error: any) => {
        const receipt = JSON.parse(error.stdout);
        assert.equal(receipt.outcome, "incomplete");
        assert.equal(receipt.code, "VALIDATION_IN_PROGRESS");
        assert.equal(receipt.data.run_id, duplicate.data.run_id);
        assert.equal(receipt.data.retry_same_input, false);
        return true;
      });
    await assert.rejects(run("b"), { code: "VALIDATION_IN_PROGRESS", message: /共用资源/ });
    assert.equal((await run("c")).data.state, "passed");
    assert.equal(await readFile(marker, "utf8"), "x");
  } finally { await writeFile(marker + ".end", "ok"); }
  assert.deepEqual((await Promise.all(jobs)).map(item => item.code).sort(), ["VALIDATION_IN_PROGRESS", "VALIDATION_PASSED"]);
  assert.equal((await run("b")).data.state, "passed");
  assert.equal((await validationRuns(new ProjectFiles(root), task.id)).runs.length, 3);
});

test("单文件语法只复用实际输入相同的成功，改动目标、更近的包声明或显式配置会失效", async t => {
  const syntax = { ...check("syntax", ["--check", "--", "./src/auth.js"]), source_paths: ["src/store.js"] };
  const { root, binding, task, run, service } = await setup(t, [syntax]);
  const first = await run("syntax");
  assert.equal(first.data.state, "passed");
  assert.ok(first.data.syntax_input);
  const state = async () => ((await service.check({})).data as any).quality.execution.checks[0].state;
  await writeFile(join(root,"notes.md"), "无关说明");
  await writeFile(join(root,"artifacts.json"), "{}");
  assert.equal(await state(), "passed");
  const snapshot = (await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline)).hash;
  assert.notEqual(first.data.start_snapshot, snapshot);
  // task_update 引用成功记录也要沿用同一判定，避免校验通过却无法登记证据。
  const record = { task_id: task.id, expected_revision: task.revision, review_snapshot: snapshot,
    validations: [{ id: "reuse", run_id: first.data.id, description: "原语法检查", outcome: "passed",
      evidence: [{ kind: "test", reference: first.data.id, summary: "命令真实通过" }] }] };
  const received = await service.update(record);
  assert.equal(received.outcome, "ok", received.code);
  const strict = { ...task, strict_acceptance_fingerprint: "c".repeat(64) };
  assert.equal((await validationReview(binding, strict, snapshot, [])).checks[0]!.state, "stale");
  const target = join(root,"src/auth.js"), initial = await readFile(target);
  await writeFile(target, "// 修改语法检查对象\n");
  assert.equal(await state(), "stale");
  await writeFile(target, initial);
  assert.equal(await state(), "passed");
  await writeFile(join(root,"src/package.json"), '{"type":"commonjs"}');
  assert.equal(await state(), "stale");
  await writeFile(join(root,"src/store.js"), "// 修改显式声明的依赖\n");
  assert.equal(await state(), "plan_stale");
});

test("任意脚本生成的 JSON 不能仅凭后缀排除；过期阶段及原因保留在本机回执", async t => {
  const { run } = await setup(t, [check("script", ["-e", "require('fs').writeFileSync('inputs.json','{}')"])]);
  const { data } = await run("script");
  assert.equal(data.state, "stale");
  const saved = JSON.parse(await readFile(data.log_reference, "utf8"));
  assert.equal(saved.stale_stage, "snapshot");
  assert.equal(saved.stale_reason, "snapshot_changed");
  assert.deepEqual(saved.observed_reasons, ["snapshot_changed"]);
  assert.equal(saved.next_step, undefined);
});

test("原生命名浏览器检查使用独立产物目录，计划与工作树快照不改变", async t => {
  const checks = [{ ...check("browser", ["node_modules/@playwright/test/cli.js", "test", "tests/auth.spec.js"]), behavior_report: "playwright" }];
  const { run, root } = await setup(t, checks, async root => {
    const folder = join(root,"node_modules/@playwright/test"); await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "cli.js"), `
      import fs from 'node:fs';
      const out = process.argv.find(a => a.startsWith('--output=')).slice('--output='.length);
      fs.writeFileSync(out + '/result.json', '{}');
      fs.writeSync(3, JSON.stringify({kind:"complete",count:0})+'\\n');
    `);
    await writeFile(join(folder,"package.json"), '{"type":"module"}');
    await writeFile(join(root,"tests/auth.spec.js"), "// 示例测试入口\n");
  });
  for (const attempt of [1, 2]) {
    const { data } = await run("browser");
    assert.equal(data.state, "passed", data.output);
    assert.equal(data.start_snapshot, data.end_snapshot);
    assert.deepEqual(data.args, checks[0]!.args);
    assert.equal((await readdir(join(root,".project-dev/local/validation-output"))).length, attempt);
  }
});

test("存在 Playwright 项目配置或显式输出时尊重既有选择", async t => {
  const { isolateDefaultReport } = await import("../src/quality/validation-scope.js");
  const f = await createGitFixture(); t.after(f.cleanup);
  const files = new ProjectFiles(f.path);
  const target = { ...check("browser"), behavior_report: "playwright" as const, source_paths: [], cwd: "." };
  const explicit = ["--output=artifacts"];
  await isolateDefaultReport(files, target, explicit);
  assert.deepEqual(explicit, ["--output=artifacts"]);
  await writeFile(join(f.path, "playwright.config.ts"), "export default {outputDir:'custom'};\n");
  const custom: string[] = [];
  await isolateDefaultReport(files, target, custom);
  assert.deepEqual(custom, []);
});

test("快照变化按基线区分真实新增、修改、删除，路径只在本地即时响应展示且有界", async t => {
  const action = `
    const fs = require('node:fs');
    fs.appendFileSync('src/auth.js', '// changed');
    fs.unlinkSync('src/store.js');
    for (let n=0; n<9; n++) fs.writeFileSync('z'+n+'.json','{}');
  `;
  const { run } = await setup(t, [check("write", ["-e", action])]);
  const { data } = await run("write");
  assert.equal(data.state, "stale");
  assert.deepEqual(data.snapshot_change_counts, {added: 9, modified: 1, removed: 1});
  assert.equal(data.snapshot_changes?.omitted, 3);
  assert.equal(data.snapshot_changes?.paths.length, 8);
  assert.deepEqual(data.snapshot_changes?.paths.slice(0,3), [
    {path:"src/auth.js",kind:"modified"}, {path:"src/store.js",kind:"removed"}, {path:"z0.json",kind:"added"}]);
  const saved = JSON.parse(await readFile(data.log_reference, "utf8"));
  assert.equal(saved.snapshot_changes, undefined);
  assert.deepEqual(saved.snapshot_change_counts, data.snapshot_change_counts);
});

test("同检查反复产生相同文件时停止盲目重跑提示，外部进展后消除，主动重试可成功", async t => {
  const action = `const fs=require('node:fs'); if (!fs.existsSync('.project-dev/local/stop')) fs.appendFileSync('report.json','x');`;
  const { run, task, root, binding } = await setup(t, [check("script", ["-e", action])]);
  const first = (await run("script")).data;
  assert.equal(first.repeat_of, undefined);
  const second = (await run("script")).data;
  assert.equal(second.repeat_of, first.id);
  assert.equal(second.retry_same_input, false);
  assert.match(second.next_step!, /停止自动重跑/);
  const { validationGuidance } = await import("../src/quality/validation-guidance.js");
  const inspect = async () => validationGuidance(await validationReview(binding, task,
    (await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline)).hash, []));
  assert.equal((await inspect()).details?.retry_same_input, false);
  await writeFile(join(root, "changed.txt"), "另有修改");
  assert.equal((await inspect()).details?.retry_same_input, undefined);
  assert.equal((await run("script")).data.repeat_of, undefined);
  await writeFile(join(root, ".project-dev/local/stop"), "done");
  const final = (await run("script")).data;
  assert.equal(final.state, "passed");
  assert.equal(final.repeat_of, undefined);
});

// 只在实际的任务锁边界切入，避免靠固定睡眠猜测某个进程是否已经开始。
for (const mode of ["suspend", "replace", "extend"] as const) {
  test("验证排队期间的并行修订在命令启动前复核：" + mode, async t => {
    const a = check("a", ["-e", "require('fs').writeFileSync('.project-dev/local/observed-run', 'started')"]);
    const { task, service, run, marker, root } = await setup(t, [a]);
    const inspect = TaskStore.prototype.inspectLocked;
    let entered = false;
    t.mock.method(TaskStore.prototype, "inspectLocked", async function(this: TaskStore, ...args: Parameters<typeof inspect>) {
      if (!entered) {
        entered = true;
        const result = await service.update({ task_id: task.id, expected_revision: task.revision,
          ...(mode === "suspend" ? { phase: "suspended", suspend_reason: "换到另一项工作前先挂起原任务" }
            : { validation_plan: { checks: mode === "replace" ? [check("a")] : [a, check("b")] } }) });
        assert.equal(result.outcome, "ok", result.code);
      }
      return inspect.apply(this, args);
    });
    if (mode === "extend") {
      assert.equal((await run("a")).data.state, "passed");
      assert.equal(await readFile(marker, "utf8"), "started");
    } else {
      await assert.rejects(run("a"), { code: mode === "suspend" ? "TASK_READ_ONLY" : "VALIDATION_PLAN_STALE" });
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      assert.equal((await validationRuns(new ProjectFiles(root), task.id)).count, 0);
    }
    assert.equal(entered, true);
  });
}

test("目录只剩两个名额时允许完整运行；中断遗留或并行在跑的结果也占用名额", async t => {
  const { task, root, run, marker, service } = await setup(t, [check("a", ["-e", blocking]), check("b")]);
  const dir = join(root, ".project-dev/local/validation", task.id);
  await mkdir(dir, { recursive: true });
  // 用已有文件填充目录，测试上限与允许的真实运行次数相互独立。
  for (let i = 0; i < 197; i++) await writeFile(join(dir, "legacy-" + i), "");
  const first = run("a");
  try {
    await waitFor(marker);
    await assert.rejects(run("b"), { code: "VALIDATION_RUN_LIMIT", message: /名额不足/ });
  } finally { await writeFile(marker + ".end", "ok"); }
  assert.equal((await first).data.state, "passed");
  assert.equal((await readdir(dir)).length, 199);
  await assert.rejects(run("b"), { code: "VALIDATION_RUN_LIMIT", message: /名额不足/ });
  const execution = ((await service.check({})).data as any).quality.execution;
  assert.equal(execution.truncated, false);
  assert.equal(execution.run_limit_reached, true);
  assert.equal(execution.checks[0].state, "passed");
  const { validationCapacityReached } = await import("../src/quality/validation-store.js");
  assert.equal(validationCapacityReached(198, 99, 0), false);
  assert.equal(validationCapacityReached(199, 99, 0), true);
});
