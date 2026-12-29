import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { DiagnosticContext } from "./diagnostic-context.js";

type Timings = NonNullable<DiagnosticContext["timings_ms"]>;
const active = new AsyncLocalStorage<Timings>();

/** 独立的异步作用域避免并行 MCP 请求串账。没有启用观测的调用不创建记录。 */
export function collectTimings<T>(timings: Timings, action: () => Promise<T>): Promise<T> {
  return active.run(timings, action);
}

/** 只测固定阶段，不在计时器中保存路径、对象或参数。失败仍保留已耗费的时间。 */
export async function timed<T>(phase: keyof Timings, action: () => Promise<T>): Promise<T> {
  const values = active.getStore();
  if (!values) return action();
  const start = performance.now();
  try {
    return await action();
  } finally {
    values[phase] = Math.min(86_400_000, (values[phase] ?? 0) + Math.max(0, Math.round(performance.now() - start)));
  }
}
