import { z } from "zod";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";

/** 上传失败只保留稳定错误码，避免把响应正文、地址或凭证写入运行状态。 */
export const UploadFailureReason = z.enum([
  "UPLOAD_HTTP_400", "UPLOAD_HTTP_401", "UPLOAD_HTTP_403", "UPLOAD_HTTP_404", "UPLOAD_HTTP_405",
  "UPLOAD_HTTP_408", "UPLOAD_HTTP_409", "UPLOAD_HTTP_429", "UPLOAD_HTTP_500", "UPLOAD_HTTP_502",
  "UPLOAD_HTTP_503", "UPLOAD_HTTP_504", "UPLOAD_TIMEOUT_CONNECT", "UPLOAD_TIMEOUT_RESPONSE", "UPLOAD_TIMEOUT_ACK",
  "UPLOAD_ACK_MISMATCH", "UPLOAD_RESPONSE_LIMIT", "UPLOAD_RESPONSE_INVALID", "UPLOAD_PROXY_INVALID",
  "UPLOAD_NETWORK_OR_RESPONSE", "UPLOAD_QUEUE_UNAVAILABLE",
]);
export type UploadFailureReason = z.infer<typeof UploadFailureReason>;

export const UploadCursor = z.object({
  epoch: z.uuid(), positions: z.record(z.string(), z.number().int().nonnegative()),
  failures: z.number().int().min(0).max(10).default(0), next_attempt: z.number().nonnegative().default(0),
  // 旧客户端可能已写入 413、522 等未列举状态；保留原进度并转换为旧 schema 认识的错误码。
  last_error: z.union([UploadFailureReason, z.string().regex(/^UPLOAD_HTTP_[45]\d{2}$/).transform(() => "UPLOAD_NETWORK_OR_RESPONSE" as const)]).nullable().default(null),
  last_failed_at: z.string().datetime().nullable().default(null),
}).strict();
export type UploadCursorValue = z.infer<typeof UploadCursor>;

export async function readUploadCursor(files: ProjectFiles): Promise<UploadCursorValue | null> {
  try { return UploadCursor.parse(JSON.parse(await files.read("project-dev-agent/telemetry/upload.json"))); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}
