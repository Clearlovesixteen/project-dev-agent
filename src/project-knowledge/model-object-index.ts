import { worktreeModel } from "./model-visibility.js";
import { auditKeys, overlapping } from "../understanding/model-audit.js";
import { z } from "zod";
import { digest } from "../knowledge/document.js";
import type { ProjectKnowledgeRepository } from "./repository.js";
import type { ObjectEnvelope, SnapshotPointer } from "./contracts.js";
import type { RepositoryFiles } from "./repository-files.js";

const file = "model-object-index.json";
const schema = z
  .object({
    transaction: z.string(),
    entries: z
      .array(
        z.tuple([
          z.string().regex(/^[a-f0-9]{64}$/),
          z
            .object({
              model: z.string().nullable(),
              targets: z.array(z.string()).max(100),
              keys: z.array(z.string()),
              scope: z.array(z.string()),
              related_paths: z.array(z.string()),
            })
            .strict(),
        ]),
      )
      .max(10000),
    checksum: z.string(),
  })
  .strict();
type Index = z.infer<typeof schema>;
// 每个对象按内容寻址，映射只缓存对象所属模块。工作树指纹与适用性必须每次重新读取。
const memo = new Map<string, Index>();
function remember(root: string, index: Index) {
  memo.delete(root);
  memo.set(root, index);
  if (memo.size > 8) memo.delete(memo.keys().next().value!);
}
async function load(files: RepositoryFiles): Promise<Index | undefined> {
  try {
    const index = schema.parse(JSON.parse(await files.read(file, 2_000_000)));
    if (index.checksum === digest(JSON.stringify([index.transaction, index.entries]))) return index;
  } catch {
    /* 派生索引缺失或损坏时，从事务列出的不可变对象恢复。 */
  }
}
function owner(object: ObjectEnvelope) {
  if (object.object_type !== "module_snapshot")
    return { model: null, targets: [], scope: [], related_paths: [], keys: [] };
  const model = (object.content as { model_id?: unknown }).model_id;
  if (typeof model !== "string" || !model) throw new Error("模块快照缺少模型身份");
  const relations = (object.content as { content?: { relations?: { target_model_id?: unknown }[] } }).content
    ?.relations;
  const targets = Array.isArray(relations)
    ? [...new Set(relations.flatMap((r) => (typeof r?.target_model_id === "string" ? [r.target_model_id] : [])))]
    : [];
  const value = worktreeModel("/", (object.content as { content?: unknown }).content, model);
  return {
    model,
    targets,
    keys: value ? auditKeys(value) : [],
    scope: value?.scope ?? [],
    related_paths: value?.related_paths ?? [],
  };
}
/** 细查某模型时同时保留范围相交且断言或术语可能冲突的模型。 */
export function auditPeers(entries: Index["entries"], id: string) {
  const selected = entries.filter(([, item]) => item.model === id);
  const peers = new Set<string>();
  for (const [, item] of selected) {
    const keys = new Set(item.keys);
    for (const [, peer] of entries)
      if (
        peer.model &&
        !peers.has(peer.model) &&
        overlapping(item, peer) &&
        peer.keys.some((key) => keys.has(key))
      )
        peers.add(peer.model);
  }
  return peers;
}
/** 单个事务下校对对象全集和映射校验和；分窗口读取旧格式，控制冷启动的文件句柄数。 */
export async function modelObjectIndex(
  repo: ProjectKnowledgeRepository,
  pointer: SnapshotPointer,
  ids: string[],
  writing = false,
) {
  let prior = memo.get(repo.files.root);
  if (prior?.transaction !== pointer.transaction_id) prior = (await load(repo.files)) ?? prior;
  if (
    !writing &&
    prior?.transaction === pointer.transaction_id &&
    prior.entries.length === ids.length &&
    prior.entries.every(([id], index) => id === ids[index])
  )
    return prior.entries;
  const known = new Map(prior?.entries);
  const missing = ids.filter((id) => !known.has(id));
  for (let start = 0; start < missing.length; start += 8) {
    const objects = await Promise.all(missing.slice(start, start + 8).map((id) => repo.readObject(id)));
    for (const object of objects) known.set(object.object_id, owner(object));
  }
  const entries: Index["entries"] = ids.map((id) => [id, known.get(id)!]);
  const index = {
    transaction: pointer.transaction_id,
    entries,
    checksum: digest(JSON.stringify([pointer.transaction_id, entries])),
  };
  remember(repo.files.root, index);
  if (writing && ids.length <= 10_000) {
    const value = JSON.stringify(index);
    let old: string | undefined;
    try {
      old = await repo.files.read(file, 2_000_000);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (old === undefined) await repo.files.create(file, value, 2_000_000);
    else if (old !== value) await repo.files.replace(file, value, old, 2_000_000);
  }
  return entries;
}
