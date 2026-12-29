import { createHash } from "node:crypto";
import type { TelemetryEvent } from "./contracts.js";
import {
  assertAcknowledgementV2,
  hasDiagnosticDetail,
  legacyDiagnosticProjection,
  type BatchAcknowledgementV2,
} from "./batch.js";
import { DiagnosticHttpError, type DiagnosticTransport } from "./transport.js";

const hash = (events: unknown[]) => createHash("sha256").update(JSON.stringify(events)).digest("hex");
type PageResult = { accepted: number; omitted: number; rejected: BatchAcknowledgementV2["rejected"] };
export type UploadDestination = {
  endpoint: string;
  token: string;
  signal: AbortSignal;
  unchanged: () => Promise<boolean>;
  legacyOnly: boolean;
};

/** 较旧的 v2 Worker 会逐条拒绝新白名单。只撤去本版明确增加的上下文字段。 */
function priorDetail(event: TelemetryEvent) {
  if (!event.context) return;
  const { timings_ms, stale_reason, stale_stage, guard_progress, context_refresh, check_mode, input_group, ...context } = event.context;
  if ([timings_ms, stale_reason, stale_stage, guard_progress, context_refresh, check_mode, input_group].every(value => value === undefined)) return;
  return { ...event, context };
}

/** 每个子批独立验证确认，拒收位置映射回原页。失败时由上层保留整页游标，服务端按事件 ID 去重。 */
export async function sendPage(
  sender: DiagnosticTransport,
  destination: UploadDestination,
  events: TelemetryEvent[],
  offset = 0,
): Promise<PageResult> {
  if (!events.length) return { accepted: 0, omitted: 0, rejected: [] };
  const { endpoint, token, signal, unchanged } = destination;
  const authorize = async () => {
    signal.throwIfAborted();
    if (!(await unchanged())) throw new Error("UPLOAD_CONFIGURATION_CHANGED");
  };
  const detailed = events.filter(hasDiagnosticDetail).length;
  try {
    if (detailed && !destination.legacyOnly) {
      const url = new URL(endpoint);
      url.pathname = url.pathname.replace(/\/$/, "") + "/v2";
      const batch_id = hash(events);
      try {
        await authorize();
        const ack = await sender.send({
          endpoint: url.href,
          token,
          signal,
          profile: 2,
          body: JSON.stringify({ schema_version: 2, batch_id, install_id: events[0]!.install_id, events }),
        });
        if (!("schema_version" in ack)) throw new Error("UPLOAD_ACK_MISMATCH");
        assertAcknowledgementV2(ack, batch_id, events.length);
        const retry: TelemetryEvent[] = [], original: number[] = [], rejected: PageResult["rejected"] = [];
        for (const item of ack.rejected) {
          const prior = item.reason === "EVENT_SCHEMA" ? priorDetail(events[item.index]!) : undefined;
          if (prior) { retry.push(prior); original.push(offset + item.index); }
          else rejected.push({ ...item, index: offset + item.index });
        }
        if (!retry.length) return { accepted: ack.accepted_indexes.length, omitted: 0, rejected };
        // 保留拒绝项的事件 ID；降级后不再含新增字段，二次拒绝只记回执，不产生递归重试。
        const second = await sendPage(sender, destination, retry);
        for (const item of second.rejected) rejected.push({ ...item, index: original[item.index]! });
        return { accepted: ack.accepted_indexes.length + second.accepted, omitted: second.accepted, rejected };
      } catch (error) {
        if (!(error instanceof DiagnosticHttpError) || ![404, 405].includes(error.status)) throw error;
        destination.legacyOnly = true;
      }
    }
    await authorize();
    const projected = events.map(legacyDiagnosticProjection),
      batch_id = hash(projected);
    const ack = await sender.send({
      endpoint,
      token,
      signal,
      body: JSON.stringify({ schema_version: 1, batch_id, events: projected }),
    });
    if (!("acknowledged" in ack) || ack.batch_id !== batch_id || ack.acknowledged !== events.length)
      throw new Error("UPLOAD_ACK_MISMATCH");
    return { accepted: events.length, omitted: detailed, rejected: [] };
  } catch (error) {
    if (!(error instanceof DiagnosticHttpError) || error.status !== 413) throw error;
    if (events.length === 1) {
      // 代理也可能返回 413。单条事件只有收到接收端明确的永久超限凭据后才可跳过。
      if (!error.confirmedSizeLimit) throw error;
      return { accepted: 0, omitted: 0, rejected: [{ index: offset, reason: "EVENT_TOO_LARGE" }] };
    }
    const middle = Math.ceil(events.length / 2);
    const left = await sendPage(sender, destination, events.slice(0, middle), offset);
    const right = await sendPage(sender, destination, events.slice(middle), offset + middle);
    return {
      accepted: left.accepted + right.accepted,
      omitted: left.omitted + right.omitted,
      rejected: [...left.rejected, ...right.rejected],
    };
  }
}
