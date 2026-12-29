import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";
import type { TaskStore } from "../storage/task-store.js";
import { strictCheckFingerprints } from "./strict-acceptance.js";
import { criterionDefinition, storedProofs } from "./validation-target.js";
import type { ValidationPlanInput } from "./validation-contracts.js";
import { MAX_VALIDATION_RUNS, runningValidation, validationCapacityReached, validationRuns } from "./validation-store.js";

type Check = ValidationPlanInput["checks"][number];

// 仅串行化“检查存量 + 发布启动记录”，不持锁运行检查，不同工作树或任务没有共享锁。
async function lockRegistration(files: ProjectFiles, taskId: string) {
  const lock = `.project-dev/local/validation-locks/${taskId}.lock`;
  for (let attempt = 0; ; attempt++) {
    try { return await acquireFileLock(files, lock, "VALIDATION_START_BUSY"); }
    catch (error) {
      if (!(error instanceof AppError && error.code === "VALIDATION_START_BUSY") || attempt >= 80) throw error;
      await delay(15 + Math.floor(Math.random() * 15));
    }
  }
}

/** 等待时允许修订不相关项。涉及本项的命令、来源、验收和业务场景发生变化时，旧脚本不能先执行再报过期。 */
async function currentCheck(files: ProjectFiles, task: Task, latest: Task, check: Check) {
  if (latest.phase !== "active") throw new AppError("TASK_READ_ONLY", "任务已不活跃，未启动检查。");
  if (latest.revision === task.revision) return;
  const original = task.validation_plans!.at(-1)!, current = latest.validation_plans?.at(-1);
  const criteria = (value: Task) => JSON.stringify(value.acceptance_criteria
    .filter(item => check.acceptance_ids.includes(item.id)).map(criterionDefinition));
  const stale = () => new AppError("VALIDATION_PLAN_STALE", "等待启动期间检查依据已变化，未执行旧命令。请用 task_check 核对当前计划。");
  if (!current || criteria(task) !== criteria(latest)
    || (check.behavior_report && task.business_plans?.at(-1)?.fingerprint !== latest.business_plans?.at(-1)?.fingerprint)
    || (task.strict_acceptance_fingerprint && strictCheckFingerprints(task).get(check.id) !== strictCheckFingerprints(latest).get(check.id)))
    throw stale();
  if (original.version !== current.version) {
    // 计划总版本变化时仅核对两份已归档的单项指纹，不在任务锁内扫描工作区。
    const [before, after] = await Promise.all([storedProofs(files, original), storedProofs(files, current)]);
    if (!before?.[check.id] || before[check.id] !== after?.[check.id]) throw stale();
  }
}

/** 先持单任务登记锁，最后只在任务短锁内复核并发布启动记录。关闭事务只取任务锁，无反向嵌套。 */
export async function registerValidation(files: ProjectFiles, store: TaskStore, task: Task, check: Check) {
  const release = await lockRegistration(files, task.id);
  try {
    const previous = await validationRuns(files, task.id);
    if (previous.truncated)
      throw new AppError("VALIDATION_RUN_LIMIT", "验证目录超出读取上限，运行记录读取不完整。停止重跑，保留原记录并核对中断与异常条目。");
    const active = previous.unfinished.filter(item => runningValidation(item.pid));
    // 目录枚举与读历史之间，旧进程可能刚好写完结果并退出。只在接近上限时补查这部分名额。
    let completed = previous.runs.length, count = previous.count;
    if (validationCapacityReached(count, completed, previous.unfinished.length)) {
      for (const item of previous.unfinished) {
        if (active.includes(item)) continue;
        try { await files.path(`.project-dev/local/validation/${task.id}/${item.id}.json`); count++; completed++; }
        catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
      }
    }
    const publish = async (latest: Task) => {
      await currentCheck(files, task, latest, check);
      for (const item of active) {
        const pending = latest.validation_plans?.find(p => p.version === item.plan_version)
          ?.plan.checks.find(c => c.id === item.check_id);
        const same = item.check_id === check.id;
        const shared = check.exclusive_resources?.some(resource => pending?.exclusive_resources?.includes(resource));
        if (!same && !shared) continue;
        throw new AppError("VALIDATION_IN_PROGRESS",
          `${same ? "本检查已在运行" : "共用资源正被占用"}，等待检查 ${item.check_id} 完成后用 task_check 核对结果，不要并发重启。`,
          { run_id: item.id, check_id: item.check_id, reason: same ? "same_check" : "shared_resource", retry_same_input: false });
      }
      if (validationCapacityReached(count, completed, active.length))
        throw new AppError("VALIDATION_RUN_LIMIT", completed + active.length >= MAX_VALIDATION_RUNS
          ? `本任务已达 ${MAX_VALIDATION_RUNS} 次检查运行。停止重跑，保留原记录，先核对已有效的检查和仍缺的证据。`
          : "验证目录剩余名额不足以同时保存启动和结果。停止重跑，保留已有记录，核对中断项和剩余验证范围。");
      const id = randomUUID(), started_at = new Date().toISOString();
      await files.create(`.project-dev/local/validation/${task.id}/${id}.running`, JSON.stringify({
        id, task_id: task.id, check_id: check.id, plan_version: task.validation_plans!.at(-1)!.version,
        started_at, pid: process.pid,
      }));
      return { id, started_at };
    };
    const last = previous.runs.filter(item => item.check_id === check.id && item.worktree_path === files.root
      && item.repo_identity === task.repo_identity).sort((a,b) => b.finished_at.localeCompare(a.finished_at))[0];
    // 任务短锁只在已有写入占用时稍作等待，避免把正常的并行更新报告成验证失败。
    for (let attempt = 0; ; attempt++) {
      try { return { ...await store.inspectLocked(task.id, publish), unfinished: previous.unfinished, last }; }
      catch (error) {
        if (!hasCode(error, "STORE_BUSY") || attempt >= 20) throw error;
        await delay(15 + Math.floor(Math.random() * 15));
      }
    }
  } finally { await release(); }
}
