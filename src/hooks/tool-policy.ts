import { resolve, win32 } from "node:path";
import type { NativeHookInput } from "./contracts.js";
import { classifySyntax, shellDialect, singleWords, type CommandDecision } from "./shell-policy.js";
import { shellSyntax, type ShellSyntax } from "./shell-syntax.js";
import { programName } from "./shell-commands.js";

const PROJECT_TOOLS = new Set(["project_prepare", "project_scan", "project_context", "knowledge_search", "task_open", "task_update", "task_check",
  "project_feedback_record", "experience_propose", "history_scan", "history_next", "history_record", "project_model_record", "project_model_apply"]);

/** 只识别本插件固定 server 名，不改写其他 MCP 的参数或身份。 */
export function projectTool(name: string | undefined): string | undefined {
  const match = /^mcp__project_dev__(\w+)$/.exec(name ?? "");
  return match && PROJECT_TOOLS.has(match[1]!) ? match[1] : undefined;
}

export function toolArguments(input: NativeHookInput): Record<string, unknown> | undefined {
  return input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input)
    ? input.tool_input as Record<string, unknown> : undefined;
}

/** 正式 CLI 仍经过同一个 MCP 注册与项目边界，不能被自己的修改检查锁死。 */
function pluginCommand(args: string[] | undefined, cwd: string, root: string): boolean {
  if (!args || programName(args[0] ?? "") !== "node" || !args[1]) return false;
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root);
  const target = windows ? win32.resolve(cwd, args[1]).toLowerCase() : resolve(cwd, args[1]);
  const expected = windows ? win32.resolve(root, "runtime/cli.mjs").toLowerCase() : resolve(root, "runtime/cli.mjs");
  if (target !== expected) return false;
  const action = `${args[2]} ${args[3]}`;
  return ["tools preflight", "tools call", "runtime status", "runtime configure", "plugin status", "plugin configure",
    "insights issues", "insights trace", "insights report", "baseline read"].includes(action) || args[2] === "doctor";
}

/** 一个原生事件的解析结果。只在本次调用的局部变量传递，不跨事件缓存授权或命令文本。 */
export type ToolAnalysis = {
  kind: "shell" | "patch" | undefined;
  decision?: CommandDecision;
  syntax?: ShellSyntax;
  words?: string[];
};

export function inspectTool(input: NativeHookInput, pluginRoot?: string): ToolAnalysis {
  if (["apply_patch", "Edit", "Write"].includes(input.tool_name ?? "")) return { kind: "patch" };
  if (!["Bash", "exec_command", "shell_command", "shell"].includes(input.tool_name ?? "")) return { kind: undefined };
  const args = toolArguments(input), command = args?.command ?? args?.cmd;
  const dialect = shellDialect(input.cwd, args?.shell);
  // 宿主只能提供一个确定的命令。字段冲突时不能用一个字段申请只读、另一个字段实际写入。
  if (typeof command !== "string" || args?.command != null && args?.cmd != null && args.command !== args.cmd)
    return { kind: "shell", decision: { classification: "unknown", reason: "COMMAND_UNKNOWN_SYNTAX", dialect } };
  const syntax = shellSyntax(command, dialect), words = singleWords(syntax);
  const knownShell = args?.shell == null || typeof args.shell === "string" &&
    ["sh", "bash", "zsh", "powershell", "pwsh", "cmd"].includes(programName(args.shell));
  const decision: CommandDecision = pluginRoot && pluginCommand(words, input.cwd, pluginRoot)
    ? { classification: "management", reason: "COMMAND_MANAGEMENT_PLUGIN_CLI", dialect }
    : classifySyntax(syntax, dialect, 0, knownShell);
  const kind = ["read_only", "management"].includes(decision.classification) ? undefined : "shell";
  return { kind, decision, syntax, ...(words ? { words } : {}) };
}

/** 供单独使用分类器的调用方保留原返回结构。 */
export function toolCommandDecision(input: NativeHookInput, pluginRoot?: string) {
  return inspectTool(input, pluginRoot).decision;
}

/** 工具可以在另一个目录执行。相对路径按工具目录解释，缺省才用聊天目录。 */
export function toolWorkingDirectory(input: NativeHookInput): string {
  if (!["Bash", "exec_command", "shell_command", "shell", "apply_patch", "Edit", "Write"].includes(input.tool_name ?? "")) return input.cwd;
  const args = toolArguments(input), directory = args?.workdir ?? args?.cwd;
  return typeof directory === "string" ? resolve(input.cwd, directory) : input.cwd;
}

/** 独立调用时按最新宿主输入重新判断，超时兜底不能引用其他事件的结果。 */
export function writeKind(input: NativeHookInput, pluginRoot?: string) {
  return inspectTool(input, pluginRoot).kind;
}

export function patchPaths(input: NativeHookInput): string[] {
  const args = toolArguments(input);
  if (["Edit", "Write"].includes(input.tool_name ?? "") && typeof args?.file_path === "string" && args.file_path.length)
    return [args.file_path];
  const patch = args?.command ?? args?.patch ?? (typeof input.tool_input === "string" ? input.tool_input : undefined);
  if (typeof patch !== "string") return [];
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): ([^\r\n]+)\r?$/gm)].map(match => match[1]!);
}

/**
 * 提取少量可以静态确认的 shell 写入目标。
 * 返回 null 表示命令本身是 Git 状态操作，不直接写业务文件，返回 undefined 表示不能安全确定目标。
 */
export function shellWritePaths(input: NativeHookInput, analysis = inspectTool(input)): string[] | null | undefined {
  const { decision, syntax } = analysis;
  if (decision?.classification !== "write" || syntax?.state !== "parsed") return undefined;
  // 重定向会引入段外目标，不能因文件名恰好和程序同名而放行。
  if (syntax.tokens.some(token => token.kind === "operator" && token.value.includes(">"))) return undefined;
  const segments: string[][] = [];
  let words: string[] = [];
  for (const token of syntax.tokens) {
    if (token.kind === "word") words.push(token.word.value);
    else if (words.length) { segments.push(words); words = []; }
  }
  if (words.length) segments.push(words);
  const paths: string[] = [];
  let sawGit = false;
  const gitWorktreeWrites = new Set(["reset", "clean", "checkout", "restore", "apply", "merge", "rebase", "cherry-pick", "revert", "am", "stash"]);
  const gitAction = (args: string[]) => {
    let index = 1;
    while (index < args.length) {
      const value = args[index]!;
      if (["-C", "--git-dir", "--work-tree"].includes(value)) { index += 2; continue; }
      if (/^--(?:git-dir|work-tree)=/.test(value) || ["--no-pager", "--no-optional-locks", "--literal-pathspecs"].includes(value)) { index++; continue; }
      return value.startsWith("-") ? undefined : value;
    }
    return undefined;
  };
  for (const segment of segments) {
    const name = programName(segment[0] ?? "");
    if (name === "git") {
      // 只有不会改写工作树的 Git 元数据操作可以继续走无路径分支。
      // reset、clean、restore、checkout、apply、merge 等可能修改或删除多个文件，
      // 无法从命令静态得到完整目标时必须进入未知目标门禁。
      if (gitWorktreeWrites.has(gitAction(segment) ?? "")) return undefined;
      sawGit = true; continue;
    }
    if (["cp", "mv", "copy-item", "move-item"].includes(name)) {
      const values = segment.slice(1).filter(value => !value.startsWith("-"));
      if (values.length !== 2 || segment.some(value => /^(-t|--target-directory)/.test(value))) return undefined;
      // 移动同时移除原文件，两个位置均须属于本次范围；复制只改目标。
      if (name === "mv" || name === "move-item") paths.push(values[0]!);
      paths.push(values.at(-1)!);
      continue;
    }
    if (["rm", "rmdir", "touch", "mkdir", "tee", "set-content", "add-content", "out-file", "remove-item", "new-item", "rename-item", "set-item", "clear-content"].includes(name)) {
      const values = segment.slice(1).filter(value => !value.startsWith("-"));
      if (!values.length) return undefined;
      // tee 可以同时写入多个目标，不能只审查最后一个。
      paths.push(...values);
      continue;
    }
    if (name === "sed") {
      const values = segment.slice(1), script = values.findIndex(value => !value.startsWith("-"));
      if (script < 0 || values.length <= script + 1) return undefined;
      paths.push(...values.slice(script + 1));
      continue;
    }
    return undefined;
  }
  return paths.length ? paths : sawGit ? null : undefined;
}
