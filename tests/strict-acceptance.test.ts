import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TaskSchema, type Task } from "../src/domain/task.js";
import { bindWorktree } from "../src/git/index.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { TaskStore } from "../src/storage/task-store.js";
import { TaskService } from "../src/task-service.js";
import { TaskOpenInputSchema } from "../src/tools/inputs.js";
import { taskTransportSchema } from "../src/tools/task-contract.js";
import { compactReview, withUpdateReview } from "../src/tools/task-review.js";
import { interactionStorage } from "../src/workflow/interaction.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";

const technical = { kind: "technical", source_ids: ["task-request"] };
const command = { ...technical, required_evidence: { kind: "command", check_id: "project-tests" } };
const criterion = (requirement_check: object) => ({ id: "a", description: "逐项核对约定的检查结果", requirement_check });
const request = (check: object) => ({ requirement: "核对页面和构建", acceptance_criteria: [criterion(check)] });
const path = ".project-dev/local/requirements/design.txt";
const design = { id: "design", kind: "document", path, quote: "标题居中" };

async function setup(t: TestContext, enabled = true) {
  const fixture = await createGitFixture();
  t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path), service = new TaskService(binding);
  await mkdir(join(binding.root, ".project-dev/local/requirements"), { recursive: true });
  const configure = (value: boolean) => writeFile(join(binding.root, ".project-dev/project.yaml"),
    "schema_version: 1\nassistance:\n  strict_acceptance: " + value + "\n");
  if (enabled) await configure(true);
  const input = await withImplementationBasis(binding.root, request(command));
  const open = async (extra: object = {}) => {
    const result = await service.open({ ...input, ...extra });
    assert.equal(result.outcome, "ok", JSON.stringify(result.diagnostics));
    return TaskSchema.parse(result.data);
  };
  const update = (task: Task, data: object) => service.update({ task_id: task.id, expected_revision: task.revision, ...data });
  const review = async () => (await service.check({})).data as any;
  const mark = async (task: Task, kind = "test", close = false) => {
    const current = await review(), checked = { status: "checked", reviewed_by: "tester",
      evidence: [{ kind, reference: "fixture", summary: "对照当前实现和要求逐项核对" }] };
    const changed: string[] = current.changed_paths;
    return update(task, {
      review_snapshot: current.review_snapshot, ...(close ? { phase: "closed" } : {}),
      acceptance_criteria: task.acceptance_criteria.map(item => ({ ...item, ...checked })),
      change_items: (changed.length ? changed : ["AGENTS.md"]).map((target_path, i) => ({ id: "entry-" + i,
        target_path, action: changed.length ? "modify" : "verify", requirement: "核对实际范围", rationale: "按项目要求核验",
        sources: [{ kind: "code", reference: target_path }], ...checked })),
      validations: [{ id: "declared", description: "自填结果不足以证明执行", outcome: "passed", evidence: checked.evidence }],
    });
  };
  return { service, binding, configure, input, open, review, update, mark };
}

test("输入契约区分技术、命名用例、人工视觉，不能从填报结果或不匹配分类推定", () => {
  assert.ok(TaskOpenInputSchema.safeParse(request(command)).success);
  assert.ok(JSON.stringify(taskTransportSchema(TaskOpenInputSchema).meta()).includes("required_evidence"));
  for (const evidence of [{ kind: "command" }, { kind: "manual" }, { ...command.required_evidence, run_id: "fake" }])
    assert.equal(TaskOpenInputSchema.safeParse(request({ ...technical, required_evidence: evidence })).success, false);
  for (const kind of ["interaction", "business", "contract", "visual"])
    assert.equal(TaskOpenInputSchema.safeParse(request({ ...command, kind })).success, false);
  assert.equal(TaskOpenInputSchema.safeParse(request({ ...technical, kind: "interaction", required_evidence: { kind: "manual" } })).success, false);
});

test("默认禁用时明确拒绝未授权的强制承诺，随后启用也不追溯原任务", async t => {
  const s = await setup(t, false);
  assert.equal((await s.service.open(s.input)).code, "STRICT_ACCEPTANCE_DISABLED");
  const task = await s.open(request(technical));
  assert.equal(task.strict_acceptance_fingerprint, undefined);
  await s.configure(true);
  assert.equal((await s.update(task, { acceptance_criteria: [criterion(command)] })).code, "STRICT_ACCEPTANCE_IMMUTABLE");
  const { data } = await runValidation(s.binding, task.id, "project-tests");
  assert.equal(data.strict_evidence_fingerprint, undefined);
  assert.ok(!("strict_acceptance" in (await s.review()).quality));
  const closed = await s.mark(task, "manual", true);
  assert.equal(closed.outcome, "ok", JSON.stringify(closed.diagnostics));
  const ordinary = await s.open(request(technical));
  assert.equal(ordinary.strict_acceptance_fingerprint, undefined);
  assert.equal((await s.review()).quality.strict_acceptance, undefined);
});

test("配置关闭后原承诺仍在，不能删除或借修订改弱，完整审查与关闭均核对指定命令", async t => {
  const s = await setup(t);
  const task = await s.open(request({ ...command, required_evidence: { kind: "command", check_id: "target" } }));
  assert.ok(task.strict_acceptance_fingerprint);
  await s.configure(false);
  for (const check of [technical, command]) {
    const rejected = await s.update(task, { acceptance_criteria: [criterion(check)],
      corrections: [{ id: "scope", description: "更改类别", rationale: "模拟修订", sources: [{ kind: "experience", reference: "fixture" }] }],
      acceptance_revision: { correction_id: "scope", reason: "修订也不能绕过约定的自动化检查" } });
    assert.equal(rejected.code, "STRICT_ACCEPTANCE_IMMUTABLE");
  }
  const store = new TaskStore(s.binding.root);
  assert.equal(TaskSchema.safeParse({ ...task, acceptance_criteria: [criterion(technical)] }).success, false);
  await assert.rejects(store.update(task.id, 0, ({ strict_acceptance_fingerprint, ...candidate }) => ({
    ...candidate, acceptance_criteria: candidate.acceptance_criteria.map(c => ({ ...c, requirement_check: undefined })),
  })), { code: "IMMUTABLE_TASK_FIELD" });
  const other = await runValidation(s.binding, task.id, "project-tests");
  assert.equal(other.outcome, "ok");
  const saved = await s.mark(task);
  assert.equal(saved.outcome, "ok", JSON.stringify(saved.diagnostics));
  const reviewed = await withUpdateReview(saved, id => s.service.check({ task_id: id }));
  const compact = (reviewed.data as any).review;
  assert.equal(compact.code, "STRICT_ACCEPTANCE_REQUIRED");
  assert.equal(compact.data.quality.strict_acceptance.gaps[0].state, "check_required");
  assert.equal(compact.data.quality.acceptance_coverage.supported, 0);
  assert.ok(compact.data.recovery_actions.some((item: any) => item.action === "review_strict_acceptance" && item.details.check_id === "target"));
  assert.equal(compact.data.structurally_reviewed, false);
  const marked = TaskSchema.parse(saved.data);
  assert.equal((await s.update(marked, { phase: "closed" })).code, "STRICT_ACCEPTANCE_REQUIRED");
  const check = s.input.validation_plan.checks[0]!;
  const next = await s.update(marked, { validation_plan: { checks: [check, { ...check, id: "target" }] } });
  const planned = TaskSchema.parse(next.data);
  const run = await runValidation(s.binding, task.id, "target");
  assert.ok(run.data.strict_evidence_fingerprint);
  const latest = new TaskService(s.binding);
  const result = compactReview(await latest.check({}));
  assert.equal(result.code, "CHECKLIST_REVIEWED", JSON.stringify(result.diagnostics));
  assert.equal((result.data as any).quality.strict_acceptance.state, "checked");
  const closed = await latest.update({ task_id: task.id, expected_revision: planned.revision, phase: "closed" }, true);
  assert.equal(closed.outcome, "ok", JSON.stringify(closed.diagnostics));
  assert.equal((closed.data as any).closure_receipt_v1.strict_acceptance.total, 1);
});

test("命令同名且已通过也不能替代命名行为测试，不能仅凭测试或手工文字结项", async t => {
  const s = await setup(t);
  const task = await s.open(request({ ...command, kind: "interaction", required_evidence: { kind: "named_test", check_id: "project-tests" } }));
  assert.equal((await runValidation(s.binding, task.id, "project-tests")).outcome, "ok");
  assert.equal((await s.mark(task, "test", true)).code, "STRICT_ACCEPTANCE_REQUIRED");
  assert.equal((await s.mark(task, "manual", true)).code, "STRICT_ACCEPTANCE_REQUIRED");
  assert.equal((await s.review()).quality.strict_acceptance.items[0].state, "check_required");
});

test("同一操作在项目策略关闭后重放，仍复用原承诺，未声明的条目不增加验收条件", async t => {
  const s = await setup(t);
  const input = { ...s.input, acceptance_criteria: [...s.input.acceptance_criteria, { id: "b", description: "只做常规复核" }] };
  await interactionStorage.run({ session_id: "strict-owner", operation_id: "39288578-6e90-46a2-b93f-78b91f10fa71" }, async () => {
    const task = await s.open(input);
    await s.configure(false);
    const retry = await s.service.open(input);
    assert.equal(retry.code, "TASK_REUSED");
    const saved = TaskSchema.parse(retry.data);
    assert.equal(saved.id, task.id);
    assert.equal(saved.strict_acceptance_fingerprint, task.strict_acceptance_fingerprint);
    assert.equal((await s.review()).quality.strict_acceptance.total, 1);
    const resumed = await s.service.check({ mode: "resume" });
    assert.equal((resumed.data as any).quality, undefined);
  });
});

test("人工核对需有当前原型和 manual 记录，测试文字不能替代", async t => {
  const s = await setup(t);
  await writeFile(join(s.binding.root, path), design.quote);
  const task = await s.open({
    ...request({ kind: "visual", source_ids: ["design"], required_evidence: { kind: "manual" } }),
    requirement_sources: [design], validation_plan: undefined,
  });
  const denied = await s.mark(task, "test", true);
  assert.equal(denied.code, "STRICT_ACCEPTANCE_REQUIRED", JSON.stringify(denied.diagnostics));
  assert.equal((denied.data as any).state, "manual_required");
  const saved = TaskSchema.parse((await s.mark(task, "manual")).data);
  assert.equal((await s.review()).quality.strict_acceptance.state, "checked");
  await writeFile(join(s.binding.root, path), "标题左对齐");
  assert.equal((await s.update(saved, { phase: "closed" })).code, "REQUIREMENT_ACCEPTANCE_REQUIRED");
  await writeFile(join(s.binding.root, path), design.quote);
  assert.equal((await s.update(saved, { phase: "closed" })).outcome, "ok");
});

test("忽略目录内的需求版本更换使旧执行失效，重签文字不能刷新运行", async t => {
  const s = await setup(t);
  const source = join(s.binding.root, path);
  await writeFile(source, design.quote);
  const task = await s.open({ ...request({ ...command, source_ids: ["design"] }), requirement_sources: [design] });
  const first = await runValidation(s.binding, task.id, "project-tests");
  const marked = TaskSchema.parse((await s.mark(task)).data);
  await writeFile(source, design.quote + "，要求支持窄屏");
  const reopened = await s.update(marked, {
    acceptance_criteria: marked.acceptance_criteria.map(item => ({ ...item, status: "pending" })), requirement_sources: [design],
  });
  const revised = TaskSchema.parse(reopened.data);
  const second = TaskSchema.parse((await s.mark(revised)).data);
  const review = await s.review();
  assert.equal(review.review_snapshot, first.data.end_snapshot);
  assert.equal(review.quality.execution.state, "checked");
  assert.equal(review.quality.strict_acceptance.items[0].state, "stale_run");
  assert.equal(review.quality.acceptance_coverage.items[0].state, "stale");
  assert.equal((await s.update(second, { phase: "closed" })).code, "STRICT_ACCEPTANCE_REQUIRED");
  const latest = await runValidation(s.binding, task.id, "project-tests");
  assert.notEqual(latest.data.strict_evidence_fingerprint, first.data.strict_evidence_fingerprint);
  assert.equal((await s.update(second, { phase: "closed" })).outcome, "ok");
});

test("审查成功后出现更新的失败记录，关闭须重新核对，不复用已有成功", async t => {
  const s = await setup(t);
  const task = await s.open({ validation_plan: { checks: [{ ...s.input.validation_plan.checks[0]!,
    args: ["-e", "if (require('fs').existsSync('.project-dev/local/fail')) process.exit(3);"] }] } });
  assert.equal((await runValidation(s.binding, task.id, "project-tests")).outcome, "ok");
  const marked = TaskSchema.parse((await s.mark(task)).data);
  assert.equal((await s.review()).quality.strict_acceptance.state, "checked");
  await writeFile(join(s.binding.root, ".project-dev/local/fail"), "fail");
  const failed = await runValidation(s.binding, task.id, "project-tests");
  assert.equal(failed.data.exit_code, 3);
  assert.equal((await s.update(marked, { phase: "closed" })).code, "VALIDATION_RUN_REQUIRED");
  const current = (await s.review()).quality.strict_acceptance.items[0];
  assert.equal(current.state, "execution_required");
  assert.equal(current.run_id, failed.data.id);
});
