import { unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { loadConfig } from "../knowledge/config.js";
import { safeSource } from "../understanding/scan.js";
import { IdSchema } from "../domain/common.js";

/** 仅识别引用原文里明示且唯一的编号；正文相似、角色和同名文件都不能证明同一需求。 */
export async function documentedIdentity(
  files: ProjectFiles,
  sources: {
    input: { kind: string; quote?: string | undefined; path?: string | undefined; sha256?: string | undefined };
  }[],
): Promise<string | undefined> {
  const found = new Set<string>();
  const identifiers = (text: string) =>
    [
      ...text.matchAll(
        /^\s*(?:[-#*]\s*)*(?:需求编号|需求ID|requirement\s+id)\s*[:：]\s*([A-Za-z0-9][\w.-]{1,99})\s*$/gim,
      ),
    ].map((match) => match[1]!);
  for (const { input } of sources) {
    if (input.kind !== "document" || !input.path || !input.quote || !input.sha256) continue;
    const quoted = identifiers(input.quote);
    if (!quoted.length) continue;
    const content = input.path.startsWith(".project-dev/local/requirements/")
      ? await files.read(input.path, 65536)
      : await safeSource(files, input.path, (await loadConfig(files)).config);
    if (createHash("sha256").update(content).digest("hex") !== input.sha256) return undefined;
    const ids = new Set(identifiers(content));
    const releases = new Set(
      [...content.matchAll(/^\s*(?:[-#*]\s*)*(?:交付版本|发布版本|release)\s*[:：]\s*([^\r\n]{1,80})\s*$/gim)].map(
        (match) => match[1]!.trim(),
      ),
    );
    if (ids.size !== 1 || releases.size > 1 || quoted.some((id) => !ids.has(id))) return undefined;
    found.add(JSON.stringify([input.path, quoted[0], [...releases][0] ?? null]));
  }
  if (found.size !== 1) return undefined;
  return createHash("sha256")
    .update("documented-requirement-v1:" + [...found][0])
    .digest("hex");
}
const pathFor = (base: string, task: string) => base + "/opening/" + IdSchema.parse(task) + ".json";

/** 预留使用最终任务 UUID；旧进程醒来不能确认或删除另一笔登记。 */
export async function reserveTask(files: ProjectFiles, base: string, task: string, group: string) {
  await files.create(pathFor(base, task), JSON.stringify({ pid: process.pid, group, at: Date.now() }));
}
export async function reservationLive(files: ProjectFiles, base: string, task: string) {
  try {
    const owner = JSON.parse(await files.read(pathFor(base, task), 1024));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return !hasCode(error, "ESRCH");
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}
export async function releaseReservation(files: ProjectFiles, base: string, task: string, group: string) {
  const path = pathFor(base, task);
  try {
    const claim = JSON.parse(await files.read(path, 1024));
    if (claim.group !== group) return false;
    await unlink(await files.path(path));
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}
