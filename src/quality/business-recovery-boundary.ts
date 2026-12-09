import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import type { WorktreeBinding } from "../git/index.js";
import { baselineContent } from "../git/workspace-baseline.js";
import { digest } from "../knowledge/document.js";
import { loadWorktreeModels } from "../project-knowledge/worktree-models.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { loadSymbolIndex } from "../understanding/load-symbol-index.js";
import { safeSource } from "../understanding/scan.js";
import { activeBusinessDeltas, relatedPaths, ruleKey } from "./business-plan-targets.js";

/** 用原任务的 Git 提交及接入时的未提交内容还原差异。旧规则的来源变化只接受能固定到原草案基线的情况。 */
export async function reviewRecoveryBoundary(binding: WorktreeBinding, task: Task, changed: string[]) {
  const deltas = activeBusinessDeltas(task), files = new ProjectFiles(binding.root);
  const refs = deltas.map(delta => delta.input);
  const view = await loadWorktreeModels(binding, files, new Set(refs.map(ruleKey)));
  const verifiedBases = new Set<string>(), selectors = new Map<string, Set<string>>(), tests = new Set<string>();
  const reject = (message: string, path?: string): never => {
    throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", message, path ? { path } : {});
  };
  if (view.knowledge.state === "unavailable") reject("项目模型暂时不可读，请恢复后重新复核。");
  for (const delta of deltas) {
    const { input, before_rule: before } = delta;
    const observed = before && "bindings" in before ? before.bindings ?? [] : [];
    const positions = [...observed, ...(input.proposed_rule?.bindings ?? [])];
    if (!input.new_model && !view.snapshotIds.has(input.model_id)) {
      const module = view.knowledge.modules?.find(item => item.model_id === input.model_id);
      if (module?.state !== "needs_review" || !delta.base_snapshot_id || !module.candidate_snapshot_ids.includes(delta.base_snapshot_id)
        || !module.reasons.length || module.reasons.some(reason => !reason.startsWith("source_changed:") || !positions.some(pos => reason === "source_changed:" + pos.path)))
        reject("原草案的模型基线存在歧义或发生了无关变化，请先核对模型。");
      verifiedBases.add(input.model_id);
    }
    const model = [...view.models, ...view.reviewCandidates].find(item => item.id === input.model_id);
    for (const version of before?.evidence_versions ?? []) {
      // 发布后本地模型可能已经替换来源；原草案的稳定指纹及应用日志仍由 businessDeltaReview 核验。
      const source = model?.schema_version !== 1 && model?.sources.find(item => item.id === version.id);
      if (source && "path" in source && changed.includes(source.path) && !view.snapshotIds.has(input.model_id)
        && digest(await baselineContent(binding, task.baseline_head, source.path, task.workspace_baseline)) !== source.sha256)
        reject("原任务接入时的文件与原规则来源不一致，请核对基线。", source.path);
    }
    for (const pos of positions) {
      if (!changed.includes(pos.path)) continue;
      if (pos.role === "test" && /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(pos.path)) { tests.add(pos.path); continue; }
      const names = selectors.get(pos.path) ?? new Set<string>();
      if (pos.symbol) names.add(pos.symbol);
      selectors.set(pos.path, names);
    }
  }
  const related = relatedPaths([...view.models, ...view.reviewCandidates], refs);
  for (const path of related) if (changed.includes(path) && !selectors.has(path) && !tests.has(path))
    reject("发生改动的关联入口应有对应规则绑定，不能按只读入口核验。", path);
  const { outsideBindings, selectSymbol } = await loadSymbolIndex();
  const supporting = [];
  // 其他已建模规则拥有的绑定继续保护，不能用本次差异说明替代另一条规则的审查。
  const focused = new Set(refs.map(ruleKey)), otherBindings = [...view.models, ...view.reviewCandidates].flatMap(model =>
    model.schema_version === 3 ? model.rules.filter(rule => !focused.has(model.id + "/" + rule.id)).flatMap(rule => rule.bindings ?? []) : []);
  const protectedPaths = otherBindings.filter(item => changed.includes(item.path)).map(item => item.path);
  for (const path of new Set([...selectors.keys(), ...protectedPaths])) {
    const names = selectors.get(path);
    const before = await baselineContent(binding, task.baseline_head, path, task.workspace_baseline);
    const after = await safeSource(files, path, view.config).catch(error => { if (hasCode(error, "ENOENT")) return ""; throw error; });
    for (const other of otherBindings.filter(item => item.path === path)) {
      if (!other.symbol) reject("该文件同时受其他模型规则保护，须先核对对应规则。", path);
      const old = selectSymbol(path, before, other.symbol!), next = selectSymbol(path, after, other.symbol!);
      if (old.resolution !== "resolved" || next.resolution !== "resolved" || !("sha256" in old) || !("sha256" in next) || old.sha256 !== next.sha256)
        reject("其他规则绑定的符号发生变化，须先纳入相应规则审查。", path);
    }
    if (!names) continue;
    if (!names.size) reject("已修改的业务代码需要明确的符号绑定才能核对边界。", path);
    const outside = outsideBindings(path, before, [...names]), current = outsideBindings(path, after, [...names]);
    if (outside === undefined || current === undefined) throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED",
      "无法解析原基线或当前文件的符号范围，请核对绑定。", { path });
    if (outside === current) continue;
    if (related.includes(path) || task.change_items.some(item => item.target_path === path && item.action === "verify"))
      reject("只读核对的关联位置发生了符号外改动，请先处理原规则的关联边界。", path);
    supporting.push({ path, before_fingerprint: outside, after_fingerprint: current });
  }
  return { verifiedBases, supporting: supporting.sort((a, b) => a.path.localeCompare(b.path)) };
}
