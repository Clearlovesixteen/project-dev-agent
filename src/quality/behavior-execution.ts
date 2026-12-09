import { relative, resolve, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { AppError } from "../domain/error.js";
import { RelativePathSchema } from "../domain/common.js";
import type { ValidationPlanInput, ValidationRun } from "./validation-contracts.js";

type Check = ValidationPlanInput["checks"][number];
/** 输入预检和终端执行共用同一套命名测试约束，避免提示和实际执行能力分叉。 */
export function supportsBehaviorCommand(check: Pick<Check, "command" | "args" | "behavior_report">): boolean {
  if (check.behavior_report === "playwright") {
    const [cli, subcommand, ...files] = check.args;
    return check.command === "node" && cli === "node_modules/@playwright/test/cli.js" && subcommand === "test" && files.length > 0
      && files.every(path => RelativePathSchema.safeParse(path).success && /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(path)
        && !/[\\*?\[\](){}|^$+]/.test(path) && !path.startsWith("-"));
  }
  const targets = check.args.filter(arg => arg !== "--test");
  return check.command === "node" && check.args.length === targets.length + 1 && targets.length > 0
    && targets.every(arg => RelativePathSchema.safeParse(arg).success && /\.(?:[cm]?js)$/.test(arg)
      && !/[\*?\[\]]/.test(arg) && !arg.startsWith("-"));
}
/** 执行器选择报告器；包脚本的汇总退出码不能代替具体场景通过。 */
export function behaviorArguments(check: Check): string[] {
  if (!check.behavior_report) return check.args;
  const targets = check.args.filter(arg => arg !== "--test");
  if (!supportsBehaviorCommand(check))
    throw new AppError("BUSINESS_TEST_ADAPTER_COMMAND", "检查 " + check.id + " 的命名场景需使用 node --test 或 node node_modules/@playwright/test/cli.js test，加具体测试文件。", { check_id: check.id });
  if (check.behavior_report === "playwright") {
    const reporter = fileURLToPath(new URL(import.meta.url.endsWith(".mjs") ? "./playwright-reporter.mjs" : "./playwright-reporter.js", import.meta.url));
    // Playwright 将路径参数当成正则。锚定完整路径段并转义点号，避免额外执行相似文件。
    const paths = check.args.slice(2).map(path => "(?:^|[/\\\\])" + path.split("/").map(segment => segment.replaceAll(".", "\\.")).join("[/\\\\]") + "$");
    return [...check.args.slice(0, 2), ...paths, "--reporter=" + reporter];
  }
  const reporter = fileURLToPath(new URL(import.meta.url.endsWith(".mjs") ? "./behavior-reporter.mjs" : "./behavior-reporter.js", import.meta.url));
  return ["--test", `--test-reporter=${reporter}`, ...targets];
}

/** 从已验证的参数取得项目相对路径，给计划的来源指纹与场景绑定使用。 */
export function behaviorFiles(check: Check): string[] {
  if (!check.behavior_report) return [];
  const args = behaviorArguments(check);
  return (check.behavior_report === "playwright" ? check.args.slice(2) : args.slice(2)).map(path => posix.join(check.cwd, path));
}

/** 独立于截断控制台日志解析结构化事件；缺少结束事件、超限或错误内容都保持未核验。 */
export class BehaviorCapture {
  private buffer = "";
  private bytes = 0;
  private invalid = false;
  private complete = false;
  private readonly decoder = new StringDecoder("utf8");
  private readonly cases: NonNullable<ValidationRun["behavior"]>["cases"] = [];
  constructor(private readonly root: string, private readonly adapter: NonNullable<Check["behavior_report"]> = "node-test") {}
  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (this.bytes > 512_000) { this.invalid = true; return; }
    this.buffer += this.decoder.write(chunk);
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (this.complete) { this.invalid = true; continue; }
        if (event.kind === "complete" && event.count === this.cases.length) { this.complete = true; continue; }
        if (event.kind !== "case" || typeof event.name !== "string" || event.name.length > 300 || typeof event.file !== "string"
          || !["passed", "failed", "skipped", "todo"].includes(event.state) || this.cases.length >= 1000) { this.invalid = true; continue; }
        const file = event.file.startsWith("file:") ? fileURLToPath(event.file) : event.file;
        const path = relative(this.root, resolve(file)).split("\\").join("/");
        if (!RelativePathSchema.safeParse(path).success || posix.isAbsolute(path)) { this.invalid = true; continue; }
        const lines = event.assertion_lines;
        if (lines !== undefined && (this.adapter !== "playwright" || !Array.isArray(lines) || lines.length > 500 ||
          lines.some(line => !Number.isSafeInteger(line) || line <= 0))) { this.invalid = true; continue; }
        this.cases.push({ name: event.name, file: path, state: event.state, ...(lines ? { assertion_lines: lines } : {}) });
      } catch { this.invalid = true; }
    }
    if (this.buffer.length > 10_000) { this.invalid = true; this.buffer = ""; }
  }
  finish(): NonNullable<ValidationRun["behavior"]> {
    return { adapter: this.adapter, complete: this.complete && !this.invalid && !(this.buffer + this.decoder.end()).trim(), cases: this.cases };
  }
}
