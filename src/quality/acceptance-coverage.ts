import type { AcceptanceCriterion, Task } from "../domain/task.js";

type ExecutionCheck = {
  id: string; acceptance_ids: string[]; state: string; run_id?: string;
  business_binding_changed?: boolean;
};
type Scenario = { id: string; acceptance_id: string; state: string; run_id?: string };
type CoverageInput = {
  task: Pick<Task, "acceptance_criteria" | "business_plan_recoveries" | "business_plans" | "requirement_sources">;
  snapshot: string;
  execution: { checks: ExecutionCheck[]; truncated?: boolean };
  requirements: { items: { id: string; kind: string; state: string }[] };
  strict?: { items: { acceptance_id: string; state: string }[] } | undefined;
  businessPlan: {
    state: string; scenarios?: Scenario[]; recovery?: object;
    input_items?: { kind: string; acceptance_ids: string[] }[];
  };
  businessDelta: { items: { id: string; state: string; acceptance_ids: string[] }[] };
  staleBusiness: string[];
  checks?: { truncated?: boolean } | undefined;
};

// 各状态按提示的优先级排列。缺少证据不能替代现有审查，也不产生新的阻塞项。
const advice = {
  unfinished: ["检查尚未结束", "先确认已有进程状态，勿重复启动"],
  stale: ["证据已失效", "核对来源、计划与快照，仅重验失效项"],
  failed: ["当前检查失败", "核对失败记录和原因，勿直接推断业务缺陷"],
  unavailable: ["检查结果不可用", "核查运行条件，先完成独立检查"],
  needs_review: ["证据范围待复核", "对照需求与实际断言，保留无法确认的部分"],
  insufficient: ["只有命令结果", "补充对应行为或视觉证据"],
  unverified: ["缺少有效核验", "核对验收目标与真实检查的关联"],
} as const;
type Gap = keyof typeof advice;
type State = Gap | "supported";
const priorities = Object.keys(advice) as Gap[];
const unknown = { version: 1, completeness: "unknown" } as const;

/** 校验结果仅引用本轮已经读取的记录。每条检查可能服务多个验收，不复制命令、输出和证据正文。 */
function indexEvidence(input: CoverageInput) {
  const checks = new Map<string, ExecutionCheck[]>(), cases = new Map<string, Scenario[]>();
  const references = new Map<string, { check_id: string; state: string; run_id?: string }>();
  const deltas = new Map<string, Map<string, string>>();
  for (const check of input.execution.checks) {
    references.set(check.id, { check_id: check.id, state: check.state, ...(check.run_id ? { run_id: check.run_id } : {}) });
    for (const id of check.acceptance_ids) append(checks, id, check);
  }
  for (const scenario of input.businessPlan.scenarios ?? [])
    append(cases, scenario.acceptance_id, scenario);
  for (const delta of input.businessDelta.items) for (const id of delta.acceptance_ids) {
    if (!deltas.has(id)) deltas.set(id, new Map());
    deltas.get(id)!.set(delta.id, delta.state);
  }
  // 业务计划中的行为或约束优先于技术分类，避免已关联构建的交互被误认为有行为证据。
  const businessTargets = new Set<string>();
  for (const entry of input.businessPlan.input_items ?? [])
    if (entry.kind !== "design") for (const id of entry.acceptance_ids) businessTargets.add(id);
  const sources = new Map(input.task.requirement_sources?.map(source => [source.input.id, source.input.kind]));
  const requirements = new Map(input.requirements.items.map(item => [item.id, item]));
  const strict = input.strict && new Map(input.strict.items.map(item => [item.acceptance_id, item.state]));
  const rules = new Set(input.staleBusiness);
  // 事后复核已由服务验证命名测试、执行断言行、快照与指纹。普通用例名称不包含这些保证。
  const receipt = input.task.business_plan_recoveries?.at(-1);
  const { recovery, state } = input.businessPlan;
  const verified = !input.task.business_plans?.length && state === "checked" &&
    receipt?.review_snapshot === input.snapshot && recovery && "fingerprint" in recovery &&
    recovery.fingerprint === receipt.fingerprint ? receipt.scenarios : [];
  const recovered = new Map(verified.map(item => [item.acceptance_id, item]));
  return { checks, references, cases, deltas, requirements, rules, recovered, businessTargets, sources, strict };
}

function append<T>(map: Map<string, T[]>, key: string, item: T) {
  const items = map.get(key);
  if (items) items.push(item);
  else map.set(key, [item]);
}

/** 保留全部检查的引用，摘要仅定位最应先看的那一条。失败、过期、未完成都不能被其他成功掩盖。 */
function executionState(checks: ExecutionCheck[]) {
  const current = checks.find(check => check.state === "unfinished")
    ?? checks.find(check => ["stale", "plan_stale"].includes(check.state))
    ?? checks.find(check => check.state === "failed")
    ?? checks.find(check => check.state !== "passed" && check.state !== "not_run")
    ?? checks.find(check => check.state === "not_run")
    ?? checks.find(check => !check.run_id || check.business_binding_changed)
    ?? checks[0];
  return current?.state ?? "not_run";
}

function assess(item: AcceptanceCriterion, input: CoverageInput, index: ReturnType<typeof indexEvidence>) {
  const id = item.id, checks = index.checks.get(id) ?? [], tests = index.cases.get(id) ?? [];
  const execution = executionState(checks), requirement = index.requirements.get(id);
  const kind = item.requirement_check?.kind ?? "unknown";
  const delta = item.business_delta_check && index.deltas.get(id)?.get(item.business_delta_check.delta_id);
  const receipt = index.recovered.get(id);
  const verifiedCase = receipt && checks.some(c => c.state === "passed" &&
    c.id === receipt.check_id && c.run_id === receipt.run_id) ? receipt : undefined;
  // 按原记录下标分组，避免为每条长证据再次分配对象或复制文本。
  const evidence: Partial<Record<AcceptanceCriterion["evidence"][number]["kind"], number[]>> = {};
  for (let i = 0; i < item.evidence.length; i++)
    (evidence[item.evidence[i]!.kind] ??= []).push(i);
  const observed = Object.keys(evidence).map(kind => "recorded_" + kind);
  if (checks.some(c => c.state === "passed" && c.run_id)) observed.push("command");
  if (verifiedCase || tests.some(t => t.state === "passed" && t.run_id)) observed.push("named_test");
  if (verifiedCase?.assertion_line) observed.push("assertion_line");

  // 强制验收的缺口可以排除旧证据。严格检查通过仍不能把命名测试升级为已验证的业务断言。
  const strict = index.strict?.get(id);
  const stale = strict === "stale_run" || strict === "run_limit_reached" || execution === "stale"
    || execution === "plan_stale" || requirement?.state === "source_stale"
    || item.status === "checked" && (item.review_snapshot !== input.snapshot || index.rules.has(id))
    || delta === "stale";
  const incomplete = !!input.execution.truncated || !requirement || kind === "unknown"
    || requirement.kind !== kind || checks.some(c => c.state === "passed" && !c.run_id);
  const current = !incomplete && !checks.some(c => c.business_binding_changed) && requirement?.state === "checked" && item.status === "checked"
    && !!item.evidence.length && !!item.reviewed_by;
  const freshness = stale ? "stale" : current && ["failed", "passed"].includes(execution) ? "current" : "unknown";

  // 技术项仅说明已登记的技术检查有依据。页面、接口和业务目标须另有明确执行的断言。
  function state(): State {
    if (input.execution.truncated) return "needs_review";
    if (execution === "unfinished") return "unfinished";
    if (stale) return "stale";
    if (execution === "failed") return "failed";
    if (execution !== "not_run" && execution !== "passed") return "unavailable";
    if (incomplete || requirement?.state === "source_unavailable" || requirement?.state === "visual_source_missing"
      || item.business_delta_check && (!delta || delta === "conflict")
      || tests.some(t => t.state !== "passed" || !t.run_id)
      || checks.some(c => c.business_binding_changed)) return "needs_review";
    if (execution === "not_run") return evidence.manual ? "needs_review" : "unverified";
    if (kind === "visual" || tests.length || verifiedCase && !verifiedCase.assertion_line) return "needs_review";
    if (index.businessTargets.has(id) && input.businessPlan.state !== "checked") return "needs_review";
    const technical = kind === "technical" && !item.business_check && !item.business_delta_check
      && !index.deltas.has(id) && !index.businessTargets.has(id);
    if (!technical && !verifiedCase?.assertion_line)
      return evidence.manual ? "needs_review" : "insufficient";
    return current && (!item.requirement_check?.required_evidence || strict === "checked") ? "supported" : "unverified";
  }
  const result = state();
  return {
    acceptance_id: id, kind, state: result, execution, freshness, observed,
    source_ids: item.requirement_check?.source_ids ?? [],
    source_kinds: item.requirement_check?.source_ids.map(source => index.sources.get(source) ?? "unknown") ?? [],
    evidence,
    checks: checks.map(c => index.references.get(c.id)!),
    scenario_ids: tests.map(t => t.id),
    ...(verifiedCase?.assertion_line ? { assertion_line: verifiedCase.assertion_line } : {}),
    ...(result !== "supported" ? { missing: advice[result][0], next: advice[result][1] } : {}),
  };
}

/** 仅在完整审查后调用。新增提示不可用时保留原有审查，不改变关闭或发布决策。 */
export function acceptanceCoverage(input: CoverageInput) {
  try {
    const index = indexEvidence(input);
    const items = input.task.acceptance_criteria.map(item => assess(item, input, index));
    const supported = items.filter(item => item.state === "supported").length;
    const partial = input.execution.truncated || input.checks?.truncated ||
      items.some(item => item.kind === "unknown" || !index.requirements.has(item.acceptance_id)
        || item.checks.some(c => c.state === "passed" && !c.run_id));
    return { version: 1, completeness: partial ? "partial" : "complete", total: items.length,
      supported, gap_count: items.length - supported, items } as const;
  } catch {
    return unknown;
  }
}

/** 优先展示最多三条缺口，按实际 UTF-8 字节数限制新增字段。省略行数与输入截断分开报告。 */
export function compactAcceptanceCoverage(value: unknown) {
  if (value === undefined) return undefined;
  try {
    const full = value as ReturnType<typeof acceptanceCoverage>;
    if (full.version !== 1 || full.completeness === "unknown" || !Array.isArray(full.items)
      || full.items.length !== full.total || full.supported + full.gap_count !== full.total) return unknown;
    const { version, completeness, total, supported, gap_count, items } = full;
    const gaps = [];
    priorityScan: for (const priority of priorities) for (const item of items) {
      if (item.state !== priority) continue;
      const { acceptance_id, state, execution, freshness, observed, missing, next } = item;
      const check = item.checks.find(c => c.state === execution);
      gaps.push({ acceptance_id, state, execution, freshness, observed, missing, next,
        ...(check ? { check_id: check.check_id, run_id: check.run_id } : {}) });
      if (gaps.length === 3) break priorityScan;
    }
    // 只裁剪副本，避免影响后续完整视图。
    const output = { version, completeness, total, supported, gap_count, gaps, omitted_gaps: 0 };
    do {
      output.omitted_gaps = gap_count - output.gaps.length;
      if (Buffer.byteLength(JSON.stringify({ acceptance_coverage: output })) <= 2048) return output;
    } while (output.gaps.pop());
    return unknown;
  } catch {
    return unknown;
  }
}
