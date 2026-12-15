import test from "node:test";
import assert from "node:assert/strict";
import { compactReview, withUpdateReview } from "../src/tools/task-review.js";
import type { ToolResult } from "../src/domain/result.js";

// 通过已保存修订模拟后置读取期间的并发写入，不得把另一修订的结果当成本次凭据。
test("后置审查失败和修订竞争保留成功更新，不签发快照", async () => {
  const saved: ToolResult = { outcome: "ok", code: "TASK_UPDATED", data: { id: "t", phase: "active", revision: 2 }, diagnostics: [] };
  for (const check of [async () => { throw new Error("private"); },
    async () => ({ ...saved, data: { task_id: "t", phase: "active", revision: 3, review_snapshot: "other" } })]) {
    const result = await withUpdateReview(saved, check);
    assert.equal(result.outcome, "ok");
    assert.equal((result.data as any).revision, 2);
    assert.equal((result.data as any).review.data?.review_snapshot, undefined);
    assert.match(result.diagnostics[0]!.message, /勿重复更新/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  let called = false;
  await withUpdateReview({ ...saved, data: { id: "t", phase: "closed" } }, async () => { called = true; return saved; });
  assert.equal(called, false);
});

test("紧凑审查省略长历史，仍完整保留待复核的已采用场景和命令凭据", () => {
  const cases = Array.from({ length: 12 }, (_, i) => ({ scenario_id: String(i), adopted_rule: true, coverage: i < 10 ? "checked" : "unlinked" }));
  const result = compactReview({ outcome: "incomplete", code: "REVIEW_INCOMPLETE", diagnostics: [], data: {
    task_id: "t", recorded_task: { requirement: "x".repeat(60_000) }, quality: {
      business_checks: { total: 12, scenarios: cases }, execution: { checks: [{ id: "ui", run_id: "run" }] } } } });
  const quality = (result.data as any).quality;
  assert.deepEqual(quality.business_checks.scenarios, cases.slice(10));
  assert.equal(quality.execution.checks[0].run_id, "run");
  assert.ok(JSON.stringify(result).length < 2000);
});
