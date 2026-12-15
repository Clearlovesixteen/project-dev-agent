import { relative, resolve, sep, posix } from "node:path";
import { AppError } from "../domain/error.js";
import { readGit } from "../git/command.js";
import { digest } from "../knowledge/document.js";
import { loadConfig } from "../knowledge/config.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { safeSource } from "../understanding/scan.js";
import { behaviorFiles } from "./behavior-execution.js";
import type { ValidationPlanInput, ValidationPlanRecord } from "./validation-contracts.js";

type Check = ValidationPlanInput["checks"][number];
export type Criterion =
  | string
  | { id: string; description: string; business_check?: unknown; requirement_check?: unknown };
type Source = ValidationPlanRecord["source_versions"][number];
export type CheckProofs = Record<string, string>;
export const proofPath = (version: string) => ".project-dev/local/validation-plans/" + version + ".json";
export const legacyVersion = (plan: ValidationPlanRecord) =>
  digest(JSON.stringify(["validation-plan-v1", plan.plan, plan.source_versions]));

/** 哈希仅涵盖验收定义；签字、运行状态和时间戳不改变检查目标。 */
export const criterionDefinition = (item: Criterion) =>
  typeof item === "string"
    ? [item]
    : [item.id, item.description, item.business_check ?? null, item.requirement_check ?? null];

function packageDirectory(root: string, check: Check) {
  let directory = check.cwd;
  if (/^(npm|pnpm|yarn)(\.cmd)?$/.test(posix.basename(check.command))) {
    for (let i = 0; i < check.args.length; i++) {
      const arg = check.args[i]!;
      if (arg === "--") break;
      const match = /^(--prefix|--cwd|--dir|-C)(?:=(.+))?$/.exec(arg);
      if (!match) continue;
      const target = match[2] ?? check.args[++i];
      if (!target) throw new AppError("VALIDATION_SOURCE_MISSING", "包管理器需要明确的工作目录");
      directory =
        relative(root, resolve(root, check.cwd, target))
          .split(sep)
          .join("/") || ".";
      if (directory === ".." || directory.startsWith("../") || posix.isAbsolute(directory))
        throw new AppError("VALIDATION_SOURCE_MISSING", "包脚本工作目录不属于当前项目");
    }
  }
  return directory;
}

/** 每次检查都重新解析最近的包声明；新出现的更近声明即使内容相同也是另一个执行目标。 */
export async function resolveValidationTargets(
  files: ProjectFiles,
  checks: Check[],
  criteria: Criterion[],
  partial = false,
) {
  const { config } = await loadConfig(files);
  const cache = new Map<string, string | null>();
  async function hash(path: string) {
    if (!cache.has(path)) {
      try {
        cache.set(path, digest(await safeSource(files, path, config)));
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
        cache.set(path, null);
      }
    }
    return cache.get(path)!;
  }
  const proofs: CheckProofs = Object.create(null),
    sources = new Map<string, Source>();
  let workspaces: string[] | undefined;
  async function capture(check: Check) {
    if (check.cwd !== ".") await files.path(check.cwd);
    const paths = new Set([...behaviorFiles(check), ...check.source_paths]);
    let dir = packageDirectory(files.root, check);
    for (;;) {
      const path = posix.join(dir, "package.json");
      if (await hash(path)) {
        paths.add(path);
        break;
      }
      if (dir === ".") break;
      dir = posix.dirname(dir);
    }
    // 工作区选择器可能匹配多个包；把可见清单及工作区配置计入同一检查的来源。
    if (
      /^(npm|pnpm|yarn)(\.cmd)?$/.test(posix.basename(check.command)) &&
      check.args.some((arg) =>
        /^(--workspace(s)?|--filter|-w|-F|--recursive|-r|workspace|workspaces)(=|$)/.test(arg),
      )
    ) {
      workspaces ??= (
        await readGit(files.root, [
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          "package.json",
          "**/package.json",
          "pnpm-workspace.yaml",
          ".yarnrc.yml",
        ])
      ).stdout
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
      for (const path of workspaces) paths.add(path);
    }
    const selected: Source[] = [];
    for (const path of [...paths].sort()) {
      const sha256 = await hash(path);
      if (!sha256)
        throw new AppError(
          "VALIDATION_SOURCE_MISSING",
          "检查 " + check.id + " 的配置来源不存在：" + path + "；请读取项目实际脚本与配置后修订计划。",
        );
      const source = { path, sha256 };
      selected.push(source);
      sources.set(path, source);
    }
    const acceptance = check.acceptance_ids.map((id) => {
      const item = criteria.find((value) => (typeof value === "string" ? value === id : value.id === id));
      return criterionDefinition(item ?? id);
    });
    // 只有业务场景绑定交给独立复核，验收描述、需求映射、命令及其来源仍属于运行依据。
    const executable = acceptance.map(parts => parts.length === 4 ? [parts[0], parts[1], null, parts[3]] : parts);
    proofs["@execution/" + check.id] = digest(JSON.stringify([check, selected, executable]));
    proofs["@target/" + check.id] = digest(JSON.stringify([check, selected]));
    proofs[check.id] = digest(JSON.stringify([check, selected, acceptance]));
  }
  for (const check of checks) {
    try {
      await capture(check);
    } catch (error) {
      if (!partial) throw error;
    }
  }
  return {
    proofs,
    sources: [...sources.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
}

/** 将不可变的单项依据放在旁路文件中；旧版严格任务 schema 仍能读取任务。 */
export async function storedProofs(
  files: ProjectFiles,
  plan: ValidationPlanRecord,
): Promise<CheckProofs | undefined> {
  try {
    const value = JSON.parse(await files.read(proofPath(plan.version))) as CheckProofs;
    if (plan.version === digest(JSON.stringify(["validation-plan-v2", plan.plan, plan.source_versions, value])))
      return value;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  return undefined;
}
