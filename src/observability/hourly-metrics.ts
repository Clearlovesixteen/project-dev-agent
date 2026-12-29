import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";
import { EventAttributes, LegacyDiagnosticEvent, type TelemetryEvent } from "./contracts.js";
import type { EventLine } from "./daily-events.js";

// 汇总和明细共用日期锁，但独立限额。每小时最多 320 个计数单元、32 KiB；不保存项目、命令、文件或会话。
export const METER_NAME = /^\d{4}-\d\d-\d\d\.(?:[01]\d|2[0-3])\.mtr$/;
export const METER_DONE = 1000;
const MAX_CELLS = 320, LIMIT = 32_768;
const BUCKETS = [10, 50, 100, 250, 500, 1000, 2000, 5000, 30000];
const outcome = z.enum(["ok", "incomplete", "error", "skipped", "degraded", "deny", "stale", "failed", "timed_out"]);
const size = z.number().int().min(0).max(100000);
const Cell = z.tuple([EventAttributes.shape.transport.unwrap(), EventAttributes.shape.tool.nullable(),
  EventAttributes.shape.event.nullable(), outcome, z.number().int().min(0).max(BUCKETS.length), size, size, LegacyDiagnosticEvent.shape.mode])
  .refine(row => row[6] <= row[5]);
const Meter = z.object({
  id: z.uuid(), install: z.uuid(), epoch: z.uuid().nullable(), version: LegacyDiagnosticEvent.shape.runtime_version.max(50),
  truncated: z.boolean(), cells: z.array(Cell).max(MAX_CELLS),
}).strict();
type Meter = z.infer<typeof Meter>;
type Sample = { row: EventLine; cell: z.infer<typeof Cell> };

/** 仅内容损坏属于已确认的永久错误。文件系统异常必须保留游标等待下次读取。 */
export class InvalidMeter extends Error {}

/** 常规小时保留原单段格式。切换版本、身份或授权时分段，整小时仍共用同一容量上限。 */
function decode(raw: string): Meter[] {
  const value: unknown = JSON.parse(raw);
  const segments = Array.isArray(value) ? value : [value];
  if (!segments.length || segments.length > MAX_CELLS) throw new InvalidMeter();
  const meters = segments.map(segment => Meter.parse(segment));
  const count = meters.reduce((sum, segment) => sum + segment.cells.length, 0);
  if (count > MAX_CELLS || meters.some(segment => !segment.cells.length)) throw new InvalidMeter();
  return meters;
}

const encode = (meters: Meter[]) => JSON.stringify(meters.length === 1 ? meters[0] : meters);

function sample(event: TelemetryEvent): z.infer<typeof Cell> | undefined {
  const bucket = BUCKETS.findIndex(limit => event.duration_ms <= limit);
  const latency = bucket < 0 ? BUCKETS.length : bucket;
  if (event.event_name === "hook.finished" && event.attributes.event)
    return ["hook", null, event.attributes.event, event.context?.decision === "deny" ? "deny" : event.outcome, latency, 0, 0, event.mode];
  if (event.event_name === "tool.finished" && event.attributes.tool)
    return [event.attributes.transport ?? "mcp", event.attributes.tool, null, event.outcome, latency, 0, 0, event.mode];
  if (event.event_name === "validation.finished") {
    const result = event.reason_code === "VALIDATION_STALE" ? "stale" : event.reason_code === "VALIDATION_FAILED" ? "failed"
      : event.reason_code === "VALIDATION_TIMED_OUT" ? "timed_out" : event.outcome;
    return ["runner", null, null, result, latency, 0, 0, event.mode];
  }
}

const directory = "project-dev-agent/telemetry/events/";
const meterName = (iso: string) => iso.slice(0, 10) + "." + iso.slice(11, 13) + ".mtr";

// 上传只读取封存小时。追加发生在写入日期锁内；跨小时写入预留一分钟收尾时间。
export function closedMeter(name: string, now = Date.now()) {
  return METER_NAME.test(name) && name < meterName(new Date(now - 60_000).toISOString());
}

/** 日期锁内按每条事件的 UTC 时间分组，跨整点的批次也只对各小时各写一次。 */
export async function countHour(files: ProjectFiles, entries: EventLine[], kept: Set<EventLine>, now?: number) {
  const groups = new Map<string, Sample[]>();
  const override = now === undefined ? undefined : new Date(now).toISOString();
  for (const row of entries) {
    const cell = sample(row.event);
    if (!cell) continue;
    const name = meterName(override ?? row.event.occurred_at);
    const group = groups.get(name) ?? [];
    group.push({ cell, row });
    groups.set(name, group);
  }
  for (const [name, samples] of groups)
    await appendHour(files, directory + name, samples, kept);
}

async function appendHour(files: ProjectFiles, file: string, samples: Sample[], kept: Set<EventLine>) {
  let raw: string | undefined, meters: Meter[] = [];
  try { raw = await files.read(file, LIMIT); meters = decode(raw); }
  catch (error) { if (raw === undefined && !hasCode(error, "ENOENT")) throw error; }
  let count = meters.reduce((sum, meter) => sum + meter.cells.length, 0);
  const damaged = raw !== undefined && meters.length === 0;
  for (const { cell, row } of samples) {
    const { event } = row;
    let meter = meters.find(item => item.install === event.install_id && item.epoch === event.upload_epoch && item.version === event.runtime_version);
    const saved = meter?.cells.find(c => c[0] === cell[0] && c[1] === cell[1] && c[2] === cell[2] && c[3] === cell[3] && c[4] === cell[4] && c[7] === cell[7]);
    if (!saved && count >= MAX_CELLS) {
      for (const existing of meters) existing.truncated = true;
      continue;
    }
    if (!meter) {
      meter = { id: randomUUID(), install: event.install_id, epoch: event.upload_epoch, version: event.runtime_version,
        truncated: damaged, cells: [] };
      meters.push(meter);
    }
    const current = saved ?? cell;
    if (!saved) { meter.cells.push(cell); count++; }
    if (current[5] === 100000) { meter.truncated = true; continue; }
    current[5]++;
    if (kept.has(row)) current[6]++;
  }
  let next = encode(meters);
  if (Buffer.byteLength(next) > LIMIT) {
    // 极端频繁切换身份时元数据也占空间。保留旧计数和去重 ID，明确标记整小时不完整。
    const retained = raw !== undefined && !damaged ? decode(raw) : meters.slice(0, 1);
    next = encode(retained.map(meter => ({ ...meter, truncated: true })));
  }
  if (raw === next || Buffer.byteLength(next) > LIMIT) return;
  // 已持有采集日期锁。仅对可丢弃的计数使用同目录原子替换，省去业务文件的二次内容核对及强制刷盘。
  const target = await files.path(file, true);
  const temp = join(dirname(target), ".write-" + randomUUID() + ".tmp");
  const handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try { await handle.writeFile(next); } finally { await handle.close(); }
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/** 封存后通过旧版也接受的 report.generated 发送，不进入明细限额。固定行标识使回执丢失时可以幂等重试。 */
export async function readHour(files: ProjectFiles, name: string): Promise<TelemetryEvent[]> {
  if (!METER_NAME.test(name)) throw new Error("INVALID_METER");
  // 先完成磁盘读，避免把临时 I/O 故障误记为永久坏行。
  const raw = await files.read(directory + name, LIMIT);
  try { return decode(raw).flatMap(meter => reportRows(meter, name)); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) throw new InvalidMeter();
    throw error;
  }
}

/** 各段独立标识。版本变更不会重排旧段内的计数单元或改变其事件 ID。 */
function reportRows(meter: Meter, name: string): TelemetryEvent[] {
  const occurred_at = name.slice(0,10) + "T" + name.slice(11,13) + ":00:00.000Z";
  return meter.cells.map(([transport, tool, event, status, bucket, total, kept, mode], index) => {
    const key = createHash("sha256").update(meter.id + ":" + index).digest("hex");
    const event_id = key.slice(0,8) + "-" + key.slice(8,12) + "-4" + key.slice(13,16) + "-8" + key.slice(17,20) + "-" + key.slice(20,32);
    return LegacyDiagnosticEvent.parse({
      schema_version: 1, event_name: "report.generated", outcome: "ok", policy_version: 1, evidence_level: "observed",
      event_id, install_id: meter.install, trace_id: key, occurred_at, mode, runtime_version: meter.version, upload_epoch: meter.epoch,
      project_id: null, session_id: null, task_id: null, duration_ms: 0,
      reason_code: ("METRIC_" + transport + "_" + status + "_" + (BUCKETS[bucket] ?? "OVER")).toUpperCase(),
      attributes: { transport, ...(tool && { tool }), ...(event && { event }), candidate_count: total, selected_count: kept,
        truncated: meter.truncated || kept < total, coverage: meter.truncated ? "partial" : "observed" },
    });
  });
}
