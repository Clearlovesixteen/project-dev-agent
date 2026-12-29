import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { RelativePathSchema } from "../domain/common.js";
import { digest } from "../domain/digest.js";
import type { Task } from "../domain/task.js";
import { workspaceContent } from "../git/workspace-content.js";
import { hasCode, ProjectFiles } from "../storage/project-files.js";
import type { ValidationPlanInput, ValidationRun } from "./validation-contracts.js";

type Check = ValidationPlanInput["checks"][number];

/**
 * 只对不执行用户程序的原生 Node 单文件语法检查缩小输入范围。
 * 任意脚本、全局构建、命名场景、严格验收与冲突恢复均按完整快照复核。
 * 不按扩展名忽略仓库中的报告，JSON 和文档也可能是项目实际输入。
 */
export async function syntaxInputFingerprint(files: ProjectFiles, task: Task, check: Check): Promise<string | undefined> {
  const [flag, arg] = check.args;
  const targetArg = check.args.length === 3 && arg === "--" ? check.args[2] : check.args.length === 2 ? arg : undefined;
  const raw = targetArg?.replace(/^\.\//, "");
  if ((check.command !== "node" && check.command !== process.execPath) || (flag !== "--check" && flag !== "-c") || !raw
      || process.env.NODE_OPTIONS || check.behavior_report || task.strict_acceptance_fingerprint
      || task.workspace_baseline?.merge_recovery || task.business_plans?.length || task.business_plan_recoveries?.length
      || task.business_deltas?.length || task.business_model_policy || task.business_assessment?.state === "changed"
      || task.acceptance_criteria.some(item => item.business_check || item.business_delta_check)
      || raw.startsWith("-") || !/\.[cm]?[jt]s$/.test(raw) || !RelativePathSchema.safeParse(raw).success) return;
  const target = posix.join(check.cwd, raw);
  const paths = new Set([target, ...check.source_paths]);
  // Node 会根据目标源文件的最近包声明判断模块类型。更近位置后来出现的声明也要检出。
  for (let dir = posix.dirname(target); ; dir = posix.dirname(dir)) {
    paths.add(posix.join(dir, "package.json"));
    if (dir === ".") break;
  }
  if (paths.size > 32) return;
  const entries = [];
  try {
    for (const path of paths) {
      if (path.split("/").includes(".git")) return;
      const { entry } = await workspaceContent(files, path);
      if (entry.kind === "symlink" || (entry.kind !== "file" && (path === target || check.source_paths.includes(path)))) return;
      entries.push(entry);
    }
  } catch { return; } // 身份、权限或读取不确定时不能签发窄范围依据。
  return digest(JSON.stringify(["node-syntax-v1", task.id, task.baseline_head, task.baseline_branch,
    process.versions.node, process.execPath, check, entries]));
}

/** 成功结果必须有原始退出码。旧记录和未识别命令永远不能借用新的局部复用规则。 */
export async function matchesValidationSnapshot(files: ProjectFiles, task: Task, run: ValidationRun, snapshot: string) {
  if (!run.syntax_input || run.state !== "passed") return run.start_snapshot === snapshot && run.end_snapshot === snapshot;
  const check = task.validation_plans?.at(-1)?.plan.checks.find(item => item.id === run.check_id);
  return !!check && run.end_snapshot !== null && run.signal === null && run.exit_code === 0
    && run.command === check.command && run.cwd === check.cwd && JSON.stringify(run.args) === JSON.stringify(check.args)
    && run.syntax_input === await syntaxInputFingerprint(files, task, check);
}

/** 仅给无自定义配置的 Playwright 命名适配器隔离产物。
 * 配置文件可以动态指定输出目录，不能靠文本匹配猜测，存在配置或无法判定时按项目原样执行。
 */
export async function isolateDefaultReport(files: ProjectFiles, check: Check, args: string[]) {
  if (check.behavior_report !== "playwright" || args.some(arg => /^--(?:output|config)(?:=|$)/.test(arg))
      || process.env.PLAYWRIGHT_OUTPUT_DIR || process.env.PW_TEST_OUTPUT_DIR) return;
  for (const ext of ["ts", "js", "mts", "mjs", "cts", "cjs"]) {
    try {
      await files.path(posix.join(check.cwd, "playwright.config." + ext));
      return;
    } catch (error) { if (!hasCode(error, "ENOENT")) return; }
  }
  const out = ".project-dev/local/validation-output/" + randomUUID();
  await files.directory(out);
  args.push("--output=" + await files.path(out));
}
