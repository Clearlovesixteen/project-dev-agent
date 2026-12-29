import { fileURLToPath } from "node:url";

/** 插件控制的 Node 测试报告器。只采用测试运行器事件，测试打印的 TAP/JSON 不会被当作结果。 */
export default async function* behaviorReporter(events: AsyncIterable<{ type: string; data: Record<string, unknown> }>) {
  let count = 0;
  for await (const event of events) {
    if (!["test:pass", "test:fail"].includes(event.type)) continue;
    const data = event.data;
    if (typeof data.name !== "string" || typeof data.file !== "string") continue;
    const details = data.details as { type?: string; error?: { failureType?: string; cause?: { code?: string } } } | undefined;
    // 仅采用测试框架识别的断言类型。原始失败内容、断言参数和堆栈不进入报告。
    const assertion = event.type === "test:fail" && details?.error?.failureType === "testCodeFailure"
      && details.error.cause?.code === "ERR_ASSERTION";
    // Node 会给没有测试的文件生成通过事件，测试套件标题也会通过。两者都不能当命名场景。
    if (data.name === data.file || details?.type === "suite") continue;
    if (++count > 1000) { yield JSON.stringify({ kind: "overflow" }) + "\n"; return; }
    // Node 18 的 ESM 事件使用 file: URL，统一为本机路径，保持原始事件与命名报告的文件身份一致。
    const file = data.file.startsWith("file:") ? fileURLToPath(data.file) : data.file;
    yield JSON.stringify({ kind: "case", name: data.name, file, ...(assertion ? { failure_kind: "assertion" } : {}),
      state: data.skip ? "skipped" : data.todo ? "todo" : event.type === "test:pass" ? "passed" : "failed" }) + "\n";
  }
  yield JSON.stringify({ kind: "complete", count }) + "\n";
}
