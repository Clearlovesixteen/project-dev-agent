import { ProjectFiles } from "../storage/project-files.js";
import { projectContext } from "../understanding/context.js";
import { ContextInput } from "../understanding/contracts.js";
import { scopedKnowledgeSearch } from "../knowledge/search.js";
import { digest } from "../knowledge/document.js";
import { bindWorktree } from "../git/baseline.js";
import { isUsableModelTrust } from "../project-knowledge/model-trust.js";
import { readProjectKnowledge } from "../project-knowledge/service.js";
import { loadConfig } from "../knowledge/config.js";
import { modelVisible, worktreeModel } from "../project-knowledge/worktree-models.js";
import { boundedSummary } from "./summary.js";
import { compactKnowledge, previewEntries } from "./compact-knowledge.js";
import { searchSupportContext } from "../knowledge/support-context.js";
import type { ToolResult } from "../domain/result.js";
import { timed } from "../observability/timings.js";
import { rememberRefresh } from "./refresh-input.js";
import { implementationContextReady } from "./implementation-status.js";

/** 单次上下文查询共享只读文件结果，按读取上限分键，避免跨请求缓存过期源码。 */
function requestFiles(files: ProjectFiles, sources: Map<string, string>, chunks: Map<string, string>): ProjectFiles {
  const cache = new Map<string, Promise<string>>();
  return new Proxy(files, {
    get(target, property, receiver) {
      if (property !== "read") return Reflect.get(target, property, receiver);
      return (relative: string, maximum = 32_768) => {
        const key = `${relative}\0${maximum}`;
        const current = cache.get(key);
        if (current) return current;
        const pending = target.read(relative, maximum).then(text => {
          // 仅本次请求中使用；刷新依据来自本次实际读取，不能另读一份已变动的源码替代。
          if (relative.startsWith(".project-dev/local/understanding/chunks/")
            || relative === ".project-dev/local/understanding/models.json") chunks.set(relative, text);
          else if (!relative.startsWith(".project-dev/")) sources.set(relative, digest(text));
          return text;
        });
        cache.set(key, pending);
        return pending;
      };
    },
  });
}

/** 查询类型由服务根据请求判定，便于修改前检查区分开发依据与只读详情。 */
export async function provideContext(files: ProjectFiles, input: unknown) {
  const sources = new Map<string, string>(), chunks = new Map<string, string>();
  files = requestFiles(files, sources, chunks);
  const request = ContextInput.parse(input);
  // 本地结构和共享知识独立降级，查询不创建共享知识库。
  let project_knowledge: Awaited<ReturnType<typeof readProjectKnowledge>> | undefined;
  try { project_knowledge = await timed("knowledge", async () => readProjectKnowledge(await bindWorktree(files.root), request.model_id ? { modelId: request.model_id, relationDepth: request.relation_depth } : {})); }
  catch (error) { project_knowledge = { state: "unavailable", snapshot_count: 0, message: error instanceof Error ? error.message : String(error) }; }
  if (project_knowledge?.selected_models?.length) {
    const { config } = await loadConfig(files);
    project_knowledge = { ...project_knowledge, selected_models: project_knowledge.selected_models.filter(snapshot => {
      // 完整响应也会返回 selected_models，撤回的模型正文须在这层一并过滤。
      if (!isUsableModelTrust(snapshot.trust)) return false;
      const model = worktreeModel(files.root, snapshot.content, snapshot.model_id);
      return model && modelVisible(model, config);
    }) };
  }
  const context_query_kind = request.model_id ? "model_details" : request.code_locations ? "code_locations" : "implementation";
  const compactView = request.view === "compact" && context_query_kind === "implementation";
  // 两条只读查询共用本轮模型视图，各自实时核验来源；独立文件等待不再串行叠加。
  const lookupKnowledge = async () => {
    let knowledge: ToolResult | undefined;
    let allowedPaths: string[] = [];
    if (request.query || request.paths.length || request.modules.length) {
      try {
        const scoped = await scopedKnowledgeSearch(files, { query: request.query, paths: request.paths, modules: request.modules, limit: 3 }, project_knowledge ? async () => project_knowledge! : undefined);
        knowledge = scoped.result;
        allowedPaths = scoped.paths;
      } catch (error) {
        if (!compactView) throw error;
        knowledge = { outcome: "error", code: "KNOWLEDGE_UNAVAILABLE", diagnostics: [{ code: "KNOWLEDGE_UNAVAILABLE", message: "本次知识查询未能完成" }] };
      }
    }
    // 排除范围和不可用规则仍不触发历史/纠正检索，避免并发扩大读取范围。
    const support = compactView && knowledge && knowledge.code !== "PATHS_EXCLUDED" && knowledge.outcome !== "error"
      ? await searchSupportContext(files, request.query, allowedPaths, 3, true) : undefined;
    return { knowledge, allowedPaths, support };
  };
  const [context, { knowledge, allowedPaths, support }] = await Promise.all([
    projectContext(files, request, project_knowledge), lookupKnowledge(),
  ]);
  const data = { ...context, context_query_kind, ...(knowledge ? { knowledge_context: knowledge.data } : {}), ...(project_knowledge ? { project_knowledge } : {}) };
  // 续用元数据不写入面向模型的响应，也不改变 context_id。
  const finish = <T extends object>(value: T): T => {
    if (implementationContextReady(data)) rememberRefresh(value, data, sources, chunks);
    return value;
  };
  // 规则、纠正与历史共用详情查询的匹配逻辑，仅 compact 分摊载荷和读取预算。
  if (compactView) {
    const knowledge_context = compactKnowledge(knowledge, support, support ? request.paths.length - allowedPaths.length : 0);
    const indexed = "implementation_context" in context ? context : undefined;
    const unindexed = previewEntries(indexed?.unindexed_paths ?? [], 1_200);
    const view = indexed?.implementation_view_v1;
    const viewBytes = view ? Buffer.byteLength(JSON.stringify(view)) : 0;
    // 功能地图只在显式请求时占用紧凑视图预算，不另开检索或扩大响应上限。
    const feature = "feature_map_v1" in context ? context.feature_map_v1 : undefined;
    const featureBytes = feature ? Buffer.byteLength(JSON.stringify({ feature_map_v1: feature })) : 0;
    const compact = JSON.parse(boundedSummary(data, 10_850 - viewBytes - featureBytes - Buffer.byteLength(JSON.stringify(knowledge_context)) - Buffer.byteLength(JSON.stringify(unindexed.items))));
    const { candidates, ...implementation } = compact.implementation;
    const original = indexed?.implementation_context?.implementation_candidates;
    const omitted = Math.max(0, (original?.eligible_count ?? 0) - candidates.length);
    const coverageUnknown = !!original?.coverage_unknown || indexed?.snapshot?.coverage.complete !== true || data.state === "needs_rescan" || !!indexed?.unindexed_paths?.length;
    const reviews = project_knowledge?.rule_reviews;
    const viewTruncated = view && [view.modify, view.reuse, view.protect, view.verify, view.inspect, view.preserved_behaviors].some(group => group.omitted > 0);
    const summary = { state: data.state, scan_id: compact.scan_id, context_query_kind,
      ...(view ? { implementation_view_v1: view } : {}),
      ...(feature ? { feature_map_v1: feature } : {}),
      ...(indexed?.implementation_context ? { implementation_context: { ...implementation, implementation_candidates: { candidates, shown: candidates.length,
        omitted, coverage_unknown: coverageUnknown, truncated: omitted > 0 } } } : {}),
      files: compact.files, models: compact.models, review_candidates: compact.review_candidates, knowledge_context, business_links: compact.business_links,
      unindexed_paths: unindexed.items, unindexed_paths_truncated: unindexed.truncated, project_knowledge: compact.project_knowledge,
      ...(reviews ? { rule_reviews: { review_ids: reviews.items.slice(0, 2).map(item => item.review_id), omitted: reviews.omitted + Math.max(0, reviews.items.length - 2) } } : {}),
      projection: "compact", coverage_unknown: coverageUnknown, truncated: compact.truncated || unindexed.truncated || knowledge_context.truncated || !!viewTruncated || !!feature?.truncated || omitted > 0 || !!reviews && reviews.items.length + reviews.omitted > 2,
      next_step: ("next_step" in context ? context.next_step : undefined) ?? "先读命中位置。涉及业务规则时按 model_id 与 rule_ids 展开对应条件和依据。"};
    return finish({ ...summary, provider_version: 1, context_id: digest(JSON.stringify(summary)) });
  }
  return finish({ ...data, provider_version: 1, context_id: digest(JSON.stringify(data)) });
}
