import type { MapFile } from "../understanding/contracts.js";
import type { auditModels } from "../understanding/model-audit.js";
import type { materializeModel } from "../understanding/model-view.js";

type View = Awaited<ReturnType<typeof materializeModel>>;
type Model = Exclude<View, { schema_version: 1 }>;
type Rule = Model["rules"][number];
type FileHit = Pick<MapFile, "path" | "role" | "imports"> & { source_state: string };

const boundary = "仅供定位。流程来自模型，条件和预期来自规则。请核对源码与测试，不代表规则已批准、测试已通过或允许写入。";
const base = { schema_version: 1, effective: false, boundary, truncated: false };

export function missingFeature(gap: string) {
  return { ...base, status: gap === "no_match" ? "no_match" : "needs_review", gaps: [gap] };
}

/** 只使用本轮已读的直接命中模型。不读文件、不展开图，也不从同名文件、关联方向或排序推断操作。 */
export function featureMap(input: {
  views: View[]; audit: ReturnType<typeof auditModels>; index: ReadonlyMap<string, MapFile>; files: FileHit[];
  paths: string[]; terms: string[]; modules: string[]; state: string; byId: boolean;
}) {
  const { views, audit, index, files, paths, terms, modules, state, byId } = input;
  if (state !== "indexed") return missingFeature(state);
  if (!byId && !paths.length && !terms.length && !modules.length) return missingFeature("target_required");
  const hits: { model: Model; rule: Rule; score: number }[] = [];
  for (const model of views) {
    if (model.schema_version === 1 || modules.length && !modules.includes(model.module)) continue;
    const title = [model.title, ...model.flows.map(flow => flow.name)].join(" ").toLowerCase();
    for (const rule of model.rules) {
      // 范围命中只提供模型入口；指定文件必须命中规则自己的证据，不能借同目录或关系目标替代。
      const sources = model.sources.filter(source => rule.source_ids.includes(source.id));
      if (paths.length && !sources.some(source => source.kind !== "task"
        && paths.some(path => source.path === path || source.path.startsWith(path + "/")))) continue;
      const text = [rule.id, rule.description, rule.semantics?.action, rule.semantics?.expected,
        ...rule.conditions, ...(rule.bindings ?? []).map(binding => binding.symbol),
        ...sources.map(source => source.kind === "code" ? source.path : "")].join(" ").toLowerCase();
      // 同一弹窗可能有保存和删除等不同动作。只有页面名相同且动作不符时继续原检索。
      if (terms.some(term => !text.includes(term) && !title.includes(term))) continue;
      hits.push({ model, rule, score: terms.filter(term => text.includes(term)).length });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  const hit = hits[0];
  if (!hit) return missingFeature(views.length ? "target_or_evidence_mismatch" : "no_match");
  if (hits[1]?.score === hit.score) return missingFeature("ambiguous_rule");
  const { model, rule } = hit;
  const details_request = { model_id: model.id, model_revision: model.revision, rule_ids: [rule.id] };
  const review = (gap: string) => ({ ...missingFeature(gap), details_request });
  if (model.status !== "candidate" || rule.freshness !== "current") return review("source_needs_review");
  if (rule.basis !== "observed") return review("behavior_not_observed");
  if (audit.truncated) return review("audit_truncated");
  if (audit.findings.some(item => ["rule_conflict", "behavior_divergence"].includes(item.kind)
    && item.refs.some(ref => ref.model_id === model.id && ref.rule_id === rule.id))) return review("rule_conflict");

  // 符号定位沿用已核验的绑定和该文件中的引用行；没有绑定时只列明确引用的页面或测试来源。
  const sources = model.sources.filter(source => source.kind === "code" && rule.source_ids.includes(source.id));
  if (!sources.length || sources.some(source => source.kind !== "code" || index.get(source.path)?.sha256 !== source.sha256))
    return review("source_not_indexed");
  const locations = (role: "entry" | "test") => {
    const bindings = rule.bindings?.filter(binding => binding.role === role && !binding.planned
      && binding.resolution === "resolved" && rule.binding_states?.some(item => item.id === binding.id && item.state === "current")) ?? [];
    return sources.flatMap(source => {
      if (source.kind !== "code") return [];
      const fileRole = index.get(source.path)?.role;
      const binding = bindings.find(item => item.path === source.path && item.source_ids.includes(source.id));
      if (!binding && (bindings.length || !(fileRole === role || role === "entry" && fileRole === "page"))) return [];
      return [{ path: source.path, line: source.line, source_id: source.id,
        ...(binding ? { via: "binding", binding_id: binding.id, symbol: binding.symbol } : { via: "source" }) }];
    });
  };
  const entries = locations("entry"), tests = locations("test"), gaps: string[] = [];
  if (!entries.length) gaps.push("entry_missing");
  // 测试直接导入入口可以帮助导航，但不能证明它覆盖这条规则。只在本轮已读测试中查找。
  const imports = tests.length ? [] : files.flatMap(file => {
    if (file.role !== "test" || file.source_state !== "current") return [];
    const match = file.imports.find(item => entries.some(entry => entry.path === item.target));
    return match ? [{ path: file.path, line: match.line, via: "direct_import" }] : [];
  });
  if (!tests.length) gaps.push(imports.length ? "test_import_only" : "test_missing");
  // flows 没有规则外键。保留唯一流程的原顺序并单列在模型层，不拼接多个流程或把最后一步当作预期。
  const model_flow = model.flows.length === 1 ? model.flows[0] : undefined;
  if (!model_flow) gaps.push(model.flows.length ? "ambiguous_flow" : "flow_missing");
  if (!rule.semantics) gaps.push("action_or_expected_missing");
  const navigation = { ...base, details_request, entries: entries.slice(0, 2), tests: [...tests, ...imports].slice(0, 2) };
  const result = { ...navigation, status: gaps.length ? "needs_review" : "candidate", gaps, basis: rule.basis,
    description: rule.description, conditions: rule.conditions, exceptions: rule.exceptions, model_flow,
    action: rule.semantics?.action, when: rule.semantics?.when, expected: rule.semantics?.expected,
    truncated: entries.length > 2 || tests.length + imports.length > 2 };
  // 整组保留条件和例外。超预算时优先保留定位与详情入口，绝不截成半条规则。
  if (Buffer.byteLength(JSON.stringify(result)) <= 2_000) return result;
  const brief = { ...review("details_required"), truncated: true };
  const located = { ...navigation, ...brief };
  return Buffer.byteLength(JSON.stringify(located)) <= 2_000 ? located : brief;
}
