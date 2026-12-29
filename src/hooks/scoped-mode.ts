import { projectMode, readProjectModes } from "../runtime/project-mode.js";
import { runtimeFiles, type RuntimeConfig } from "../runtime/config.js";
import type { NativeHookInput } from "./contracts.js";
import { hookProject } from "./project.js";
import { singleCommand, shellDialect } from "./shell-policy.js";
import { toolArguments, type ToolAnalysis, shellWritePaths } from "./tool-policy.js";
import { resolveWriteTargets } from "./write-targets.js";

/** 没有文件目标的命令需在当前项目内单独运行，防止目录切换或复合命令跨项目借用暂停模式。 */
function localCommand(input: NativeHookInput, workdir: string) {
  const args = toolArguments(input);
  if (args?.cmd != null && args.command != null && args.cmd !== args.command) return false;
  const words = singleCommand(args?.cmd ?? args?.command, shellDialect(workdir, args?.shell));
  return !!words?.length && !words.some(word =>
    /^(?:-C|--git-dir|--work-tree|--cwd|--prefix|--dir)(?:=|$)|(?:^|[\\/])\.\.(?:[\\/]|$)|^(?:[a-z]:)?[\\/]|=[\\/]/i.test(word));
}

/** 显式项目设置不能扩大工作范围。两种默认模式都按工具真实目录核对已知的修改目标。 */
export async function scopedHookMode(home: string, input: NativeHookInput, workdir: string,
  analysis: ToolAnalysis, fallback: RuntimeConfig["mode"]) {
  const write = analysis.kind;
  const modes = await readProjectModes(await runtimeFiles(home));
  if (!modes || !Object.keys(modes.overrides).length) return { mode: fallback };
  const project = await hookProject(workdir);
  const mode = await projectMode(project, modes) ?? fallback;
  if (!write || mode === "auto") return { mode, project };
  // 即使 A 继承全局 manual 而 B 显式 auto，也要拒绝从 A 直接写到 B 的补丁。
  const destination = await resolveWriteTargets(input, workdir, project, shellWritePaths(input, analysis) ?? []);
  const unresolved = !destination.paths.length && (write === "patch" || !localCommand(input, workdir));
  const guarded = fallback === "auto" || Object.values(modes.overrides).includes("auto");
  return { mode: unresolved && guarded ? "auto" as const : mode, project: destination.project };
}
