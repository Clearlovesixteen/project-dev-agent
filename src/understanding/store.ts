import { z } from "zod";
import { AppError } from "../domain/error.js";
import { ProjectFiles } from "../storage/project-files.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { digest } from "../knowledge/document.js";
import { optional, save } from "../history/store.js";
import { FileSchema, HASH, MAP_DIR, MapSchema, SavedModelSchema, type MapFile, type ProjectMap, type SavedModel } from "./contracts.js";
import { IdSchema } from "../domain/common.js";
import { verifiedJson } from "../storage/validated-json.js";

export { optional, save };
export async function locked<T>(files: ProjectFiles, action: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(files, `${MAP_DIR}/operation.lock`, "PROJECT_MAP_BUSY");
  try { return await action(); } finally { await release(); }
}
export async function readMap(files: ProjectFiles) {
  const raw = await optional(files, `${MAP_DIR}/manifest.json`);
  if (!raw) return undefined;
  const map = MapSchema.parse(JSON.parse(raw));
  if (map.project !== files.root) throw new AppError("PROJECT_MAP_MISMATCH", "项目结构索引属于另一个工作区");
  return map;
}
const chunk = z.array(FileSchema);
const parseChunk = verifiedJson(4 * 1024 * 1024, raw => chunk.parse(JSON.parse(raw)));
export async function mapFiles(files: ProjectFiles, snapshot?: ProjectMap): Promise<MapFile[]> {
  const map = snapshot ?? await readMap(files); if (!map) return [];
  const result: MapFile[] = [];
  // 保留跨模块入口与反向调用方，按固定窗口核对分块，不能只按目标目录裁掉全局复用线索。
  for (let offset = 0; offset < map.chunks.length; offset += 8) {
    const batch = await Promise.all(map.chunks.slice(offset, offset + 8).map(async id => {
      const raw = await files.read(`${MAP_DIR}/chunks/${id}.json`, 65_536);
      if (digest(raw) !== id) throw new AppError("PROJECT_MAP_CORRUPT", "索引分块与其内容哈希不一致");
      return parseChunk(files.root, raw);
    }));
    for (const group of batch) result.push(...group);
  }
  return result;
}
const ModelsIndex = z.array(z.object({ id: IdSchema, revision: z.number().int().positive(), hash: HASH }).strict()).max(200);
export async function modelIndex(files: ProjectFiles) {
  return ModelsIndex.parse(JSON.parse(await optional(files, `${MAP_DIR}/models.json`) ?? "[]"));
}
/** 读取指定不可变修订并核对正文。迁移与并行修订共用同一读取合同。 */
export async function readIndexedModel(files: ProjectFiles, entry: z.infer<typeof ModelsIndex>[number]): Promise<SavedModel> {
  const raw = await files.read(`${MAP_DIR}/models/${entry.hash}.json`, 65_536);
  if (digest(raw) !== entry.hash) throw new AppError("PROJECT_MODEL_CORRUPT", "模型内容与记录的哈希不一致");
  const model = SavedModelSchema.parse(JSON.parse(raw));
  if (model.project !== files.root || model.id !== entry.id || model.revision !== entry.revision) throw new AppError("PROJECT_MODEL_MISMATCH", "模型身份信息不匹配");
  return model;
}
export async function models(files: ProjectFiles, modelId?: string): Promise<SavedModel[]> {
  const result: SavedModel[] = [];
  const entries = (await modelIndex(files)).filter(entry => !modelId || entry.id === modelId);
  // 只对命中的本地修订并行读，保留原有展示顺序和逐项身份核对。
  for (let offset = 0; offset < entries.length; offset += 6)
    result.push(...await Promise.all(entries.slice(offset, offset + 6).map(entry => readIndexedModel(files, entry))));
  return result;
}
/** 将完整模型作为不可变文件落盘，再原子更新当前工作树的修订索引。调用方持有目录锁。 */
export async function publishModel(files: ProjectFiles, model: SavedModel): Promise<void> {
  const index = await modelIndex(files);
  const raw = JSON.stringify(model) + "\n", hash = digest(raw), path = `${MAP_DIR}/models/${hash}.json`;
  if (Buffer.byteLength(raw) > 65_536)
    throw new AppError("FILE_LIMIT", "模型超过 64 KiB，请按业务能力拆分并通过 target_model_id 复用公共模型");
  if (await optional(files, path) === undefined) await files.create(path, raw);
  const updated = [...index.filter(item => item.id !== model.id), { id: model.id, revision: model.revision, hash }];
  await save(files, `${MAP_DIR}/models.json`, updated);
}

export async function understandingStatus(files: ProjectFiles) {
  const map = await readMap(files);
  return { state: !map ? "not_scanned" : map.coverage.complete ? "indexed" : "partial", scan_id: map?.scan_id ?? null,
    scanned_at: map?.scanned_at ?? null, coverage: map?.coverage ?? null, model_count: (await modelIndex(files)).length,
    report: map ? `${MAP_DIR}/report.html` : null, freshness: "当前结果为快照；project_context 会核对选中来源的状态。新增文件需要重新扫描后才能发现。" };
}
