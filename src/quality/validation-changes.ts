import { createHash } from "node:crypto";
import type { SnapshotEntries } from "../git/review-snapshot.js";

// 快照只收录偏离基线的文件。路径退出快照可能是恢复原文件，不能一概说成删除。
// 只比较已读到的身份，不重新扫描，不推断脚本或用户是谁在写入。
export function snapshotChanges(before: SnapshotEntries, after: SnapshotEntries) {
  const counts = { added: 0, modified: 0, removed: 0 };
  const paths: { path: string; kind: keyof typeof counts }[] = [];
  const changed: string[] = [];
  let length = 0;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(path), right = after.get(path);
    if (left?.identity === right?.identity) continue;
    const existed = left?.exists ?? !right?.added;
    const exists = right?.exists ?? !left?.added;
    const kind = !exists ? "removed" : !existed ? "added" : "modified";
    counts[kind]++;
    changed.push(path);
    if (paths.length < 8 && length + path.length <= 2048) {
      length += path.length;
      paths.push({ path, kind });
    }
  }
  // 同一文件第一次新增、第二次修改仍属于同一组写入位置。只在本机保留集合摘要。
  return { counts, paths, omitted: changed.length - paths.length,
    fingerprint: createHash("sha256").update(JSON.stringify(changed.sort())).digest("hex") };
}

/** 仅在当前输入承接上一次结束快照时提示停止盲目重跑，主动重试始终可以发起。 */
export const repeatedStaleHint = "同一检查在前后相接的快照上连续过期，停止自动重跑。核对变化路径、并发写入和测试输出位置，处理后再按需重验。";
