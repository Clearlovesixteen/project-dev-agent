import { z } from "zod";
import { IdSchema } from "../domain/common.js";
import { RequirementGroup, Scope, type ScopeEntry } from "../domain/requirement-group.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";

const limit = 1_000_000;
const archivedTask = z.object({ group: IdSchema, task: Scope }).strict();
const archive = (base: string, group: string) => base + "/history/groups/" + IdSchema.parse(group) + ".json";
const member = (base: string, task: string) => base + "/history/tasks/" + IdSchema.parse(task) + ".json";

/** 调用方持有兼容版 registry.lock；先写历史，再替换活跃登记。中断可重复执行。 */
async function persist(files: ProjectFiles, path: string, value: string) {
  let prior: string;
  try {
    prior = await files.read(path, limit);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    await files.create(path, value, limit);
    return;
  }
  if (prior !== value) await files.replace(path, value, prior, limit);
}
export async function archiveMembers(files: ProjectFiles, base: string, group: string, tasks: ScopeEntry[]) {
  for (const task of tasks) await persist(files, member(base, task.task_id), JSON.stringify({ group, task }));
}
export async function archiveGroup(files: ProjectFiles, base: string, group: RequirementGroup) {
  await archiveMembers(files, base, group.id, group.tasks);
  await persist(files, archive(base, group.id), JSON.stringify(group));
}
export async function historicalMember(
  files: ProjectFiles,
  base: string,
  id: string,
): Promise<{ group: string; task: ScopeEntry } | undefined> {
  try {
    const value = archivedTask.parse(JSON.parse(await files.read(member(base, id), limit)));
    if (value.task.task_id !== id) throw new Error("归档任务身份不匹配");
    return value;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
export async function historicalGroup(files: ProjectFiles, base: string, id: string, repositoryKey: string) {
  try {
    const group = RequirementGroup.parse(JSON.parse(await files.read(archive(base, id), limit)));
    if (group.id !== id || group.repository_key !== repositoryKey) throw new Error("归档需求身份与仓库不匹配");
    return group;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
