import { RelativePathSchema } from "../domain/common.js";
import { AppError } from "../domain/error.js";
import type { WorktreeBinding } from "./baseline.js";
import { assertObjectId, decodeGitOutput, readGit } from "./command.js";
import type { MergeRecovery } from "../domain/merge-recovery.js";
import { assertMergeRecovery } from "./merge-recovery.js";

function nulFields(output: Buffer): string[] {
  if (output.length === 0) return [];
  const text = decodeGitOutput(output);
  if (!text.endsWith("\0")) throw new AppError("GIT_OUTPUT_INVALID", "Git 路径输出应以空字符结尾");
  return text.slice(0, -1).split("\0");
}

function addPath(paths: Set<string>, candidate: string | undefined): void {
  if (candidate === undefined || !RelativePathSchema.safeParse(candidate).success) {
    throw new AppError("INVALID_REPOSITORY_PATH", "Git 返回了不支持或不安全的仓库相对路径");
  }
  paths.add(candidate);
}

/** Effective changes from the starting commit to the current worktree, plus untracked files. */
export async function changedPaths(binding: WorktreeBinding, baselineHead: string | null, recovery?: MergeRecovery): Promise<string[]> {
  if (baselineHead !== null) assertObjectId(baselineHead);
  const unmerged = await readGit(binding.root, ["ls-files", "--unmerged", "-z"]);
  if (unmerged.stdout.length !== 0 && !recovery) {
    throw new AppError("UNMERGED_CHANGES", "普通任务不能在合并冲突中建立或验收；若当前需求就是修复冲突，请 task_open(task_kind:merge_recovery)，并保留用户指定的 resolution_source、原冲突范围和实现依据");
  }
  if (recovery) await assertMergeRecovery(binding, recovery);
  // 首次建库没有 Git 提交可 diff。枚举当前所有已跟踪与未跟踪文件，
  // reviewSnapshot 再逐项与保存的初始内容比较；首次提交后也使用同一口径。
  if (baselineHead === null) {
    const paths = new Set<string>();
    const listed = await readGit(binding.root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    for (const path of nulFields(listed.stdout)) addPath(paths, path);
    return [...paths].sort();
  }
  const diff = await readGit(binding.root, [
    "diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "--find-renames",
    baselineHead, "--",
  ]);
  const fields = nulFields(diff.stdout);
  const paths = new Set<string>();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (status === undefined || !/^(?:[ACDMRTUXB]|[RC]\d{1,3})$/.test(status)) {
      throw new AppError("GIT_OUTPUT_INVALID", "Git 返回的文件变更状态记录无效");
    }
    addPath(paths, fields[index++]);
    if (status.startsWith("R") || status.startsWith("C")) addPath(paths, fields[index++]);
  }
  const untracked = await readGit(binding.root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const path of nulFields(untracked.stdout)) addPath(paths, path);
  return [...paths].sort();
}
