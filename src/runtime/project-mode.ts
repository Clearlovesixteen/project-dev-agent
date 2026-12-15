import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { AppError } from "../domain/error.js";
import { inspectEnrolledProject } from "../project-enrollment.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";

const path = "project-dev-agent/project-modes.json";
export const RunMode = z.enum(["auto", "observe", "manual"]);
const Modes = z.object({ revision: z.uuid(), overrides: z.record(z.string().regex(/^[a-f0-9]{64}$/), RunMode) }).strict();

/** 同仓库的工作树共用设置。克隆或原路径重建仓库后不沿用旧的免检查选项。 */
function directoryKey(directory: string, stat: { dev: number; ino: number; birthtimeMs: number }) {
  return createHash("sha256").update(JSON.stringify([directory, stat.dev, stat.ino, stat.birthtimeMs])).digest("hex");
}

async function projectKey(project: string) {
  const { binding } = await inspectEnrolledProject(project);
  const stat = await lstat(binding.repo_identity);
  if (!stat.isDirectory()) throw new AppError("PROJECT_PATH_UNSAFE", "无法核验 Git 公共目录");
  return directoryKey(binding.repo_identity, stat);
}

/** 独立于全局 runtime.json，旧客户端仍能识别原配置，设置项目模式不修改诊断或接入范围。 */
export async function readProjectModes(files: ProjectFiles) {
  try {
    const raw = await files.read(path);
    return { ...Modes.parse(JSON.parse(raw)), raw };
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new AppError("RUNTIME_CONFIG_INVALID", "项目模式配置无法读取，保留原文件，请核对设置");
  }
}

export async function projectMode(project: string, saved: Awaited<ReturnType<typeof readProjectModes>>) {
  if (!saved || !Object.keys(saved.overrides).length) return undefined;
  // 普通工作树已由调用方定位到 Git 根目录，直接按实际目录身份命中，避免每个 Hook 重跑多条 Git 命令。
  // 关联工作树的 .git 是文件，必须沿用双向登记验证，不能只相信其中的路径。
  if (!isAbsolute(project)) throw new AppError("PROJECT_PATH_INVALID", "请提供 Git 工作树的绝对路径");
  const directory = join(project, ".git");
  const stat = await lstat(directory);
  if (stat.isDirectory()) return saved.overrides[directoryKey(await realpath(directory), stat)];
  return saved.overrides[await projectKey(project)];
}

/** 单独使用项目模式修订号做并发保护，预览不登记仓库，也不写设置。 */
export async function configureProjectMode(files: ProjectFiles, project: string, mode: z.infer<typeof RunMode> | "inherit",
  apply: boolean, expected: string | null | undefined, globalMode: z.infer<typeof RunMode>) {
  const key = await projectKey(project);
  if (!apply) {
    const saved = await readProjectModes(files);
    return { preview: true, expected_revision: saved?.revision ?? null, mode: mode === "inherit" ? globalMode : mode,
      global_mode: globalMode, mode_scope: mode === "inherit" ? "global" : "project" };
  }
  if (expected === undefined) throw new AppError("RUNTIME_REVISION_REQUIRED", "请先预览项目模式并使用返回的 expected_revision");
  await files.directory("project-dev-agent");
  const release = await acquireFileLock(files, path + ".lock", "RUNTIME_BUSY");
  try {
    const saved = await readProjectModes(files);
    if ((saved?.revision ?? null) !== expected) throw new AppError("RUNTIME_CHANGED", "项目模式已变化，请重新预览");
    const overrides = { ...saved?.overrides };
    if (mode === "inherit") delete overrides[key];
    else overrides[key] = mode;
    const raw = JSON.stringify({ revision: randomUUID(), overrides }) + "\n";
    if (saved) await files.replace(path, raw, saved.raw, 32_768);
    else await files.create(path, raw, 32_768);
  } finally { await release(); }
}
