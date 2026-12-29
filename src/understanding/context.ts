import { timed } from "../observability/timings.js";
import { implementationContext } from "../quality/implementation-context.js";
import { ProjectFiles } from "../storage/project-files.js";
import { digest } from "../knowledge/document.js";
import { loadConfig } from "../knowledge/config.js";
import { bindWorktree, readWorktreeHead } from "../git/baseline.js";
import { ContextInput, type MapFile } from "./contracts.js";
import { mapFiles, readMap } from "./store.js";
import { excluded, mapConfigHash, safeSource } from "./scan.js";
import { AppError } from "../domain/error.js";
import { ModelEvidence, sourcePath } from "./model-evidence.js";
import { businessScenarios } from "../quality/scenarios.js";
import { impactCandidates } from "../quality/impact.js";
import { auditModels } from "./model-audit.js";
import { materializeModel, modelPreview, selectModelRules } from "./model-view.js";
import { queryRanking } from "./retrieval.js";
import { businessGraph } from "./business-graph.js";
import { codeLocations } from "./code-locations.js";
import { readModelSnapshot, type ProjectKnowledgeStatus } from "../project-knowledge/service.js";
import { modelVisible, readWorktreeModels, worktreeModel } from "../project-knowledge/worktree-models.js";
import { ImplementationView } from "../context/implementation-view.js";
import { addTaskLocations } from "../context/plan-locations.js";
import type { SavedModel } from "./model-contracts.js";

export function intersects(a: string, b: string): boolean { return a === b || a.startsWith(b + "/") || b.startsWith(a + "/"); }
export function moduleSummary(entries: MapFile[]) {
  const groups = new Map<string, { module: string; files: number; roles: Record<string, number>; examples: string[] }>();
  for (const entry of entries) {
    const group = groups.get(entry.module) ?? { module: entry.module, files: 0, roles: {}, examples: [] };
    group.files++; group.roles[entry.role] = (group.roles[entry.role] ?? 0) + 1;
    if (group.examples.length < 3) group.examples.push(entry.path);
    groups.set(entry.module, group);
  }
  return [...groups.values()].sort((a, b) => a.module.localeCompare(b.module));
}
export async function projectContext(files: ProjectFiles, input: unknown, knowledge?: ProjectKnowledgeStatus) {
  const request = ContextInput.parse(input), map = await readMap(files);
  // 默认查询不加载导航模块。显式请求也只复用本轮已选中的模型、文件及核验结果。
  const navigation = request.feature_map ? await import("../context/feature-map.js") : undefined;
  if (!map) return { state: "not_scanned", files: [], models: [], modules: [],
    ...(navigation ? { feature_map_v1: navigation.missingFeature("not_scanned") } : {}), next_step: "请运行 project_scan 建立本地项目结构索引。" };
  const { config } = await loadConfig(files);
  const paths = request.paths.filter((path) => !excluded(path, config));
  if (request.paths.length && !paths.length) return { state: "paths_excluded", files: [], models: [], modules: [],
    ...(navigation ? { feature_map_v1: navigation.missingFeature("paths_excluded") } : {}) };
  const entries = (await timed("index", () => mapFiles(files, map))).filter((entry) => !excluded(entry.path, config));
  if (request.code_locations) {
    const stale = await readWorktreeHead(files.root) !== map.head || await mapConfigHash(files, config) !== map.config_hash;
    const locations = stale ? [] : await codeLocations(files, config, entries, request.code_locations);
    return { state: stale || locations.some(item => item.state === "stale") ? "needs_rescan" : locations.every(item => item.state === "resolved") ? "indexed" : "partial",
      files: [], models: [], modules: [], code_locations: locations,
      limitation: "仅在当前结构快照内追踪显式导入和重导出。动态引用、通配重导出、歧义及未索引内容保留待核对。" };
  }
  const terms = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(request.query.toLowerCase())].filter((term) => term.isWordLike).map((term) => term.segment).slice(0, 50);
  // 同一个模型的正文只转小写一次，评分口径与原检索一致。
  const score = (text: string) => {
    const normalized = text.toLowerCase();
    return terms.filter(term => normalized.includes(term)).length;
  };
  const ranking = queryRanking(request.query, map);
  const matched = entries.filter((entry) => (!paths.length || paths.some((path) => intersects(path, entry.path))) && (!request.modules.length || request.modules.includes(entry.module)))
    .map((entry) => ({ entry, score: ranking.rank(entry, request.query).score }))
    .filter((entry) => !terms.length || paths.length || request.modules.length || entry.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  const selected = matched.slice(0, request.limit).map(({ entry }) => ({ entry, relation: "matched" }));
  const seeds = new Set(selected.map(({ entry }) => entry.path)), used = new Set(seeds);
  // Direct imports and direct consumers only. They are review leads, not proof of a required change.
  const targets = new Set(selected.flatMap(({ entry }) => entry.imports.flatMap((item) => item.target ? [item.target] : [])));
  let relatedTotal = 0;
  for (const entry of entries) {
    if (used.has(entry.path)) continue;
    const relation = targets.has(entry.path) ? "direct_import" : entry.imports.some((item) => item.target && seeds.has(item.target)) ? "direct_consumer" : null;
    if (!relation) continue;
    relatedTotal++;
    if (selected.length < request.limit + 10) { selected.push({ entry, relation }); used.add(entry.path); }
  }
  const freshness = new Map<string, { sha256: string | null; state: string }>();
  const check = async (path: string, expected: string) => {
    let actual = freshness.get(path);
    if (!actual) {
      try { actual = { sha256: digest(await safeSource(files, path, config)), state: "readable" }; }
      catch { actual = { sha256: null, state: "missing_or_unreadable" }; }
      freshness.set(path, actual);
    }
    return actual.sha256 === expected ? "current" : actual.sha256 ? "changed" : actual.state;
  };
  // 用有界并行读取消除逐文件等待；仍按相关性顺序应用原有响应预算。
  const fileResults = await timed("sources", async () => {
    const results = [];
    let bytes = 0;
    if (!request.model_id) for (let offset = 0; offset < selected.length; offset += 6) {
      const group = await Promise.all(selected.slice(offset, offset + 6).map(async ({entry, relation}) => ({
        ...entry, relation, source_state: await check(entry.path, entry.sha256),
        imports: entry.imports.slice(0, 12), imports_truncated: entry.imports_truncated || entry.imports.length > 12,
      })));
      for (const result of group) {
        bytes += Buffer.byteLength(JSON.stringify(result));
        if (bytes > 40_000) return results;
        results.push(result);
      }
    }
    return results;
  });
  const worktree = await readWorktreeModels(files, knowledge, request.model_id);
  const eligibleModels = worktree.models.filter(model => modelVisible(model, config));
  const reviewCandidates = worktree.reviewCandidates.filter(model => {
    if (!modelVisible(model, config)) return false;
    const module = knowledge?.modules?.find(item => item.model_id === model.id);
    return !module?.reasons.some(reason => {
      const path = reason.startsWith("source_missing:") ? reason.slice("source_missing:".length) : undefined;
      return !!path && excluded(path, config);
    });
  });
  const index = new Map(entries.map((entry) => [entry.path, entry]));
  const evidence = new ModelEvidence(files, config, index, map.repo_identity);
  const projection = request.view === "compact" && !request.model_id && process.env.PROJECT_DEV_IMPLEMENTATION_VIEW !== "off"
    ? new ImplementationView() : undefined;
  const visible = (path: string) => !excluded(path, config);
  // 关系仅引用当前可用模型。用待复核副本作目标会使已失效的跨模型关联看起来仍然有效。
  const materialize = (model: SavedModel) => materializeModel(model, evidence, eligibleModels);
  // 详情单独返回，容量由模型存储的 64 KiB 上限约束；不能借 ID 绕过来源排除规则。
  if (request.model_id) {
    const selection = knowledge?.modules?.find(item => item.model_id === request.model_id);
    const historical = !!request.model_snapshot_id;
    const candidate = request.model_snapshot_id
      ? await readModelSnapshot(await bindWorktree(files.root), request.model_id, request.model_snapshot_id) : undefined;
    const model = candidate ? worktreeModel(files.root, candidate.content, request.model_id)
      : eligibleModels.find(entry => entry.id === request.model_id) ?? reviewCandidates.find(entry => entry.id === request.model_id);
    if (!model && !historical && selection && selection.state !== "matched") {
      return { state: "needs_review", files: [], models: [], modules: [], scan_id: map.scan_id,
        ...(navigation ? { feature_map_v1: navigation.missingFeature("needs_review") } : {}),
        model_selection: selection, next_step: "按 model_snapshot_id 查看候选，核对当前源码后再修订。" };
    }
    if (!model) throw new AppError("PROJECT_MODEL_NOT_FOUND", "未找到可访问的业务模型，请重新查询当前模型列表");
    if (!modelVisible(model, config)) throw new AppError("PROJECT_MODEL_NOT_FOUND", "该模型的来源不在当前项目查询范围内");
    if (request.model_revision !== undefined && model.revision !== request.model_revision) throw new AppError("PROJECT_MODEL_REVISION_CONFLICT", "模型已更新，请读取最新摘要后再获取详情");
    const materialized = await materialize(model);
    const reviewOnly = historical || knowledge?.state === "unavailable" || reviewCandidates.some(entry => entry.id === model.id);
    const detail = selectModelRules(reviewOnly ? { ...materialized, status: "needs_review" } : materialized, request.rule_ids);
    const indexedVersions = new Map(entries.map((entry) => [entry.path, entry.sha256]));
    const pathStates = await Promise.all(model.related_paths.map(async (path) => {
      if (indexedVersions.has(path)) return evidence.pathState(path, indexedVersions.get(path)!);
      // 已从索引移除的缺失来源需要修订模型；重复扫描不能恢复它。只有仍可读的未索引文件需要重扫。
      return await evidence.pathState(path, "") === "changed" ? "unindexed" : "missing_after_scan";
    }));
    const stale = await readWorktreeHead(files.root) !== map.head
      || await mapConfigHash(files, config) !== map.config_hash || pathStates.some((state) => state !== "current" && state !== "missing_after_scan");
    const state = stale ? "needs_rescan" : detail.status === "needs_review" ? "needs_review" : map.coverage.complete ? "indexed" : "partial";
    const model_audit = auditModels(eligibleModels, new Set([model.id]));
    return { state, scan_id: map.scan_id,
      files: [], modules: [], models: [{ ...detail, ...(reviewOnly ? { review_only: true } : {}), ...(historical ? { historical_snapshot_id: request.model_snapshot_id } :
        worktree.snapshotIds.has(model.id) ? { current_snapshot_id: worktree.snapshotIds.get(model.id) } : {}) }],
      models_truncated: detail.content_truncated, next_model_offset: null,
      model_audit,
      ...(navigation && { feature_map_v1: navigation.featureMap({ views: [detail], audit: model_audit, index,
        files: [], paths, terms, modules: request.modules, state, byId: true }) }),
      business_graph: businessGraph(eligibleModels, new Set([model.id]), request.relation_depth),
      ...(request.rule_ids && !reviewOnly ? { business_checks: businessScenarios([detail]) } : {}),
      report: ".project-dev/local/understanding/report.html", limitations: "模型仍是候选。请核对当前源码、适用范围和待确认问题，不能把来源匹配当成业务结论已确认。" };
  }
  const head = await readWorktreeHead(files.root);
  const stale = head !== map.head || await mapConfigHash(files, config) !== map.config_hash || fileResults.some((entry) => entry.source_state !== "current");
  if (projection && request.task_id && !stale && map.coverage.complete) {
    try { await addTaskLocations(projection, files.root, request.task_id, eligibleModels, knowledge, evidence, visible); }
    catch (error) { projection.gap(error instanceof AppError ? error.code : "task_plan_unavailable"); }
  }
  const rankModels = (pool: SavedModel[]) => pool.filter((model) => !paths.length
    || [...model.scope, ...model.related_paths, ...model.sources.flatMap((source) => { const path = sourcePath(source); return path ? [path] : []; })].some((candidate) => paths.some((path) => intersects(candidate, path))))
    .filter((model) => !request.modules.length || request.modules.includes(model.module))
    .map((model) => ({ model, score: score(JSON.stringify([model.title, model.summary, model.entities, model.rules, model.flows, model.questions, model.related_paths, model.schema_version !== 1 ? model.relations : []])) }))
    .filter((item) => !terms.length || paths.length || request.modules.length || item.score > 0)
    .sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id));
  const directModels = rankModels(eligibleModels);
  const reviewRanked = rankModels(reviewCandidates);
  const directIds = new Set(directModels.map((item) => item.model.id));
  const graph = businessGraph(eligibleModels, directIds, request.relation_depth);
  const relationIds = new Set(graph.nodes.map(node => node.id).filter(id => !directIds.has(id)));
  const rankedModels = [...directModels, ...eligibleModels.filter((model) => !directIds.has(model.id) && relationIds.has(model.id))
    .sort((a, b) => a.id.localeCompare(b.id)).map((model) => ({ model, score: 0 }))];
  // 完整列表兼容原有复核入口。日常紧凑查询仅返回复核入口及修订号，避免旧规则正文进入生码上下文。
  if (request.view === "full" && !rankedModels.length) rankedModels.push(...reviewRanked);
  const reviewViews = reviewRanked.slice(0, 5).map(({ model }) => ({
    id: model.id, revision: model.revision, title: model.title, status: "needs_review", effective: false, review_only: true,
    details_request: { model_id: model.id, model_revision: model.revision },
  }));
  const modelResults: Record<string, unknown>[] = [];
  const directViews: Awaited<ReturnType<typeof materializeModel>>[] | undefined = navigation ? [] : undefined;
  let modelBytes = 2;
  const page = rankedModels.slice(request.model_offset, request.model_offset + 5);
  for (const { model } of page) {
    const view = await materialize(model);
    const reviewOnly = reviewCandidates.some(candidate => candidate.id === model.id);
    // 通过关联边扩展出的模型和仅供复核的历史记录都不能成为操作入口。
    if (directViews && !reviewOnly && directIds.has(model.id)) directViews.push(view);
    const full = reviewOnly ? { ...view, status: "needs_review", review_only: true } : view;
    const details_request = { model_id: model.id, model_revision: model.revision };
    // 给本页后续摘要预留容量，避免一个大模型截断整个列表，也不截掉业务流程的中间文本。
    const preview = modelPreview(full, request.query, paths);
    if (projection && !reviewOnly && "rules" in preview && Array.isArray(preview.rules))
      projection.addModel(view, new Set(preview.rules.map(rule => rule.id)), visible);
    const detail = { ...full, content_truncated: false, details_request };
    const remaining = page.length - modelResults.length - 1;
    const match_reason = reviewOnly ? "review_candidate" : directIds.has(model.id) ? "direct" : "business_relation";
    const detailResult = { ...detail, match_reason };
    const result = model.schema_version === 1 && modelBytes + 1 + Buffer.byteLength(JSON.stringify(detailResult)) + remaining * 4_500 <= 36_000
      ? detailResult : { ...preview, match_reason };
    const item = worktree.snapshotIds.has(model.id) ? { ...result, current_snapshot_id: worktree.snapshotIds.get(model.id) } : result;
    modelResults.push(item); modelBytes += 1 + Buffer.byteLength(JSON.stringify(item));
  }
  const modules = moduleSummary(entries);
  const implementation = await timed("candidates", () => implementationContext(files, entries, config, paths, request.query, ranking));
  if (projection) {
    projection.addRepository(implementation);
    if (!eligibleModels.length) projection.gap("no_verified_business_model");
    if (stale || !map.coverage.complete) projection.gap(stale ? "index_needs_rescan" : "index_coverage_partial");
    if (knowledge && !["matched", "empty", "not_initialized"].includes(knowledge.state)) projection.gap("model_view_needs_review");
  }
  const state = stale
    ? "needs_rescan"
    : (reviewViews.length || modelResults.some((model) => model.status === "needs_review"))
    ? "needs_review"
    : map.coverage.complete
    ? "indexed"
    : "partial";
  const next_step = state === "needs_rescan"
    ? "当前结构索引已过期或命中来源已变化；先运行 project_scan，再重新查询 project_context。"
    : state === "partial"
    ? "结构索引覆盖不完整；先核对 snapshot.coverage 和 diagnostics，必要时运行 project_scan 后再继续。"
    : state === "needs_review"
    ? "当前查询包含待复核的模型或来源；先按 review_candidates 和 next_step 核对详情，再继续修改。"
    : "先阅读命中源码和 implementation_context，再登记任务范围。";
  const model_audit = auditModels(eligibleModels, new Set(page.map(item => item.model.id)));
  const unindexed_paths = paths.filter((path) => !entries.some((entry) => intersects(path, entry.path)));
  return { state, scan_id: map.scan_id, next_step,
    implementation_context: implementation, ...(projection ? { implementation_view_v1: projection.result() } : {}),
    model_audit,
    ...(navigation && directViews && { feature_map_v1: navigation.featureMap({ views: directViews, audit: model_audit, index,
      files: fileResults, paths, terms, modules: request.modules, state: unindexed_paths.length ? "unindexed_path" : state, byId: false }) }),
    business_graph: graph,
    impact: impactCandidates(entries, eligibleModels, paths.length ? paths : selected.slice(0, request.limit).map(item => item.entry.path)),
    snapshot: { head: map.head, scanned_at: map.scanned_at, coverage: map.coverage }, files: fileResults,
    files_truncated: matched.length > request.limit || relatedTotal > 10 || fileResults.length < selected.length,
    unindexed_paths,
    modules: modules.slice(0, 40), modules_truncated: modules.length > 40,
    models: modelResults, review_candidates: reviewViews, review_candidates_truncated: reviewRanked.length > reviewViews.length, models_truncated: rankedModels.length > request.model_offset + modelResults.length || modelResults.some((model) => model.content_truncated),
    next_model_offset: rankedModels.length > request.model_offset + modelResults.length ? request.model_offset + modelResults.length : null,
    report: ".project-dev/local/understanding/report.html",
    limitations: "结构和字面导入关系用于定位代码，不能覆盖完整的语法树、运行时关系或业务模型。仅对选中来源实时核验；新增文件需要重新扫描。作出判断前，请阅读相关源码、实际安装的组件版本和业务文档。候选模型未经规则确认，也不构成操作授权。" };
}
