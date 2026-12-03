import type { NativeHookInput } from "./contracts.js";
import { singleCommand, shellDialect } from "./shell-policy.js";
import { programName } from "./shell-commands.js";
import { toolArguments } from "./tool-policy.js";
import type { WorktreeBinding } from "../git/baseline.js";
import { TaskStore } from "../storage/task-store.js";
import { readGit } from "../git/command.js";
import { RelativePathSchema } from "../domain/common.js";

/** 仅识别单条普通初始暂存/提交命令，拒绝改仓库参数、脚本串联和修改既有历史的选项。 */
export function isBootstrapCommand(input: NativeHookInput): boolean {
  if (!["Bash", "exec_command", "shell_command", "shell"].includes(input.tool_name ?? "")) return false;
  const inputArgs = toolArguments(input);
  const args = singleCommand(inputArgs?.cmd ?? inputArgs?.command, shellDialect(input.cwd, inputArgs?.shell));
  if (!args || programName(args[0] ?? "") !== "git") return false;
  const options = args.slice(2);
  if (args[1] === "add") {
    return options.length > 0 && options.every(arg => ["--", "-A", "--all", "-u", "--update", "."].includes(arg)
      || !arg.startsWith("-") && RelativePathSchema.safeParse(arg).success
      && !/^\.(?:git(?:\/|$)|project-dev(?:\/|$))/.test(arg));
  }
  if (args[1] !== "commit") return false;
  let message = false;
  for (let index = 0; index < options.length; index++) {
    const arg = options[index]!;
    if (["--allow-empty", "--no-gpg-sign"].includes(arg)) continue;
    if (["-m", "--message"].includes(arg) && options[index + 1]?.trim()) { message = true; index++; continue; }
    return false;
  }
  return message;
}

/** 仓库边界先由调用方核对；存在任务或冲突时继续原有检查，不借首次提交接管它们。 */
export async function canBootstrap(binding: WorktreeBinding): Promise<boolean> {
  if (binding.head !== null || await new TaskStore(binding.root).active(binding.branch)) return false;
  return (await readGit(binding.root, ["ls-files", "--unmerged", "-z"])).stdout.length === 0;
}
