import { closedMeter, InvalidMeter, METER_DONE, METER_NAME, readHour } from "./hourly-metrics.js";
import { eventFiles } from "./event-files.js";
import type { ProjectFiles } from "../storage/project-files.js";
import { DiagnosticEvent, type TelemetryEvent } from "./contracts.js";
import { EVENT_DIRECTORY, MAX_LOG_BYTES, MAX_LOG_DAYS } from "./daily-events.js";
import { inspectRemoteEvent, type RejectionReason } from "./batch.js";

export type UploadPositions = Record<string, number>;
export interface LocalUploadRejection { file: string; line: number; reason: RejectionReason }
export interface UploadPage { events: TelemetryEvent[]; positions: UploadPositions; discarded: LocalUploadRejection[]; }
export interface UploadQueueResult { pages: UploadPage[]; positions: UploadPositions; invalid: number; pending: boolean; truncated: boolean; }

/** 一次读取最多四批。每页持有独立游标快照，后页失败不能撤回已确认的前页。 */
export async function uploadQueue(files: ProjectFiles, epoch: string, previous: UploadPositions, batchSize: number) {
  const index = await eventFiles(files);
  // 汇总有独立位置；一天近千条普通明细被限额后，该日的封存计数仍能续传。
  const closed = index.meters.filter(name => closedMeter(name));
  const names = [...index.names, ...closed.slice(-MAX_LOG_DAYS * 24)].sort();
  let truncated = closed.length > MAX_LOG_DAYS * 24;
  const positions = Object.fromEntries(names.filter(name => previous[name] !== undefined).map(name => [name, previous[name]!]));
  const activeDays = new Set<string>();
  const pages: UploadPage[] = []; let batch: TelemetryEvent[] = [], discarded: LocalUploadRejection[] = [], invalid = 0;
  const flush = () => { pages.push({ events: batch, positions: { ...positions }, discarded }); batch = []; discarded = []; };
  for (const name of names) {
    const meter = METER_NAME.test(name);
    if (meter && positions[name] === METER_DONE) continue;
    let lines: string[] | TelemetryEvent[];
    if (meter) {
      try { lines = await readHour(files, name); }
      catch (error) {
        // 暂时打不开的小时不推进、不计坏行，允许后续明细照常发送。确认内容损坏才以本地拒绝回执结算。
        if (!(error instanceof InvalidMeter)) { truncated = true; continue; }
        invalid++;
        positions[name] = METER_DONE;
        discarded.push({ file: name, line: 1, reason: "EVENT_SCHEMA" });
        if (discarded.length === 50) {
          flush(); if (pages.length === 4) return { pages, positions, invalid, pending: true, truncated };
        }
        continue;
      }
    } else lines = (await files.read(`${EVENT_DIRECTORY}/${name}`, MAX_LOG_BYTES + 8192)).split("\n");
    const length = meter ? lines.length : lines.length - 1;
    if ((positions[name] ?? 0) >= length) continue;
    // 窗口按有新行的日期计数。已确认的日期不能反复占位，同日的预留文件有独立行游标。
    const day = name.slice(0, 10);
    if (!activeDays.has(day) && activeDays.size >= MAX_LOG_DAYS) { truncated = true; break; }
    activeDays.add(day);
    // 没有换行的尾部可能还在追加，不能消费或推进。
    for (let index = positions[name] ?? 0; index < length; index++) {
      const line = lines[index]!;
      let raw: unknown = line;
      if (typeof line === "string") {
        try { raw = JSON.parse(line); } catch { /* 损坏行只记录位置和固定码。 */ }
      }
      // 小时汇总已通过旧版事件白名单，跳过多余的序列化和反序列化；仍执行远端容量、时效与授权检查。
      const parsed = typeof line === "string" ? DiagnosticEvent.safeParse(raw).data : line;
      const checked = parsed && parsed.upload_epoch !== epoch ? undefined : inspectRemoteEvent(raw, Date.now());
      // 安装身份改变时先结算旧页，不能让一个混合安装批次反复被旧接收端拒绝。
      if (checked && "event" in checked && batch.length && batch[0]!.install_id !== checked.event.install_id) {
        flush();
        if (pages.length === 4) return { pages, positions, invalid, pending: true, truncated };
      }
      positions[name] = meter && index === length - 1 ? METER_DONE : index + 1;
      if (checked && "reason" in checked) { invalid++; discarded.push({ file: name, line: index + 1, reason: checked.reason }); }
      else if (checked) batch.push(checked.event);
      if (batch.length === batchSize || discarded.length === 50) {
        flush(); if (pages.length === 4) return { pages, positions, invalid, pending: true, truncated };
      }
    }
  }
  if (batch.length || discarded.length) flush();
  return { pages, positions, invalid, pending: truncated, truncated };
}
