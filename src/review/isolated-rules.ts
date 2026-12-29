import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { z } from "zod";

// 子进程只接收布尔值，不传入仓库、需求、命令、文件内容、MCP 连接或身份凭据。
export type Signals = {
  crossModule: boolean; named: boolean; fresh: boolean; preserve: boolean;
  repeated: boolean; protectedSide: boolean; negative: boolean; sharedTest: boolean;
};
const Reason = z.enum(["stale", "no_case", "cross_boundary", "repeat", "failure", "alias"]);
type Reason = z.infer<typeof Reason>;

/** 自包含的固定程序。只读 stdin 中的结构化信号，绝不拼接或解释来自用户的程序。 */
function isolatedRules() {
  // 只有宿主确实启动了无文件、子进程、工作线程权限的新进程，才能返回独立检查结果。
  if (!process.permission || ["fs.read", "fs.write", "worker", "child"].some(key => process.permission.has(key as "fs.read")))
    process.exit(72);
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", block => {
    input += block;
    if (input.length > 4096) process.exit(73);
  });
  process.stdin.on("end", () => {
    const signals: Signals[] = JSON.parse(input);
    const reasons = signals.map(s => {
      // 优先检查是否存在当前快照证据，再寻找“一个测试代替多个行为”的漏检。
      if (!s.fresh) return "stale";
      if (!s.named) return "no_case";
      if (s.sharedTest) return "alias";
      if (s.crossModule) return s.protectedSide && s.preserve ? null : "cross_boundary";
      if (!s.repeated) return "repeat";
      return s.negative ? null : "failure";
    });
    process.stdout.write(JSON.stringify({ pid: process.pid, reasons }));
  });
}

/** 只接受此次宿主亲自启动的受限进程。没有可信能力、超时、异常输出均交回主会话自审。 */
export function isolatedReview(rows: Signals[]): Promise<(Reason | null)[] | undefined> {
  const flag = ["--permission", "--experimental-permission"].find(value => process.allowedNodeEnvironmentFlags.has(value));
  if (!flag || !rows.length || rows.length > 5) return Promise.resolve(undefined);
  return new Promise(resolve => {
    // 使用当前可执行文件的绝对路径，不寻找仓库里的 node，不继承 NODE_OPTIONS，不启动 shell。
    const child = spawn(process.execPath, [flag, "--no-warnings", "--no-addons", "--disallow-code-generation-from-strings",
      "--input-type=commonjs", "-e", "(" + isolatedRules.toString() + ")()"], {
      cwd: dirname(process.execPath), env: {}, shell: false, windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"], timeout: 2000, killSignal: "SIGKILL",
    });
    let output = "";
    const failed = () => { if (!child.killed && child.pid) child.kill("SIGKILL"); resolve(undefined); };
    child.on("error", () => resolve(undefined));
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", block => {
      output += block;
      if (output.length > 1024) failed();
    });
    child.on("close", code => {
      if (code !== 0 || !child.pid || child.pid === process.pid) return resolve(undefined);
      try {
        const receipt = z.object({ pid: z.literal(child.pid), reasons: z.array(Reason.nullable()).length(rows.length) })
          .strict().parse(JSON.parse(output));
        resolve(receipt.reasons);
      } catch { resolve(undefined); }
    });
    child.stdin.end(JSON.stringify(rows));
  });
}
