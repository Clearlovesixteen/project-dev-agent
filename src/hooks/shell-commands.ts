import { posix, win32 } from "node:path";
import type { ShellDialect, ShellWord } from "./shell-syntax.js";

export type CommandClass = "read_only" | "write" | "unknown" | "management";
/** 规范化跨平台程序名；只处理 exe，不把任意 bat/cmd 脚本伪装成同名系统程序。 */
export function programName(value: string) { return posix.basename(win32.basename(value)).replace(/\.exe$/i, "").toLowerCase(); }

const READ = new Set(["pwd", "ls", "cat", "nl", "head", "tail", "wc", "stat", "file", "readlink", "realpath", "rg", "grep",
  "shasum", "sha256sum", "md5", "md5sum", "cd", "echo", "printf"]);
const POWERSHELL_READ = new Set(["get-content", "get-childitem", "get-item", "get-location", "select-string", "select-object",
  "measure-object", "format-list", "format-table", "get-command", "get-filehash", "resolve-path", "test-path", "set-location", "write-output", "write-host"]);
const WRITE = new Set(["rm", "mv", "cp", "mkdir", "rmdir", "touch", "tee", "truncate", "dd", "patch", "chmod", "chown",
  "set-content", "add-content", "out-file", "remove-item", "move-item", "copy-item", "new-item", "rename-item", "set-item", "clear-content"]);

/** 只认静态引用与工作树内的字面路径，避免把引用选项、通配符、重定向或其他仓库当作展示参数。 */
function inventoryRead(action: string, rest: string[], dialect: ShellDialect) {
  const reference = (value: string | undefined) => !!value && !value.includes("..") &&
    value.split("/").every(part => /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(part) && !part.endsWith(".") && !part.endsWith(".lock"));
  // 标签创建、删除和编辑都与列表共用子命令。仅允许纯列表或按一个固定名称过滤。
  if (action === "tag") return rest[0] === "--list" && (rest.length === 1 || rest.length === 2 && reference(rest[1]));
  if (rest[0] !== "-r" || rest[1] !== "--name-only" || !reference(rest[2])) return false;
  const path = rest[3] === "--" && rest.length === 5 ? rest[4] : rest.length === 4 ? rest[3] : undefined;
  if (!path || path.startsWith("-") || dialect === "posix" && path.includes("\\")) return false;
  // 允许目录末尾的单个分隔符。空目录、绝对路径、双分隔符与父目录仍不能通过。
  return path.replace(/[\\/]$/, "").split(/[\\/]/).every(part => !!part && part !== ".." && /^[\p{L}\p{N}_. -]+$/u.test(part));
}

function gitCommand(args: string[], dialect: ShellDialect, localInventory: boolean): CommandClass {
  let index = 0;
  while (index < args.length) {
    const option = args[index]!;
    if (["-C", "--git-dir", "--work-tree"].includes(option)) { if (!args[index + 1]) return "unknown"; index += 2; }
    else if (/^--(?:git-dir|work-tree)=.+/.test(option) || ["--no-pager", "--no-optional-locks", "--literal-pathspecs"].includes(option)) index++;
    else break;
  }
  const action = args[index], rest = args.slice(index + 1), options = rest.slice(0, rest.indexOf("--") < 0 ? rest.length : rest.indexOf("--"));
  if (!action || action.startsWith("-")) return "unknown";
  if (options.some(arg => /^(?:--output|--ext-diff|--textconv|--no-index|--exec)(?:=|$)/.test(arg))) return "unknown";
  if (action === "ls-tree" || action === "tag")
    return localInventory && index === 0 && inventoryRead(action, rest, dialect) ? "read_only" : "unknown";
  if (["fetch", "pull", "switch", "worktree"].includes(action) || action === "checkout" && ["-b", "-B"].includes(rest[0] ?? "")) return "management";
  // 日志排查会在指定的 Git 目录列出引用；只接收引用过滤条件和明确的展示选项。
  if (action === "for-each-ref")
    return options.every(arg => !arg.startsWith("-") || /^--(?:format|sort)=.+$|^--count=\d+$/.test(arg)) ? "read_only" : "unknown";
  if (action === "branch") {
    // -v/-vv 和 -a/-r 的组合只展示分支。名称参数只有显式 --list 时才是过滤条件。
    const listing = options.includes("--list") || options.includes("-l");
    const display = (arg: string) => /^-[arv]+$/.test(arg)
      || ["--list", "-l", "--show-current", "--all", "--remotes", "--verbose"].includes(arg);
    const safeOptions = options.every(arg => display(arg) || listing && (!arg.startsWith("-")
      || /^--(?:no-)?(?:merged|contains)(?:=|$)|^--(?:points-at|sort|format)(?:=|$)/.test(arg)));
    return safeOptions && (rest.length === options.length || listing) ? "read_only" : "write";
  }
  if (["status", "diff", "show", "log", "ls-files", "rev-parse", "check-ignore", "--version"].includes(action)) return "read_only";
  return ["add", "commit", "reset", "restore", "checkout", "merge", "rebase", "cherry-pick", "clean", "apply"].includes(action) ? "write" : "unknown";
}

/** 仅白名单化常见本机监听和健康探测，禁止 lsof 设备缓存、curl 配置、上传、落盘和跳转。 */
function localProbe(name: string, args: string[]) {
  const port = (text?: string) => !!text && /^[1-9]\d{0,4}$/.test(text) && Number(text) <= 65535;
  if (name === "lsof") {
    const selector = args.filter(arg => arg.startsWith("-i"));
    return selector.length === 1 && port(selector[0]!.match(/^-i(?:TCP)?:([0-9]+)$/)?.[1])
      && args.every(arg => arg === selector[0] || /^-[nPta]+$/.test(arg) || arg === "-sTCP:LISTEN");
  }
  // -q 必须是第一项，避免 ~/.curlrc 将表面上的 GET 改成写文件或其他请求。
  if (name === "curl" && args[0] === "-q") {
    const url = args.at(-1)?.match(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]+)\/(?:api\/)?healthz?\/?$/);
    return port(url?.[1]) && args.slice(1, -1).every(arg => /^-[sfSI]+$/.test(arg) || ["--silent", "--show-error", "--fail", "--head"].includes(arg));
  }
  return false;
}

/** 这里只核对少量已知能力与危险选项；未知程序、表达式和执行扩展仍交修改准备检查。 */
export function commandCapability(words: ShellWord[], dialect: ShellDialect, localInventory = true): CommandClass {
  if (!words[0]) return "unknown";
  const name = programName(words[0].value), args = words.slice(1).map(word => word.value);
  // 参数引用不会改变选项含义，只有 -- 才能结束选项解析。
  const separator = args.indexOf("--"), options = separator < 0 ? args : args.slice(0, separator);
  if (WRITE.has(name)) return "write";
  if (name === "file" && options.some(arg => arg === "--compile" || /^-[^-]*C/.test(arg))) return "write";
  if (["codex", "codex-cli", "codex.cmd"].includes(name)) {
    let index = 0;
    while (["-c", "--config", "-p", "--profile"].includes(args[index] ?? "")) index += 2;
    return args[index] === "plugin" || args[index] === "--version" ? "management" : "unknown";
  }
  if (["node", "npm", "pnpm", "yarn", "git"].includes(name) && ["--version", "-v"].includes(args[0] ?? "")) return "read_only";
  if (name === "git") return gitCommand(args, dialect, localInventory && ["git", "git.exe"].includes(words[0].value));
  if (dialect === "posix" && words[0].value === name && localProbe(name, args)) return "read_only";
  // 目录用量统计与把归档成员打印到 stdout 均无须写入任务；其他解压模式仍交给写入检查。
  if (dialect === "posix" && name === "du")
    return options.every(arg => !arg.startsWith("-") || /^-[ashkmx]+$/.test(arg)) ? "read_only" : "unknown";
  if (dialect === "posix" && name === "unzip") {
    const operands = words.slice(2);
    return args[0] === "-p" && operands.length > 0 && operands.every(word =>
      word.value.length > 0 && !word.value.startsWith("-") && !word.unquotedGlob)
      ? "read_only" : "unknown";
  }
  if (name === "rg" && options.some(arg => /^(?:--pre|--pre-glob|--hostname-bin)(?:=|$)/.test(arg))) return "unknown";
  if (READ.has(name)) return "read_only";
  if (dialect === "powershell" && POWERSHELL_READ.has(name)) return "read_only";
  if (dialect === "cmd" && ["type", "dir", "cd", "chdir"].includes(name)) return "read_only";
  if (name === "sed") {
    if (options.some(arg => /^-.*i|^--in-place(?:=|$)/.test(arg))) return "write";
    const rest = args[0] === "-n" ? args.slice(1) : args;
    // 数字范围的 p 只输出文本；无文件参数时读取 stdin，覆盖 nl | sed 的常见阅读方式。
    // 不放开其他脚本、执行/写文件指令或后续选项。
    return /^\d+(?:,\d+)?p(?:;[ \t]*\d+(?:,\d+)?p)*$/.test(rest[0] ?? "") && rest.slice(1).every(arg => !arg.startsWith("-")) ? "read_only" : "unknown";
  }
  return "unknown";
}
