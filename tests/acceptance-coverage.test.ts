import test from "node:test";
import assert from "node:assert/strict";
import { acceptanceCoverage, compactAcceptanceCoverage } from "../src/quality/acceptance-coverage.js";
import type { AcceptanceCriterion } from "../src/domain/task.js";

type Input = Parameters<typeof acceptanceCoverage>[0];
type Kind = NonNullable<AcceptanceCriterion["requirement_check"]>["kind"];
const snapshot = "f".repeat(64);
const criterion = (id: string, kind: Kind): AcceptanceCriterion => ({
  id, description: "保留输入原文", status: "checked", reviewed_by: "operator", review_snapshot: snapshot,
  evidence: [{ kind: "test", reference: "spec", summary: "仅供原记录使用" }],
  requirement_check: { kind, source_ids: ["sdd"] },
});

// 默认模拟已确认来源和快照，检查运行仅证明已登记命令通过。
function fixture(...kinds: Kind[]): Input {
  const items = kinds.map((kind, i) => criterion("a" + i, kind));
  return {
    task: { acceptance_criteria: items, requirement_sources: [
      { input: { id: "sdd", kind: "document" }, fingerprint: snapshot, recorded_at: "2026-12-28T12:00:00Z" },
    ] }, snapshot, staleBusiness: [],
    execution: { checks: [{ id: "build", state: "passed", run_id: "r", acceptance_ids: items.map(item => item.id) }] },
    requirements: { items: kinds.map((kind, i) => ({ id: items[i]!.id, kind, state: "checked" })) },
    businessPlan: { state: "not_applicable" }, businessDelta: { items: [] },
  };
}
function report(input: Input) {
  const full = acceptanceCoverage(input);
  assert.notEqual(full.completeness, "unknown");
  if (full.completeness !== "unknown") return full;
  throw new Error("不能生成完整结果");
}
function compact(input: Input) {
  const full = report(input);
  const view = compactAcceptanceCoverage(full);
  assert.ok(view && view.completeness !== "unknown");
  assert.ok(Buffer.byteLength(JSON.stringify({ acceptance_coverage: view })) <= 2048);
  return view;
}

test("同一成功命令关联五类目标，只有明确的技术项有依据", () => {
  const input = fixture("technical", "interaction", "contract", "business", "visual");
  const before = JSON.stringify(input);
  const full = report(input);
  assert.deepEqual(full.items.map(item => item.state), ["supported", "insufficient", "insufficient", "insufficient", "needs_review"]);
  assert.deepEqual([full.total, full.supported, full.gap_count, full.completeness], [5, 1, 4, "complete"]);
  assert.deepEqual(full.items[0]!.checks, [{ check_id: "build", run_id: "r", state: "passed" }]);
  assert.deepEqual(full.items[0]!.source_ids, ["sdd"]);
  assert.deepEqual(full.items[0]!.source_kinds, ["document"]);
  assert.deepEqual(full.items[0]!.evidence.test, [0]);
  const view = compact(input);
  assert.equal(view.gaps.length, 3);
  assert.equal(view.omitted_gaps, 1);
  assert.doesNotMatch(JSON.stringify(full), /保留输入原文|仅供原记录使用/);
  assert.equal(JSON.stringify(input), before);
});

test("未登记目标与人工材料不扩大通过范围，旧任务默认 technical 待复核", () => {
  const input = fixture("technical", "interaction", "visual", "business");
  delete input.task.acceptance_criteria[0]!.requirement_check;
  input.task.acceptance_criteria[1]!.evidence[0]!.kind = "manual";
  input.task.acceptance_criteria[2]!.evidence[0]!.kind = "manual";
  input.execution.checks[0]!.acceptance_ids = ["a0", "candidate"];
  const full = report(input);
  assert.equal(full.total, 4);
  assert.equal(full.supported, 0);
  assert.equal(full.completeness, "partial");
  assert.deepEqual(full.items.map(item => item.state), ["needs_review", "needs_review", "needs_review", "unverified"]);
  assert.deepEqual(full.items[1]!.observed, ["recorded_manual"]);
  assert.equal(full.items[0]!.kind, "unknown");
});

test("SDD 已标注行为或约束时，技术分类和构建成功无法替代行为证据", () => {
  const input = fixture("technical", "technical", "technical");
  input.businessPlan = { state: "checked", input_items: [
    { kind: "behavior", acceptance_ids: ["a0"] }, { kind: "constraint", acceptance_ids: ["a1"] },
  ] };
  assert.deepEqual(report(input).items.map(item => item.state), ["insufficient", "insufficient", "supported"]);
  input.businessPlan = { state: "pending", input_items: [{ kind: "unresolved", acceptance_ids: ["a0"] }] };
  assert.equal(report(input).items[0]!.state, "needs_review");
});

test("来源不可用、规则失效、快照不匹配和业务变更冲突分别核验", () => {
  const input = fixture("technical", "technical", "technical", "technical", "technical", "technical");
  input.requirements.items[0]!.state = "source_unavailable";
  input.requirements.items[1]!.state = "source_stale";
  input.task.acceptance_criteria[2]!.review_snapshot = "a".repeat(64);
  input.staleBusiness = ["a3"];
  input.task.acceptance_criteria[4]!.business_delta_check = { delta_id: "d", scenario_id: "sid", delta_fingerprint: snapshot };
  input.businessDelta.items.push({ id: "d", acceptance_ids: ["a4"], state: "conflict" });
  input.requirements.items.pop();
  const full = report(input);
  assert.deepEqual(full.items.map(item => item.state), ["needs_review", "stale", "stale", "stale", "needs_review", "needs_review"]);
  assert.equal(full.completeness, "partial");
});

test("多个必要检查禁止取成功覆盖其他结果，摘要优先显示未完成、过期和失败", () => {
  const input = fixture("technical", "technical", "technical", "technical", "technical", "technical", "technical");
  for (const [i, state] of ["not_run", "failed", "plan_stale", "timed_out", "unfinished", "cancelled", "start_failed"].entries())
    input.execution.checks.push({ id: "check" + i, acceptance_ids: ["a" + i], state, run_id: "r" + i });
  const full = report(input);
  assert.deepEqual(full.items.map(item => item.state), ["unverified", "failed", "stale", "unavailable", "unfinished", "unavailable", "unavailable"]);
  assert.deepEqual(compact(input).gaps.map(item => item.check_id), ["check4", "check2", "check1"]);
  input.execution.checks.push({ id: "c", state: "stale", acceptance_ids: ["a1"] });
  assert.equal(report(input).items[1]!.state, "stale");
});

test("检查列表截断与紧凑显示省略互相独立，不用旧通过推断已通过", () => {
  const input = fixture("technical");
  input.execution.truncated = true;
  const view = compact(input);
  assert.equal(view.omitted_gaps, 0);
  assert.equal(view.completeness, "partial");
  assert.equal(view.supported, 0);
  input.execution.truncated = false;
  input.checks = { truncated: true };
  assert.equal(report(input).completeness, "partial");
  delete input.execution.checks[0]!.run_id;
  assert.equal(report(input).supported, 0);
  input.execution.checks[0]!.run_id = "run";
  input.execution.checks[0]!.business_binding_changed = true;
  assert.equal(report(input).supported, 0);
});

test("命名用例未核实断言范围时不得支持交互，异常报告不得冒充命名用例通过", () => {
  const input = fixture("interaction");
  for (const state of ["passed", "missing_test", "ambiguous_test", "skipped", "todo", "incomplete_report"]) {
    input.businessPlan = { state: state === "passed" ? "checked" : "pending", scenarios: [
      { id: "sid", acceptance_id: "a0", state, run_id: "r" },
    ] };
    const item = report(input).items[0]!;
    assert.equal(item.state, "needs_review");
    assert.equal(item.observed.includes("named_test"), state === "passed");
    assert.deepEqual(item.scenario_ids, ["sid"]);
  }
});

test("已验证的事后复核须匹配本次指纹、快照、检查、运行和断言行", () => {
  const input = fixture("interaction", "contract");
  const receipt = { kind: "retrospective" as const, reviewed_at: "2026-12-28T12:00:00Z", review_snapshot: snapshot,
    baseline_head: null, task_revision: 1, evidence_fingerprint: snapshot, fingerprint: snapshot, additional_paths: [],
    supporting_edits: [], scenarios: [{ acceptance_id: "a0", check_id: "build", test_file: "save.spec.ts",
      test_name: "save-once", run_id: "r", assertion_line: 43 }] };
  input.task.business_plan_recoveries = [receipt];
  input.businessPlan = { state: "checked", recovery: { fingerprint: snapshot } };
  assert.deepEqual(report(input).items.map(item => item.state), ["supported", "insufficient"]);
  assert.equal(report(input).items[0]!.assertion_line, 43);
  for (const mutation of [
    { review_snapshot: "b".repeat(64) }, { fingerprint: "c".repeat(64) },
    { scenarios: [{ ...receipt.scenarios[0]!, run_id: "other" }] }, { scenarios: [{ ...receipt.scenarios[0]!, check_id: "other" }] },
  ]) {
    input.task.business_plan_recoveries = [{ ...receipt, ...mutation }];
    assert.equal(report(input).supported, 0);
  }
  input.task.business_plan_recoveries = [receipt];
  delete input.task.business_plan_recoveries[0]!.scenarios[0]!.assertion_line;
  assert.equal(report(input).supported, 0);
});

test("最大关联规模与长中文证据不扩大紧凑摘要，字节预算包含字段名", () => {
  const input = fixture(...Array<Kind>(100).fill("business"));
  const ids = input.task.acceptance_criteria.map((item, i) => {
    const id = item.id.padEnd(96, "X");
    item.id = input.requirements.items[i]!.id = id;
    item.evidence[0]!.summary = "长".repeat(8000);
    return id;
  });
  input.execution.checks = Array.from({ length: 20 }, (_, i) => ({
    id: ("check" + i).padEnd(96, "A"), state: "failed", run_id: ("run" + i).padEnd(96, "R"), acceptance_ids: ids,
  }));
  const full = report(input);
  assert.equal(full.items.length, 100);
  assert.equal(full.items.every(item => item.checks.length === 20), true);
  const view = compact(input);
  assert.ok(view.gaps.length > 0 && view.gaps.length <= 3);
  assert.equal(view.omitted_gaps, 100 - view.gaps.length);
  assert.doesNotMatch(JSON.stringify(view), /长/);
});

test("汇总失败降级并保留旧客户端没有该字段的语义", () => {
  const input = fixture("technical");
  Object.defineProperty(input, "execution", { get() { throw new Error("模拟摘要数据不可用"); } });
  assert.equal(acceptanceCoverage(input).completeness, "unknown");
  assert.equal(compactAcceptanceCoverage(undefined), undefined);
  assert.equal(compactAcceptanceCoverage(acceptanceCoverage(input))?.completeness, "unknown");
});
