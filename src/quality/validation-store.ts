import { opendir } from "node:fs/promises";
import { AppError } from "../domain/error.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { IdSchema } from "../domain/common.js";
import { ValidationRunSchema, type ValidationRun } from "./validation-contracts.js";
import { z } from "zod";
import { ReviewSnapshotSchema } from "../domain/common.js";

// 每个任务的运行额度与目录枚举上限是两种不同的约束。
export const MAX_VALIDATION_RUNS = 100;
const MAX_VALIDATION_ENTRIES = 200;
const Started = z.object({ id: IdSchema, task_id: IdSchema, check_id: IdSchema, plan_version: ReviewSnapshotSchema,
  started_at: z.string().datetime({ offset: true }), pid: z.number().int().positive() }).strict();

const directory = (taskId: string) => `.project-dev/local/validation/${IdSchema.parse(taskId)}`;
export async function readValidationRun(files: ProjectFiles, taskId: string, runId: string): Promise<ValidationRun> {
  const run = ValidationRunSchema.parse(JSON.parse(await files.read(`${directory(taskId)}/${IdSchema.parse(runId)}.json`, 1_048_576)));
  if (run.id !== runId || run.task_id !== taskId) throw new Error("验证运行记录与路径不匹配");
  return run;
}
/** 一次业务审查内复用已读取的命名用例。调用方还会核对检查、快照和业务指纹。
 * 未命中时保留原有按 ID 读取的方式，关闭、发布及下一次审查不会沿用这份数据。
 */
export function reviewRunReader(files: ProjectFiles, taskId: string, selected?: ReadonlyMap<string, ValidationRun>) {
  const pending = new Map<string, Promise<ValidationRun>>();
  return (id: string) => {
    const run = selected?.get(id);
    if (run && run.id === id && run.task_id === taskId && run.worktree_path === files.root) return run;
    let result = pending.get(id);
    if (!result) {
      result = readValidationRun(files, taskId, id);
      pending.set(id, result);
    }
    return result;
  };
}

/** 执行记录独立追加。MCP task_update 没有写入运行记录或退出码的入口。 */
export async function saveValidationRun(files: ProjectFiles, run: ValidationRun): Promise<void> {
  await files.directory(directory(run.task_id));
  const data = ValidationRunSchema.parse(run);
  await files.create(`${directory(run.task_id)}/${IdSchema.parse(run.id)}.json`, JSON.stringify(data), 1_048_576);
}
/** 只枚举已发布的启动与结果文件。关闭事务用同一份清单逐名对照，避免依赖时间戳精度。 */
async function inventory(files: ProjectFiles, taskId: string) {
  const records = new Set<string>(), markers = new Set<string>();
  const result = { records, markers, count: 0, truncated: false };
  let path: string;
  try { path = await files.path(directory(taskId)); }
  catch (error) { if (hasCode(error, "ENOENT")) return result; throw error; }
  for await (const entry of await opendir(path)) {
    if (++result.count > MAX_VALIDATION_ENTRIES) { result.truncated = true; break; }
    if (entry.name.endsWith(".running")) markers.add(IdSchema.parse(entry.name.slice(0, -8)));
    else if (entry.name.endsWith(".json")) records.add(IdSchema.parse(entry.name.slice(0, -5)));
  }
  return result;
}

// 仅在需要提交验收的请求内保留，不能被序列化到响应或任务文件。
export interface ValidationCommitGuard { verify?: () => Promise<void> }

/** 每个新检查会产生两条记录，已开始的进程各需一条结果记录。中断痕迹也占目录名额。 */
export function validationCapacityReached(count: number, completed: number, active: number) {
  return completed + active >= MAX_VALIDATION_RUNS || count + active + 2 > MAX_VALIDATION_ENTRIES;
}

export async function validationRuns(files: ProjectFiles, taskId: string, guard?: ValidationCommitGuard) {
  const { records, markers, count, truncated } = await inventory(files, taskId);
  const runs: ValidationRun[] = [], starts: z.infer<typeof Started>[] = [];
  if (truncated) return { runs, unfinished: starts, count, truncated };
  // 同一任务的启动记录与最终提交共用任务锁。锁内仅比较目录，不重读运行日志。
  if (guard) guard.verify = async () => {
    const latest = await inventory(files, taskId);
    const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(id => b.has(id));
    if (latest.truncated || !same(markers, latest.markers) || !same(records, latest.records))
      throw new AppError("VALIDATION_RUN_REQUIRED", "本次审查后有验证启动或结束，先用 task_check 核对最新结果，不要重复执行。");
  };
  // 已归档的运行由完整 JSON 证明，无需再读同名启动标记。按四项一组限制并发和峰值内存。
  const ids = [...records];
  for (let i = 0; i < ids.length; i += 4)
    runs.push(...await Promise.all(ids.slice(i, i + 4).map(id => readValidationRun(files, taskId, id))));
  for (const id of markers) {
    if (records.has(id)) continue;
    const start = Started.parse(JSON.parse(await files.read(`${directory(taskId)}/${id}.running`)));
    if (start.id !== id || start.task_id !== taskId) throw new Error("验证启动记录与路径不匹配");
    starts.push(start);
  }
  return { runs, unfinished: starts, count, truncated: false };
}

/** 无权限查询进程时保留保护，只有进程已不存在才能安全重启。 */
export function runningValidation(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !hasCode(error, "ESRCH"); }
}
