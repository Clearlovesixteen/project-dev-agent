import type { Task } from "../domain/task.js";
import { loadConfig, matchesPath } from "../knowledge/config.js";
import type { acceptanceCoverage } from "../quality/acceptance-coverage.js";
import { ProjectFiles } from "../storage/project-files.js";
import { isolatedReview, type Signals } from "./isolated-rules.js";

const probes = {
  stale: ["本次证据不足，旧结果可能掩盖当前改动", "按当前快照重跑绑定检查，核对失败、跳过和未完成的场景。"],
  no_case: ["仅靠命令或人工记录可能漏掉行为变化", "在改动入口复现该验收项，核对最终状态与副作用，补充对应断言。"],
  alias: ["不同条件可能被同一个用例重复计数", "分开执行对应条件，核对各自命中的分支和断言。"],
  cross_boundary: ["当前入口正常，关联模块可能仍沿用旧状态", "从另一模块触发同一操作，核对上下游状态和应保留的原行为。"],
  repeat: ["首次写入正确，连续提交可能产生两次副作用", "在首次响应返回前再次提交，核对请求次数和最终记录数。"],
  failure: ["错误响应后重试可能沿用错误的本地状态", "模拟写入失败或超时后重试，核对界面、持久化结果和回滚行为。"],
} as const;
type Selection = { risk: "cross_module" | "critical_write"; acceptance_ids: string[] };
type Coverage = ReturnType<typeof acceptanceCoverage>;

/** 明确请求才运行。只找反例候选，不裁决业务、不调用模型，也不写入任何任务或共享知识。 */
export async function reviewCounterexamples(root: string, task: Pick<Task, "business_plans" | "change_items">,
  changed: string[], snapshot: string, coverage: Coverage, selection: Selection) {
  const skip = (reason: string) => ({ mode: "self_review", reason, findings: [] });
  try {
    const { config } = await loadConfig(new ProjectFiles(root));
    if (config.assistance?.independent_review !== true) return skip("disabled");
    if (!("items" in coverage)) return skip("evidence_unavailable");
    const changes = new Set(changed);
    const writes = task.change_items.filter(c => c.action === "modify" && changes.has(c.target_path) && c.status !== "skipped");
    if (!writes.length) return skip("no_planned_write");
    const crossModule = selection.risk === "cross_module";
    // 仅按项目已登记的模块计算，目录层级、单文件匹配两个重叠规则都不能证明跨模块。
    if (crossModule) {
      const modules = new Set<string>();
      for (const write of writes) {
        const matched = config.modules.filter(m => m.paths.some(pattern => matchesPath(pattern, write.target_path)));
        if (matched.length === 1) modules.add(matched[0]!.name);
      }
      if (modules.size < 2) return skip("unconfirmed_modules");
    }
    const plan = task.business_plans?.at(-1)?.input;
    // 不同验收项也可能指向同一用例。只提示分开核对，不据此否定一条用例中的多个有效断言。
    const testKey = (entry: { test_file: string; test_name: string }) => [entry.test_file, entry.test_name].join("\0");
    const namesUsed = new Map<string, number>();
    for (const entry of plan?.scenarios ?? []) namesUsed.set(testKey(entry), (namesUsed.get(testKey(entry)) ?? 0) + 1);
    const rows: Signals[] = [], evidence: string[][] = [];
    for (const id of selection.acceptance_ids) {
      const item = coverage.items.find(entry => entry.acceptance_id === id);
      if (!item) return skip("unknown_acceptance");
      const scenarios = plan?.scenarios.filter(s => s.acceptance_id === id) ?? [];
      const names = scenarios.map(s => s.test_name);
      // 测试名只能定位待核对的场景。名称匹配绝不代表断言真实有效或任务已通过。
      rows.push({
        crossModule, named: item.observed.includes("named_test"),
        fresh: item.freshness === "current" && item.execution === "passed",
        preserve: scenarios.some(s => !!s.preserve_id),
        protectedSide: !!plan?.related_checks.some(c => c.action !== "not_applicable" && c.acceptance_ids.includes(id)),
        repeated: names.some(n => /重复|连续|防重|幂等|双击|并发|repeat|double|idempoten|duplicate|concurrent/i.test(n)),
        negative: names.some(n => /失败|异常|超时|重试|回滚|拒绝|fail|error|timeout|retry|rollback|reject/i.test(n)),
        sharedTest: scenarios.some(s => (namesUsed.get(testKey(s)) ?? 0) > 1),
      });
      evidence.push([...item.scenario_ids, ...item.checks.map(c => c.check_id)].slice(0, 3));
    }
    const reasons = await isolatedReview(rows);
    if (!reasons) return skip("isolation_unavailable");
    // 复核线索随当前快照返回，未发现线索也不构成成功证明或外部批准。
    return { mode: "isolated_rules", findings: reasons.flatMap((key, i) => key ? [{
      acceptance_id: selection.acceptance_ids[i]!, counterexample: probes[key][0],
      reproduction: { step: probes[key][1], references: evidence[i]! }, snapshot,
    }] : []) };
  } catch { return skip("review_unavailable"); }
}
