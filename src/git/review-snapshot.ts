import { createHash } from "node:crypto";
import { AppError } from "../domain/error.js";
import { ProjectFiles } from "../storage/project-files.js";
import type { WorktreeBinding } from "./baseline.js";
import { changedPaths } from "./changes.js";
import type { WorkspaceBaseline } from "../domain/workspace-baseline.js";
import { entryIdentity, workspaceContent } from "./workspace-content.js";
import type { MergeRecovery } from "../domain/merge-recovery.js";
import { assertMergeRecovery } from "./merge-recovery.js";

// 仅供本地比较两次已完成的快照。不要序列化单个文件的身份信息或上传路径。
export type SnapshotEntries = Map<string, { identity: string; exists: boolean; added: boolean }>;

/** 指纹覆盖完整有效工作区；任务路径另与接入内容比较，已有改动不冒充本轮成果。 */
export async function reviewSnapshot(
  binding: WorktreeBinding,
  baseline: string | null,
  initial?: WorkspaceBaseline,
  options: { recovery?: MergeRecovery; allow_unmerged?: boolean; entries?: SnapshotEntries } = {},
) {
  const recovery = options.recovery ?? initial?.merge_recovery;
  const mergeState = recovery ? await assertMergeRecovery(binding, recovery) : undefined;
  const additions = options.entries ? new Set<string>() : undefined;
  const gitPaths = await changedPaths(binding, baseline, options.allow_unmerged ? recovery : undefined, additions),
    paths = [
      ...new Set([
        ...gitPaths,
        ...(initial?.entries.map((item) => item.path) ?? []),
      ]),
    ].sort();
  if (paths.length > 10000)
    throw new AppError("REVIEW_SNAPSHOT_LIMIT", "审查快照超过10000个文件");
  const files = new ProjectFiles(binding.root),
    hash = createHash("sha256"),
    delta: string[] = [];
  let total = 0;
  // 脏工作树的接入记录按路径查找一次，避免每个变化文件再遍历全部基线。
  const initialEntries = new Map(initial?.entries.map(entry => [entry.path, entry]));
  hash.update(JSON.stringify(["review-v2", baseline, paths]));
  if (mergeState) hash.update(JSON.stringify(["merge-recovery-v1", mergeState]));
  // 每批最多四个流式摘要。按原排序合并，完成顺序不改变指纹、变更范围或容量限制。
  for (let offset = 0; offset < paths.length; offset += 4) {
    const batch = paths.slice(offset, offset + 4);
    const items = await Promise.all(batch.map(path => workspaceContent(files, path)));
    for (const [index, { entry, bytes }] of items.entries()) {
      const path = batch[index]!;
      total += bytes;
      if (total > 128 * 1024 * 1024)
        throw new AppError("REVIEW_SNAPSHOT_LIMIT", "审查改动超过128 MiB");
      if (entry.kind === "file")
        hash.update(JSON.stringify([path, "file", entry.mode, entry.sha256]));
      else if (entry.kind === "symlink")
        hash.update(JSON.stringify([path, "symlink", entry.target]));
      else hash.update(JSON.stringify([path, "missing"]));
      const before = initialEntries.get(path);
      const identity = options.entries || before ? entryIdentity(entry) : undefined;
      options.entries?.set(path, { identity: identity!, exists: entry.kind !== "missing", added: additions!.has(path) });
      if (!before || entryIdentity(before) !== identity)
        delta.push(path);
    }
  }
  if (
    JSON.stringify(gitPaths) !==
    JSON.stringify(await changedPaths(binding, baseline, options.allow_unmerged ? recovery : undefined))
  )
    throw new AppError("REVIEW_SNAPSHOT_CHANGED", "快照期间改动列表变化");
  if (recovery && JSON.stringify(await assertMergeRecovery(binding, recovery)) !== JSON.stringify(mergeState))
    throw new AppError("REVIEW_SNAPSHOT_CHANGED", "快照期间合并身份或冲突 stages 变化");
  return {
    hash: hash.digest("hex"),
    paths: delta,
    all_paths: paths,
    preexisting_paths: initial?.entries.map((item) => item.path) ?? [],
  };
}
