import { digest } from "../knowledge/document.js";
import type { Task } from "../domain/task.js";
import type { materializeModel } from "../understanding/model-view.js";
import { ruleFingerprint } from "../understanding/model-evidence.js";

type View = Awaited<ReturnType<typeof materializeModel>>;
/** 场景绑定规则语义和实际复核的来源版本；其他规则修订不使本条验收无故失效。 */
export function businessScenarios(views: View[], task?: Task, snapshot?: string, limit = 40) {
  // 仅限制探索性的建议。任务已采用的规则按模型和规则共同定位，不能被展示上限截断。
  const adopted = new Set(task?.acceptance_criteria.flatMap(({ business_check: ref }) => ref ? [JSON.stringify([ref.model_id, ref.rule_id])] : []));
  const scenarios = [];
  let suggestions = 0;
  let total = 0;
  const valid = new Set<string>(), selected = new Set(views.map(view => view.id));
  for (const model of views) if (model.schema_version !== 1) for (const rule of model.rules) {
    const adopted_rule = adopted.has(JSON.stringify([model.id, rule.id]));
    const fingerprint = digest(JSON.stringify([ruleFingerprint(rule), rule.evidence_versions]));
    const definitions = [ { kind: "normal", text: rule.conditions.join("；") },
      ...rule.conditions.map(text => ({ kind: "boundary", text })), ...rule.exceptions.map(text => ({ kind: "exception", text })) ];
    for (const definition of definitions) {
      total++;
      const scenario_id = `scenario-${digest(JSON.stringify([model.id, rule.id, definition])).slice(0, 24)}`;
      valid.add(JSON.stringify([model.id, rule.id, scenario_id]));
      if (!adopted_rule && suggestions++ >= limit) continue;
      const business_check = { model_id: model.id, rule_id: rule.id, rule_fingerprint: fingerprint, scenario_id };
      const matches = task?.acceptance_criteria.filter(item => item.business_check?.model_id === model.id
        && item.business_check.rule_id === rule.id && item.business_check.scenario_id === scenario_id) ?? [];
      const checked = matches.some(item => item.status === "checked" && item.review_snapshot === snapshot && item.business_check!.rule_fingerprint === fingerprint);
      const coverage = rule.freshness !== "current" || rule.basis === "inferred" ? "needs_rule_review"
        : checked ? "checked" : matches.some(item => item.business_check!.rule_fingerprint === fingerprint) ? "pending" : matches.length ? "stale" : "unlinked";
      scenarios.push({ scenario_id, adopted_rule, rule_id: rule.id, business_check, model_revision: model.revision, kind: definition.kind, basis: rule.basis,
        description: `${definition.kind === "normal" ? "满足适用条件" : definition.kind === "boundary" ? "核对条件成立与不成立的边界" : "核对异常或例外"}：${definition.text.slice(0, 300)}`,
        expected_rule: rule.description.slice(0, 300), coverage, acceptance_ids: matches.map(item => item.id) });
    }
  }
  return { scenarios, total, pending_adopted_ids: scenarios.filter(item => item.adopted_rule && item.coverage !== "checked").map(item => item.scenario_id), truncated: total > scenarios.length,
    obsolete_acceptance_ids: task?.acceptance_criteria.filter(item => item.business_check && selected.has(item.business_check.model_id)
      && !valid.has(JSON.stringify([item.business_check.model_id, item.business_check.rule_id, item.business_check.scenario_id]))).map(item => item.id) ?? [],
    limitation: "场景是验证建议，边界取值与异常预期需阅读需求和源码确定。只有绑定当前规则指纹、已核验且代码快照一致的验收项才计为 checked，不代表工具已执行测试。" };
}

/** 每条绑定逐一复核，避免另一条相同场景的有效验收掩盖旧指纹、过期快照或消失的规则。 */
export function unverifiedBusinessChecks(task: Task, snapshot: string, checks?: ReturnType<typeof businessScenarios>) {
  const covered = new Map(checks?.scenarios.filter(item => item.coverage === "checked")
    .map(item => [item.scenario_id, item.business_check]));
  return task.acceptance_criteria.filter(item => {
    const ref = item.business_check;
    if (!ref) return false;
    const proof = covered.get(ref.scenario_id);
    return !proof || proof.model_id !== ref.model_id || proof.rule_id !== ref.rule_id || proof.rule_fingerprint !== ref.rule_fingerprint
      || item.status !== "checked" || item.review_snapshot !== snapshot;
  }).map(item => item.id);
}
