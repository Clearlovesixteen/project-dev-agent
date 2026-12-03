import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import { assertObjectId, gitLine, readGit } from "./command.js";
import { assertMergeRecovery } from "./merge-recovery.js";

export interface WorktreeBinding {
  root: string;
  repo_identity: string;
  /** null 表示合法的尚无提交分支；仓库损坏或不可读仍抛出错误。 */
  head: string | null;
  branch: string | null;
}

/** 分别核对提交、符号分支和引用是否存在，避免把损坏的 HEAD 误当成首次建库。 */
export async function readWorktreeHead(root: string): Promise<string | null> {
  const commit = await readGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [1]);
  if (commit.exitCode === 0) {
    const head = gitLine(commit.stdout);
    assertObjectId(head);
    return head;
  }
  const branch = await currentBranch(root);
  if (branch !== null && (await readGit(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], [1])).exitCode === 1)
    return null;
  throw new AppError("GIT_HEAD_INVALID", "HEAD 未指向有效提交或合法的未提交分支，请核对仓库状态");
}

async function currentBranch(root: string): Promise<string | null> {
  const result = await readGit(root, ["symbolic-ref", "--quiet", "HEAD"], [1]);
  if (result.exitCode === 1) return null;
  const reference = gitLine(result.stdout);
  if (!reference.startsWith("refs/heads/")) {
    throw new AppError("GIT_OUTPUT_INVALID", "HEAD 未指向本地分支");
  }
  return reference.slice("refs/heads/".length);
}

export async function bindWorktree(project: string): Promise<WorktreeBinding> {
  if (!isAbsolute(project)) throw new AppError("PROJECT_PATH_INVALID", "工作树路径必须是绝对路径");
  let root: string;
  try {
    root = await realpath(project);
    if (!(await stat(root)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new AppError("PROJECT_PATH_INVALID", "工作树路径必须指向已存在的目录");
  }

  let topLevel: string;
  let commonDirectory: string;
  try {
    // 普通路径用一次 Git 调用取得工作树与共享目录；包含换行的路径分别查询，避免误切分。
    const directories = gitLine((await readGit(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).stdout).split("\n");
    const paths = directories.length === 2 ? directories : await Promise.all(
      ["--show-toplevel", "--git-common-dir"].map(async flag =>
        gitLine((await readGit(root, ["rev-parse", "--path-format=absolute", flag])).stdout)));
    [topLevel, commonDirectory] = await Promise.all([realpath(paths[0]!), realpath(paths[1]!)]);
  } catch {
    throw new AppError("NOT_GIT_WORKTREE", "项目必须是 Git 工作树");
  }
  if (root !== topLevel) {
    throw new AppError("WORKTREE_ROOT_REQUIRED", "请指定 Git 工作树的根目录，不能使用其内部子目录");
  }

  const head = await readWorktreeHead(root);
  return { root, repo_identity: commonDirectory, head, branch: await currentBranch(root) };
}

export async function assertClean(binding: WorktreeBinding): Promise<void> {
  const result = await readGit(binding.root, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none",
  ]);
  if (result.stdout.length !== 0) {
    throw new AppError("WORKTREE_DIRTY", "创建任务前，工作树不能包含已暂存、未暂存或未跟踪的改动");
  }
}

export async function assertStateIgnored(binding: WorktreeBinding): Promise<void> {
  const result = await readGit(binding.root, [
    "check-ignore", "--quiet", "--", ".project-dev/local/tasks/probe.json",
  ], [1]);
  if (result.exitCode !== 0) {
    throw new AppError("STATE_DIRECTORY_NOT_IGNORED", "创建任务记录前，请先将 .project-dev/local/ 加入 Git 忽略规则");
  }
}

export async function assertBaseline(binding: WorktreeBinding, task: Task): Promise<void> {
  const current = await bindWorktree(binding.root);
  if (task.worktree_path !== binding.root || task.repo_identity !== binding.repo_identity
    || current.root !== binding.root || current.repo_identity !== binding.repo_identity) {
    throw new AppError("TASK_BINDING_MISMATCH", "该任务属于其他仓库或工作树");
  }
  if (current.branch !== task.baseline_branch) {
    throw new AppError("BASELINE_BRANCH_CHANGED", "当前分支与任务开始时的分支不同");
  }
  // 无提交任务始终以完整工作区快照为起点；首次提交不会改写任务基线。
  if (task.baseline_head === null) {
    if (!task.workspace_baseline || task.workspace_baseline.merge_recovery)
      throw new AppError("BASELINE_UNAVAILABLE", "无提交任务需要完整的工作区初始快照");
    return;
  }
  assertObjectId(task.baseline_head);
  if (current.head === null) throw new AppError("BASELINE_UNAVAILABLE", "任务的提交基线已不可用，请核对当前仓库");
  // 两端相同且 HEAD 已由 Git 验证为提交，无需再次启动 Git 查询祖先关系。
  if (task.baseline_head !== current.head) {
    let result;
    try {
      result = await readGit(binding.root, ["merge-base", "--is-ancestor", task.baseline_head, current.head], [1]);
    } catch {
      throw new AppError("BASELINE_UNAVAILABLE", "当前仓库中无法读取任务开始时的提交");
    }
    if (result.exitCode !== 0) {
      throw new AppError("BASELINE_NOT_REACHABLE", "任务开始时的提交已不在当前提交的祖先链中");
    }
  }
  if (task.workspace_baseline?.merge_recovery) await assertMergeRecovery(current, task.workspace_baseline.merge_recovery);
}
