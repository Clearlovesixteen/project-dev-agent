import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { countHour } from "./hourly-metrics.js";
import type { ProjectFiles } from "../storage/project-files.js";
import type { TelemetryEvent } from "./contracts.js";

export const EVENT_DIRECTORY = "project-dev-agent/telemetry/events";
export const EVENT_FILENAME = /^\d{4}-\d{2}-\d{2}(?:\.priority)?\.jsonl$/;
export const MAX_LOG_DAYS = 40; // 三十天保留期外留出清理和日期切换余量。
export const MAX_LOG_FILES = MAX_LOG_DAYS * 2;
export const MAX_LOG_BYTES = 1_048_576;
const RESERVE_BYTES = MAX_LOG_BYTES / 4;
export type EventLine = { event: TelemetryEvent; line: string };

/** 上层持有同一 UTC 日期的跨进程锁。返回已追加的条数，旧上传游标按行继续有效。 */
async function appendLines(files: ProjectFiles, name: string, lines: string[], limit: number, firstLine?: () => string) {
  const path = await files.path(`${EVENT_DIRECTORY}/${name}`, true);
  const handle = await open(path, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("DIAGNOSTIC_LOG_INVALID");
    const header = stat.size === 0 && firstLine ? firstLine() : "";
    let size = stat.size + Buffer.byteLength(header), count = 0;
    for (const line of lines) {
      size += Buffer.byteLength(line);
      if (size > limit) break;
      count++;
    }
    if (header || count) await handle.writeFile(header + lines.slice(0, count).join(""));
    return count;
  } finally { await handle.close(); }
}

/** 普通流满后只保存开发失败、拒绝和降级。限额标记每个日期写一次，旧满文件原样保留。 */
export async function appendDailyEvents(files: ProjectFiles, date: string, entries: EventLine[], marker: () => string) {
  const count = await appendLines(files, `${date}.jsonl`, entries.map(entry => entry.line), MAX_LOG_BYTES - RESERVE_BYTES);
  const kept = new Set(entries.slice(0, count));
  const priority = entries.slice(count).filter(({ event }) => event.outcome === "error" || event.context?.decision === "deny"
    || event.outcome === "degraded" || event.outcome === "incomplete" && ["tool.finished", "validation.finished"].includes(event.event_name));
  if (count < entries.length) {
    const extra = await appendLines(files, `${date}.priority.jsonl`, priority.map(entry => entry.line), RESERVE_BYTES, marker);
    for (const entry of priority.slice(0, extra)) kept.add(entry);
  }
  // 汇总的故障不改变已成功写入的业务明细，也不阻塞调用方。
  await countHour(files, entries, kept).catch(() => {});
  return kept.size > 0;
}
