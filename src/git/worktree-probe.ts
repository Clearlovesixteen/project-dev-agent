import { dirname, isAbsolute, join } from "node:path";
import { ProjectFiles } from "../storage/project-files.js";
import { AppError } from "../domain/error.js";
import { gitLine, readGit } from "./command.js";

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const branchPrefix = "refs/heads/";

/** 只向 Git 传明确的本地分支，禁止把旧任务中的异常分支当作修订表达式或选项解析。
 * 少见的合法名称仍走原核验流程，不把快速路径的格式限制用于判定用户权限。
 */
function simpleBranch(value: string) {
  return /^[\p{L}\p{N}_.+\/-]+$/u.test(value) && !value.includes("..") && !value.includes("//")
    && !value.startsWith("/") && !value.endsWith("/") && !value.endsWith(".");
}

/** 缺行和歧义退回分步读取。只有真正观察到互相矛盾的提交时才需要重新取样。 */
export function parseWorktreeProbe(output: Buffer, expected?: string | null) {
  const rows = gitLine(output).split("\n");
  if (rows.length !== 7 || rows[6] !== "--") return;
  const [top, common, gitDir, check, head, ref] = rows;
  if (!top || !common || !gitDir || !isAbsolute(top) || !isAbsolute(common) || !isAbsolute(gitDir)) return;
  if (!check || !head || !objectId.test(head) || !objectId.test(check)) return;
  if (!ref || (ref !== "HEAD" && (!ref.startsWith(branchPrefix) || !simpleBranch(ref.slice(branchPrefix.length))))) return;
  const branch = ref === "HEAD" ? null : ref.slice(branchPrefix.length);
  // 已切换到别的分支时交给原基线逻辑报告分支变化，不能因两个分支提交不同就误报仓库损坏。
  if ((!expected || expected === branch) && check !== head) return "changed";
  return { top, common, gitDir, head, branch };
}

/** Git 的修订解析会搜索同名引用。只有工作树自己的 HEAD 与输出精确一致，才能省去 symbolic-ref。
 * 此处只做交叉核对，不能用原始文件代替 Git 的提交校验。链接、其他存储格式和非标准布局均走兼容流程。
 */
async function headMatches(root: string, snapshot: Exclude<ReturnType<typeof parseWorktreeProbe>, undefined | "changed">) {
  const { top, common, gitDir, branch, head } = snapshot;
  if (top !== root || (gitDir !== join(root, ".git") && dirname(gitDir) !== join(common, "worktrees"))) return false;
  const actual = await new ProjectFiles(gitDir).read("HEAD", 8192);
  const expected = branch === null ? head : "ref: " + branchPrefix + branch;
  return actual === expected || actual === expected + "\n";
}

/** 每次绑定都重新启动 Git。同一时点合并目录和提交查询，不在请求间复用身份。 */
export async function probeWorktree(root: string, expected?: string | null) {
  if (root.includes("\n") || (expected != null && !simpleBranch(expected))) return;
  // 已知任务分支时用完整引用交叉核对 HEAD。未知分支或分离头则在同一进程内复读提交。
  const reference = expected ? branchPrefix + expected : "HEAD";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await readGit(root, [
        "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir",
        // 先解析提交，再取分支全名。末尾的 -- 用于区分 HEAD 与同名工作文件。
        reference + "^{commit}", "HEAD^{commit}", "--symbolic-full-name", "HEAD", "--",
      ]);
      const snapshot = parseWorktreeProbe(result.stdout, expected);
      if (!snapshot) return;
      if (snapshot !== "changed") return await headMatches(root, snapshot) ? snapshot : undefined;
    } catch {
      // 未提交分支、不可读引用、非仓库等由原流程逐一判定，不能直接跳过写前保护。
      return;
    }
  }
  throw new AppError("GIT_HEAD_INVALID", "读取期间分支或提交持续变化，请等待 Git 操作结束后重试");
}
