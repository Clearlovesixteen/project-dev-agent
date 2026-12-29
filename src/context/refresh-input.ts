import { z } from "zod";
import { digest } from "../knowledge/document.js";
import { MAP_DIR } from "../understanding/contracts.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
// 仅保存不可变分块及其行号，过期复核不保存查询正文、源码、路径或模型内容。
export const RefreshProof = z.object({
  scan: hash, shared: hash, local: hash,
  sources: z.array(z.tuple([hash, z.number().int().nonnegative().max(2000)])).min(1).max(24),
  // 记录最终交付的文件在 sources 中的下标。旧证明缺此字段时可读，但不能续用。
  delivered: z.array(z.number().int().min(0).max(23)).min(1).max(24).optional(),
}).strict();
export type RefreshProof = z.infer<typeof RefreshProof>;
const pending = new WeakMap<object, RefreshProof>();

/** 对照共享库的事务和项目身份。轻量视图的状态名称与完整视图不同，不能比较展示文案。 */
export function sharedVersion(value: { project_id?: unknown; transaction_id?: unknown }) {
  return digest(JSON.stringify([value.project_id ?? null, value.transaction_id ?? null]));
}

/** 按已有的真实读取收集证据，不再对选中文件发起一次读取，也不改变工具响应。 */
export function rememberRefresh(data: object, original: object, files: ReadonlyMap<string, string>,
  chunks: ReadonlyMap<string, string> = new Map()): void {
  pending.delete(data);
  const result = original as Record<string, unknown>;
  const knowledge = result.project_knowledge as Record<string, unknown> | undefined;
  const snapshot = result.snapshot as { coverage?: { complete?: boolean } } | undefined;
  if (!snapshot?.coverage?.complete || result.context_query_kind !== "implementation" || !["indexed", "needs_review"].includes(String(result.state))
    || !hash.safeParse(result.scan_id).success || !knowledge || knowledge.state === "unavailable"
    || !files.size || files.size > 24 || !chunks.size) return;
  // 读取过的候选项可能因响应预算而被裁剪。只有最终 files 明确展示，且原始结果与实际读取一致的文件才可作为写入目标。
  // 紧凑投影若缺少状态，须回查本轮原始条目的 current，不能把未标明状态当作有效。
  const shown = (data as { files?: unknown }).files;
  if (!Array.isArray(shown) || !Array.isArray(result.files)) return;
  const current = new Set(result.files.filter(item => item?.source_state === "current" &&
    typeof item.path === "string" && files.has(item.path) && files.get(item.path) === item.sha256).map(item => item.path));
  const visible = new Set(shown.filter(item => item && current.has(item.path) && files.get(item.path) === item.sha256 &&
    (item.source_state === "current" || item.source_state === undefined)).map(item => item.path));
  if (!visible.size) return;
  const remaining = new Map(files), sources: RefreshProof["sources"] = [], delivered: number[] = [];
  // 分块已在原查询核验。仅对确有命中可能的分块解析位置，超限或缺少依据时保留手动增量查询。
  for (const [name, raw] of chunks) {
    if (!remaining.size) break;
    if (!name.startsWith(MAP_DIR + "/chunks/") || ![...remaining.values()].some(value => raw.includes(value))) continue;
    const id = name.slice((MAP_DIR + "/chunks/").length, -5);
    if (!hash.safeParse(id).success || digest(raw) !== id) return;
    let records: Array<{ path: string; sha256: string }>;
    try { records = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(records)) return;
    for (const [index, record] of records.entries()) {
      if (!record?.path || !record.sha256 || remaining.get(record.path) !== record.sha256) continue;
      if (visible.has(record.path)) delivered.push(sources.length);
      sources.push([id, index]); remaining.delete(record.path);
    }
  }
  if (remaining.size || !delivered.length) return;
  // 本地索引必须来自创建上下文时读取的版本，不能在归档期间再读一次然后替换旧证据。
  const local = digest(chunks.get(MAP_DIR + "/models.json") ?? "[]");
  pending.set(data, { scan: String(result.scan_id), shared: sharedVersion(knowledge), local, sources, delivered });
}

/** 只认同一进程中真实 provider 返回的对象，结构相似的历史回放不能换取续用资格。 */
export function takeRefresh(data: object) {
  const proof = pending.get(data);
  pending.delete(data);
  return proof;
}
