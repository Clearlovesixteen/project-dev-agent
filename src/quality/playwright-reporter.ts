import { createWriteStream } from "node:fs";

type Step = { category: string; location?: { file: string; line: number }; error?: unknown; steps?: Step[] };
type RunCase = { title: string; location: { file: string }; expectedStatus: string; results: { status: string; retry: number; steps?: Step[] }[] };
type Suite = { allTests(): RunCase[] };
/** 只收当前测试文件里真正执行过的 expect 行。失败后重试或未执行的断言不能充当另一场景的证据。 */
function passedAssertions(file: string, steps: Step[]) {
  const pending = [...steps], passed = new Set<number>(), failed = new Set<number>();
  let visited = 0;
  while (pending.length && ++visited <= 4000) {
    const step = pending.pop()!;
    if (step.category === "expect" && step.location?.file === file && Number.isSafeInteger(step.location.line) && step.location.line > 0)
      (step.error ? failed : passed).add(step.location.line);
    if (step.steps) for (const child of step.steps) pending.push(child);
  }
  if (pending.length || passed.size > 500) return [];
  return [...passed].filter(line => !failed.has(line)).sort((a,b) => a - b);
}
/** 通过运行器专用管道取真实测试事件。普通控制台日志与用例自行打印的 JSON 仅作日志。 */
export default class PlaywrightBehaviorReporter {
  private suite?: Suite;
  onBegin(_config: unknown, suite: Suite) { this.suite = suite; }
  async onEnd(result: { status: string }) {
    const cases = this.suite?.allTests();
    if (!cases || cases.length > 1000) return;
    const lines = cases.map(item => {
      const first = item.results[0];
      // 预期失败、跳过、重试或中断都不能作为业务通过证据。
      const state = item.expectedStatus === "skipped" || first?.status === "skipped" ? "skipped"
        : item.expectedStatus === "passed" && item.results.length === 1 && first?.retry === 0 && first.status === "passed" ? "passed" : "failed";
      return JSON.stringify({ kind: "case", name: item.title, file: item.location.file, state,
        ...(state === "passed" ? { assertion_lines: passedAssertions(item.location.file, first?.steps ?? []) } : {}) });
    });
    if (result.status === "passed") lines.push(JSON.stringify({ kind: "complete", count: cases.length }));
    const stream = createWriteStream("", { fd: 3, autoClose: false });
    await new Promise<void>((resolve, reject) => {
      stream.once("error", reject);
      stream.end(lines.join("\n") + "\n", resolve);
    });
  }
}
