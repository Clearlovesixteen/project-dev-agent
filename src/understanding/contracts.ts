import { z } from "zod";
import { IdSchema } from "../domain/common.js";
import { ConcretePath, HASH } from "./fields.js";
export { ConcretePath, HASH, ShortText } from "./fields.js";
export { ModelRecordInput, SavedModelSchema, type SavedModel } from "./model-contracts.js";

export const MAP_DIR = ".project-dev/local/understanding";
export const FileSchema = z.object({
  path: ConcretePath, sha256: HASH, bytes: z.number().int().nonnegative(), module: z.string(),
  role: z.enum(["entry", "page", "shared", "api", "test", "config", "document", "source"]),
  imports: z.array(z.object({ specifier: z.string().max(300), target: ConcretePath.nullable(), line: z.number().int().positive() }).strict()).max(40),
  imports_truncated: z.boolean(),
  stat_signature: HASH.optional(),
  symbols: z.array(z.string().max(96)).max(40).optional(), identifiers: z.array(z.string().max(96)).max(160).optional(), identifiers_truncated: z.boolean().optional(),
  package: z.object({ dependencies: z.array(z.object({ name: z.string().max(200), declared: z.string().max(200) }).strict()).max(120),
    scripts: z.array(z.string().max(100)).max(40), truncated: z.boolean() }).strict().optional(),
}).strict();
export type MapFile = z.infer<typeof FileSchema>;
export const MapSchema = z.object({
  schema_version: z.literal(1), project: z.string(), repo_identity: z.string(), scan_id: HASH,
  head: z.string().nullable(), scanned_at: z.string(), config_hash: HASH, chunks: z.array(HASH).max(2_000),
  coverage: z.object({ discovered: z.number(), indexed: z.number(), excluded: z.number(), unreadable: z.number(),
    unsupported: z.number(), reused: z.number(), complete: z.boolean(),
    content_reused: z.number().nonnegative().optional(), read_files: z.number().nonnegative().optional(), read_bytes: z.number().nonnegative().optional() }).strict(),
  diagnostics: z.array(z.object({ code: z.string(), message: z.string().max(500) }).strict()).max(100),
}).strict();
export type ProjectMap = z.infer<typeof MapSchema>;
export const ScanInput = z.object({}).strict();
export const ContextInput = z.object({ query: z.string().trim().max(2_000).default(""), paths: z.array(ConcretePath).max(30).default([]).describe("每次最多 30 条路径，超出时分组查询"),
  task_id: IdSchema.optional().describe("紧凑实现视图中可传本聊天已知的活跃任务 ID，以便核对已登记的修改、保护和测试位置"),
  view: z.enum(["compact", "full"]).default("full").describe("日常实现查询使用 compact，只展开命中来源与模型入口；full 保留完整查询结构"),
  feature_map: z.boolean().optional().describe("显式传 true，按当前路径、查询或模型返回 feature_map_v1。仅导航到已有入口、条件、流程、预期与测试，缺失或冲突见 gaps"),
  modules: z.array(z.string().max(200)).max(20).default([]), limit: z.number().int().min(1).max(20).default(10),
  model_offset: z.number().int().min(0).max(200).default(0).describe("模型列表的分页起点；使用上次返回的 next_model_offset"),
  relation_depth: z.number().int().min(1).max(2).default(1).describe("业务关系展开层数，默认一层，最多两层；超出预算会明确截断"),
  model_id: IdSchema.optional().describe("按 ID 单独读取一个模型的完整详情，仍执行来源排除和版本核验"),
  model_revision: z.number().int().positive().optional().describe("读取详情时核对摘要中的修订号，防止两次查询间内容变化"),
  model_snapshot_id: HASH.optional().describe("只读查看指定共享候选，用于人工核对冲突，不作为当前适用模型"),
  rule_ids: z.array(IdSchema).min(1).max(20).optional().describe("配合 model_id 只读取所需规则、关联关系及证据；省略则返回完整详情"),
  code_locations: z.array(z.object({ path: ConcretePath, symbol: z.string().trim().min(1).max(180) }).strict()).min(1).max(8).optional()
    .describe("单独查询指定符号的声明或显式导入、重导出路径，修改时使用实际声明位置"),
}).strict().superRefine((value, ctx) => {
  if (value.task_id && (value.view !== "compact" || value.model_id || value.code_locations))
    ctx.addIssue({ code: "custom", message: "任务计划位置只随 compact 实现视图返回" });
  if ((value.rule_ids || value.model_snapshot_id) && !value.model_id) ctx.addIssue({ code: "custom", message: "按规则或快照读取需要 model_id" });
  if (value.code_locations && value.model_id) ctx.addIssue({ code: "custom", message: "代码位置查询与模型详情分开调用" });
  // 代码位置查询不读取模型，不能为了生成导航改变它的读取范围。
  if (value.code_locations && value.feature_map) ctx.addIssue({ code: "custom", message: "功能地图随实现查询或模型详情返回，与代码位置查询分开调用" });
});
