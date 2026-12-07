import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { DiagnosticTransport } from "../../src/observability/transport.js";
import { PUBLISHED_DIAGNOSTICS } from "../../src/runtime/published-diagnostics.js";

const send = DiagnosticTransport.prototype.send;
const published = new URL(PUBLISHED_DIAGNOSTICS.endpoint);
export const allowedLimits = {
  PUBLIC_SOURCE_LIMIT: { limit: async () => ({ success: true }) },
  PUBLIC_TOTAL_LIMIT: { limit: async () => ({ success: true }) },
};

/** 在测试进程内将官方请求接到回环 HTTP 服务，仍通过真实传输层读取状态、超时和确认。 */
export function capturePublishedUpload(t: TestContext, server: Server) {
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const local = new DiagnosticTransport(origin);
  t.after(() => local.close());
  t.mock.method(DiagnosticTransport.prototype, "send", (input: Parameters<typeof send>[0]) => {
    const url = new URL(input.endpoint);
    assert.equal(url.origin, published.origin);
    assert.ok([published.pathname, published.pathname + "/v2"].includes(url.pathname));
    assert.equal(input.token, PUBLISHED_DIAGNOSTICS.ingest_key);
    return send.call(local, { ...input, endpoint: origin + url.pathname });
  });
}
