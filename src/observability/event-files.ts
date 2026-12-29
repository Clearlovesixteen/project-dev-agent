import { METER_NAME, closedMeter, METER_DONE, readHour } from "./hourly-metrics.js";
import { opendir, lstat, unlink } from "node:fs/promises";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";
import { EVENT_DIRECTORY, EVENT_FILENAME, MAX_LOG_BYTES, MAX_LOG_FILES } from "./daily-events.js";

const TEMP = /^\.write-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/;
const LOCK = /^\d{4}-\d{2}-\d{2}\.jsonl\.lock(?:\.recover)?$/;

/** 只在持有清理锁时回收一天前的原子写入残留，不跟随链接，不碰追加锁和正在写入的文件。 */
async function pruneTemp(files: ProjectFiles, name: string) {
  try {
    const path = await files.path(EVENT_DIRECTORY + "/" + name);
    const stat = await lstat(path);
    if (stat.isFile() && stat.mtimeMs < Date.now() - 86_400_000) await unlink(path);
  } catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
}

/** 先筛选日志名再分配读取预算，目录枚举顺序和临时文件数量均不影响事件可见性。 */
export async function eventFiles(files: ProjectFiles, prune = false) {
  const names: string[] = [], meters: string[] = [];
  let invalid = 0;
  try {
    for await (const entry of await opendir(await files.path(EVENT_DIRECTORY))) {
      if (TEMP.test(entry.name)) {
        if (prune && entry.isFile()) await pruneTemp(files, entry.name);
      } else if (EVENT_FILENAME.test(entry.name) && entry.isFile()) names.push(entry.name);
      else if (METER_NAME.test(entry.name) && entry.isFile()) meters.push(entry.name);
      else if (!LOCK.test(entry.name)) invalid++;
    }
  } catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
  return { names: names.sort(), meters: meters.sort(), invalid };
}

/** 仅显式状态查询读积压，逐文件跳过已确认的行和其他授权周期。只统计完整行，不推进游标。 */
export async function uploadBacklog(files: ProjectFiles, epoch: string, positions: Record<string, number>) {
  const { names, meters } = await eventFiles(files);
  let pending = 0, priority = 0, damaged = 0;
  for (const name of names.slice(-MAX_LOG_FILES)) {
    const lines = (await files.read(EVENT_DIRECTORY + "/" + name, MAX_LOG_BYTES + 8192)).split("\n");
    for (let i = positions[name] ?? 0; i < lines.length - 1; i++) {
      try {
        if (JSON.parse(lines[i]!).upload_epoch !== epoch) continue;
        pending++;
        if (name.endsWith(".priority.jsonl")) priority++;
      } catch { damaged++; }
    }
  }
  for (const name of meters.filter(n => closedMeter(n) && positions[n] !== METER_DONE)) {
    try { pending += (await readHour(files, name)).slice(positions[name] ?? 0).filter(row => row.upload_epoch === epoch).length; }
    catch { damaged++; }
  }
  return { pending, priority, damaged, truncated: names.length > MAX_LOG_FILES };
}
