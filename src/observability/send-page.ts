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
        return {
          accepted: ack.accepted_indexes.length,
          omitted: 0,
          rejected: ack.rejected.map((r) => ({ ...r, index: offset + r.index })),
        };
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
