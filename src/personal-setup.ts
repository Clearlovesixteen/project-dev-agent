import { recoverModelVerification } from "./project-knowledge/model-verification.js";
import { rename, unlink } from "node:fs/promises";
import { z } from "zod";
import { AppError } from "./domain/error.js";
import type { ToolResult } from "./domain/result.js";
import {
  assertClean,
  assertStateIgnored,
  bindWorktree,
  type WorktreeBinding,
} from "./git/index.js";
import { readGit } from "./git/command.js";
import { hasCode, ProjectFiles } from "./storage/project-files.js";
import { TaskStore } from "./storage/task-store.js";
import { historyControl, manifestFor } from "./history/store.js";
import { understandingStatus } from "./understanding/store.js";
import { currentInteraction, interactionOwner } from "./workflow/interaction.js";
import { ProjectKnowledgeRepository } from "./project-knowledge/repository.js";
import { migrateLocalModels } from "./project-knowledge/migrate-local.js";

export const ProjectPrepareInputSchema = z
  .object({ apply: z.boolean().default(false),
    include_recovery: z.boolean().default(true).describe("日常准备传 false，只核对当前分支的任务；恢复挂起任务或历史分支时查询恢复清单") })
  .strict();

async function optionalText(
  files: ProjectFiles,
  name: string,
): Promise<string | undefined> {
  try {
    return await files.read(name, 65_536);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

/** 把个人状态加入 Git 本地忽略文件，避免为个人接入修改团队共享的 .gitignore。 */
async function ignoreLocalState(binding: WorktreeBinding): Promise<void> {
  const files = new ProjectFiles(binding.repo_identity);
  const target = "info/exclude";
  const lock = `${target}.lock`;
  // 预检文件并使用 Git 约定的锁文件；其他进程持有的锁必须保留。
  await optionalText(files, target);
  try {
    await files.create(lock, "");
  } catch (error) {
    if (error instanceof AppError && error.code === "FILE_EXISTS")
      throw new AppError(
        "GIT_EXCLUDE_BUSY",
        "Git exclude.lock 已存在，请核对锁状态后再重试",
      );
    throw error;
  }
  let ownLock = true;
  try {
    const before = await optionalText(files, target);
    const after = `${before ?? ""}${
      before && !before.endsWith("\n") ? "\n" : ""
    }# project-dev-agent 本地任务记录\n/.project-dev/local/\n`;
    await files.replace(lock, after, "");
    if (
      (await bindWorktree(binding.root)).repo_identity !== binding.repo_identity
    )
      throw new AppError(
        "REPOSITORY_CHANGED",
        "准备过程中 Git 仓库标识发生变化",
      );
    if ((await optionalText(files, target)) !== before)
      throw new AppError("FILE_CHANGED", "准备过程中 Git 本地忽略规则发生变化");
    // 完整内容先写入锁文件，再重命名发布，避免留下写了一半的忽略规则。
    await rename(await files.path(lock), await files.path(target, true));
    ownLock = false;
  } finally {
    if (ownLock) await unlink(await files.path(lock));
  }
}

/**
 * 汇总项目是否可以建任务，以及已有任务、历史和结构索引状态。
 * apply 只补充本地忽略规则；准备过程不会整理、提交或丢弃已有业务改动。
 */
export async function prepareProject(
  binding: WorktreeBinding,
  input: unknown,
): Promise<ToolResult> {
  const { apply, include_recovery } = ProjectPrepareInputSchema.parse(input);
  await new ProjectFiles(binding.root).path(".project-dev/local", true);
  // 已被跟踪的文件不会因新增 ignore 规则而退出版本管理，需要先显式处理。
  const tracked = await readGit(binding.root, [
    "ls-files",
    "-z",
    "--",
    ".project-dev/local",
  ]);
  if (tracked.stdout.length)
    throw new AppError(
      "STATE_ALREADY_TRACKED",
      "本地任务记录已被 Git 跟踪，请检查后再准备项目",
    );
  let ignored = true;
  try {
    await assertStateIgnored(binding);
  } catch (error) {
    if (
      !(
        error instanceof AppError &&
        error.code === "STATE_DIRECTORY_NOT_IGNORED"
      )
    )
      throw error;
    ignored = false;
  }
  const changeNeeded = !ignored;
  if (apply && changeNeeded) {
    await ignoreLocalState(binding);
    await assertStateIgnored(binding);
    ignored = true;
  }
  let clean = true;
  try {
    await assertClean(binding);
  } catch (error) {
    if (!(error instanceof AppError && error.code === "WORKTREE_DIRTY"))
      throw error;
    clean = false;
  }
  const store = new TaskStore(binding.root), active = await store.active(binding.branch);
  const taskList = include_recovery ? await store.list(100) : undefined;
  const interaction = currentInteraction(), owner = interaction ? interactionOwner(interaction) : undefined;
  const owned = !active?.owner || !!owner && owner.session_id === active.owner.session_id && owner.actor_id === active.owner.actor_id;
  const unmerged =
    (await readGit(binding.root, ["ls-files", "--unmerged", "-z"])).stdout
      .length > 0;
  // 历史或结构索引损坏时返回各自的 unavailable 状态，仍提供任务恢复信息。
  let history: unknown;
  let history_freshness: unknown;
  try {
    const files = new ProjectFiles(binding.root);
    const [manifest, control] = await Promise.all([manifestFor(files), historyControl(files)]);
    // 接入只读已有进度；历史工具负责扫描来源和核验分析原文，避免日常开发等待全部聊天日志。
    history_freshness = manifest ? { state: "not_checked", scanned_at: manifest.scanned_at }
      : { state: "not_scanned", needs_refresh: true };
    history = { state: !manifest ? "not_scanned" : control.paused ? "paused" : "snapshot_available",
      scan_id: manifest?.scan_id ?? null, total_batches: manifest?.batches.length ?? 0, paused: control.paused,
      next_step: !manifest ? "首次接入可通过 history_scan 发现本项目历史习惯。"
        : "需要刷新历史时调用 history_scan，已有分析进度可以通过 history_next 查看。" };
  } catch (error) {
    history = {
      state: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  let understanding: unknown;
  try {
    understanding = await understandingStatus(new ProjectFiles(binding.root));
  } catch (error) {
    understanding = {
      state: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  let project_knowledge: unknown = { state: "not_initialized", snapshot_count: 0 };
  try {
    const repository = apply ? await ProjectKnowledgeRepository.open(binding.repo_identity) : await ProjectKnowledgeRepository.openExisting(binding.repo_identity);
    if (repository) {
      const migration = apply ? await migrateLocalModels(binding, repository) : undefined;
      const identity = await repository.files.readIdentity();
      const pointer = await repository.current();
      project_knowledge = { state: migration?.failed.length ? "unavailable" : pointer ? "ready" : "empty", project_id: identity?.project_id, snapshot_count: (await repository.currentObjectIds()).length,
        storage: "git-common-dir/project-dev-agent", ...(migration ? { migration } : {}) };
    }
  } catch (error) {
    project_knowledge = { state: "unavailable", message: error instanceof Error ? error.message : String(error) };
  }
  return {
    outcome: "ok",
    code: "PROJECT_STATUS",
    data: {
      project: binding.root,
      git: { state: binding.head === null ? "unborn" : "committed", head: binding.head, branch: binding.branch },
      applied: apply,
      state_ignored: ignored,
      worktree_clean: clean,
      ready_to_open: ignored && !active && !unmerged,
      merge_recovery_ready: ignored && !active && unmerged,
      unmerged,
      history,
      history_freshness,
      understanding,
      project_knowledge,
      active_task: active
        ? {
            id: active.id,
            revision: active.revision,
            requirement: active.requirement,
            ownership: owned ? "available" : "another_session",
            baseline_branch: active.baseline_branch,
          }
        : null,
      task_recovery: taskList ? { branch: binding.branch, truncated: taskList.truncated,
        preserved: taskList.tasks.filter(task => task.phase === "suspended" || task.phase === "active" && task.baseline_branch !== binding.branch)
          .map(task => ({ id: task.id, revision: task.revision, phase: task.phase, branch: task.baseline_branch,
            next_step: task.phase === "suspended" ? "切回原分支后由所属会话显式恢复；已有活跃任务时先处理冲突。" : "原分支任务保留，切回原分支后恢复；不会阻塞当前分支建立新任务。" })) }
        : { branch: binding.branch, state: "not_requested" },
      local_ignore_change: changeNeeded
        ? {
            file: `${binding.repo_identity}/info/exclude`,
            action: apply ? "appended" : "would_append",
          }
        : null,
      next_step: active
        ? owned ? "继续相关需求前调用 task_check 恢复当前分支任务；同一需求拆分 UI/API 时切到独立工作树并复用 requirement_group_id，新需求可显式挂起原任务后建立新任务，不自动中止。"
          : "当前工作树活跃任务属于另一会话。保留原任务；同一需求的 UI/API 子任务请使用独立工作树并传入同一 requirement_group_id，不同需求由原会话显式挂起或使用独立工作树，不能自动接管。"
        : unmerged
        ? "读取冲突文件及双方修改后，以 task_open(task_kind:'merge_recovery') 建立仅覆盖当前冲突文件的恢复任务。仅用户明确要求用某来源整文件替换时传 resolution_source；手工结合双方修改时省略，不能把“以某分支为主”当成整文件覆盖授权。保留已有普通改动，不自动选择 ours/theirs。"
        : binding.head === null && ignored
        ? "当前仓库尚无提交，可直接扫描、查询依据并建立任务；任务会保存当前工作区内容作为起点。首次提交后重新核对结构索引，原始任务快照继续用于比较本轮增量。"
        : !clean && ignored
        ? "当前已有改动，task_open 会保存接入内容基线；继续开发时保留现有工作，不自动 stash、reset 或 commit。"
        : !ignored
        ? "调用 project_prepare 并传 apply: true，准备本地忽略规则后再调用 task_open。"
        : "阅读现有指令和相关代码，再建立本次任务。首次使用时知识库为空是正常情况。",
    },
    diagnostics: apply ? await recoverModelVerification(binding) : [],
  };
}
