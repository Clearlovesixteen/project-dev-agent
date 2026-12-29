import { fixtureProxy, isolateDiagnosticTraffic } from "./test-isolation.js";
import { EventEmitter } from "node:events";

const writes = new EventEmitter();
/** 同进程写入只发送内存通知。独立 Hook 不持有网络连接，MCP 会定时检查它写入的事件。 */
export function notifyDiagnosticWrite(home: string) {
  writes.emit(home);
}

export function startUploadScheduler(
  home: string,
  send: () => Promise<unknown>,
  idleMs = 30_000,
  debounceMs = 1000,
) {
  // 不改设置中的默认值，直接停用测试宿主的生产轮询，也不制造重试失败事件。
  if (isolateDiagnosticTraffic() && !fixtureProxy()) return () => {};
  let closed = false,
    running = false,
    dirty = false;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (delay: number) => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(tick, delay);
    timer.unref();
  };
  const tick = async () => {
    if (closed || running) return;
    running = true;
    dirty = false;
    try {
      await send();
    } catch {
      /* 下次发送重新读取游标和授权。 */
    } finally {
      running = false;
      schedule(dirty ? debounceMs : idleMs);
    }
  };
  const wake = () => {
    if (!dirty) {
      dirty = true;
      if (!running) schedule(debounceMs);
    }
  };
  writes.on(home, wake);
  schedule(0);
  return () => {
    closed = true;
    writes.off(home, wake);
    clearTimeout(timer);
  };
}
