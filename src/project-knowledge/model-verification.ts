import { opendir, unlink, lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError } from "../domain/error.js";
import { models } from "../understanding/store.js";
import type { Task } from "../domain/task.js";
import { recoveredDeltaRules } from "../quality/business-recovery-contracts.js";
import { bindWorktree, type WorktreeBinding } from "../git/baseline.js";
import { digest } from "../knowledge/document.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { acquireFileLock } from "../storage/file-lock.js";
import { TaskStore } from "../storage/task-store.js";
import { PROJECT_KNOWLEDGE_DIR, ObjectEnvelopeSchema, type ObjectEnvelope } from "./contracts.js";
import { ModuleSnapshotSchema } from "./view-resolver.js";
import { ProjectKnowledgeRepository } from "./repository.js";
import { readProjectKnowledge, publishModelVerification } from "./service.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const intentSchema = z
  .object({
    id: hash,
    task: z.string(),
    revision: z.number().int().positive(),
    model: z.string(),
    review: hash,
    target: hash.nullable(),
    target_body: hash.optional(),
    base: hash.optional(),
    root: z.string(),
    repository: z.string(),
    created: z.string().datetime(),
  })
  .strict();
type Intent = z.infer<typeof intentSchema>;
type Journal = { files: ProjectFiles; base: string };
type Entry = { intent: Intent; journal: Journal; local: boolean };
type Diagnostic = { code: string; message: string };
const shared = (b: WorktreeBinding): Journal => ({
  files: new ProjectFiles(b.repo_identity),
  base: PROJECT_KNOWLEDGE_DIR + "/model-writeback",
});
const local = (b: WorktreeBinding): Journal => ({
  files: new ProjectFiles(b.root),
  base: ".project-dev/local/model-writeback",
});
const file = (j: Journal, kind: string, id: string) => j.base + "/" + kind + "/" + hash.parse(id) + ".json";
const keyOf = (i: Pick<Intent, "repository" | "task" | "revision" | "model" | "review">) =>
  digest(JSON.stringify([i.repository, i.task, i.revision, i.model, i.review]));
const operation = (i: Intent) => "model-verify:" + i.id;
const pending = (i: Intent, message: string): Diagnostic => ({
  code: "PROJECT_MODEL_VERIFICATION_PENDING",
  message: i.model + "：" + message,
});
const maxBytes = 1_048_576;
// 循环保留上次检索位置。单个等待关闭或暂时不可写的项目操作不会饿死后续待办。
const recoveryCursor = new Map<string, string>();

async function optional(j: Journal, path: string) {
  try {
    return await j.files.read(path, maxBytes);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
/** 先写后读，重复执行采用首次保存的操作时间与内容。旧版任务文件不增加字段。 */
async function immutable(j: Journal, path: string, value: unknown) {
  try {
    await j.files.create(path, JSON.stringify(value), maxBytes);
  } catch (error) {
    if (!hasCode(error, "FILE_EXISTS")) throw error;
  }
  return JSON.parse(await j.files.read(path, maxBytes));
}
async function remove(j: Journal, path: string) {
  try {
    await unlink(await j.files.path(path));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
async function saveIntent(j: Journal, value: Intent) {
  const intent = intentSchema.parse(await immutable(j, file(j, "pending", value.id), value));
  if (intent.id !== value.id || keyOf(intent) !== intent.id || intent.root !== value.root)
    throw new Error("回写操作身份不匹配");
  await immutable(j, j.base + "/tasks/" + digest(intent.task) + "/" + intent.id + ".json", { id: intent.id });
  return intent;
}
export async function stageModelVerification(
  binding: WorktreeBinding,
  task: Task,
  revision: number,
  review: string,
) {
  const plan = task.business_plans?.at(-1);
  const recovered = recoveredDeltaRules(task, review);
  const ids = new Set([
    ...(plan?.input.rules.map((rule) => rule.model_id) ?? []),
    ...recovered.map(delta => delta.input.model_id),
    ...task.acceptance_criteria.flatMap((item) => (item.business_check ? [item.business_check.model_id] : [])),
  ]);
  const entries: Entry[] = [];
  for (const model of ids) {
    const view = await readProjectKnowledge(binding, { modelId: model });
    // 项目库短时不可读时保住本地已验收的精确模型正文摘要，恢复后只能对同一正文重新固定目标。
    let targetBody: string | undefined;
    if (view.state === "unavailable") {
      const saved = (await models(new ProjectFiles(binding.root), model).catch(() => []))[0];
      if (saved) {
        const { project: _project, ...body } = saved;
        targetBody = digest(JSON.stringify(body));
      }
    }
    const fields = { task: task.id, repository: binding.repo_identity, model, revision, review };
    const value = intentSchema.parse({
      ...fields,
      id: keyOf(fields),
      root: binding.root,
      created: new Date().toISOString(),
      target_body: targetBody,
      target: view.selected_models?.find((item) => item.model_id === model)?.snapshot_id ?? null,
      base: plan?.base_snapshot_ids?.find((item) => item.model_id === model)?.snapshot_id
        ?? recovered.find(delta => delta.input.model_id === model)?.base_snapshot_id,
    });
    try {
      const journal = shared(binding);
      entries.push({ journal, local: false, intent: await saveIntent(journal, value) });
    } catch {
      const journal = local(binding);
      entries.push({ journal, local: true, intent: await saveIntent(journal, value) });
    }
  }
  return entries;
}
const confirmation = z.object({ id: hash, task_hash: hash, review: hash }).strict();
function confirms(task: Task, i: Intent) {
  return (
    task.phase === "closed" &&
    task.revision === i.revision &&
    task.id === i.task &&
    task.repo_identity === i.repository &&
    task.worktree_path === i.root &&
    task.acceptance_criteria.every((c) => c.status === "checked") &&
    [...task.acceptance_criteria, ...task.validations, ...task.change_items].some(
      (c) => c.review_snapshot === i.review,
    )
  );
}
async function confirm(j: Journal, task: Task, i: Intent) {
  if (!confirms(task, i))
    throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "关闭修订或验收快照不匹配");
  const expected = { id: i.id, task_hash: digest(JSON.stringify(task)), review: i.review };
  const saved = confirmation.parse(await immutable(j, file(j, "confirmed", i.id), expected));
  if (saved.task_hash !== expected.task_hash || saved.review !== i.review || saved.id !== i.id)
    throw new Error("已保存的关闭凭据不一致");
}
/** 只有关闭、验收和来源均核实过的发布对象才能进入此处；删树后也可以校验相同对象的幂等回执。 */
function validateProof(raw: unknown, i: Intent): ObjectEnvelope {
  const proof = ObjectEnvelopeSchema.parse(raw),
    model = ModuleSnapshotSchema.parse(proof.content);
  if (
    proof.object_type !== "module_snapshot" ||
    proof.object_id !== digest(JSON.stringify(proof.content)) ||
    model.model_id !== i.model ||
    model.parent_snapshot_ids.length !== 1 ||
    model.parent_snapshot_ids[0] !== i.target ||
    model.trust?.state !== "verified" ||
    model.trust.review_snapshot !== i.review ||
    model.trust.verified_at !== i.created ||
    model.trust.verified_by !== "task:" + i.task
  )
    throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "持久验证凭据与登记不匹配");
  return proof;
}
async function applyIntent(binding: WorktreeBinding, j: Journal, i: Intent, saved?: Task) {
  const receiptPath = file(j, "confirmed", i.id),
    proofPath = file(j, "proof", i.id);
  const repo = await ProjectKnowledgeRepository.openExisting(binding.repo_identity);
  if (!repo) throw new Error("项目库暂不可用");
  if (i.repository !== binding.repo_identity || i.id !== keyOf(i)) throw new Error("回写归属不一致");
  const resolved = !i.target ? await optional(j, file(j, "resolved", i.id)) : undefined;
  if (resolved) i = { ...i, target: hash.parse(JSON.parse(resolved)) };
  const receipt = await optional(j, receiptPath),
    rawProof = await optional(j, proofPath);
  const proof = rawProof ? validateProof(JSON.parse(rawProof), i) : undefined;
  if (receipt) {
    const checked = confirmation.parse(JSON.parse(receipt));
    if (checked.id !== i.id || checked.review !== i.review) throw new Error("项目关闭凭据不一致");
    if (
      proof &&
      (await repo.readOperation(operation(i)))?.object_ids.includes(proof.object_id) &&
      (await repo.currentObjectIds()).includes(proof.object_id)
    )
      return;
  }
  let exists = true;
  try {
    await lstat(i.root);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    exists = false;
  }
  if (!exists) {
    if (!receipt || !proof)
      throw new AppError(
        "PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED",
        "原工作树已回收，缺少可独立核对的关闭或完整验收凭据",
      );
    const view = await readProjectKnowledge(binding, { modelId: i.model });
    if (view.state === "unavailable") throw new Error("当前工作树的项目知识暂不可用");
    if (view.selected_models?.find((x) => x.model_id === i.model)?.snapshot_id !== i.target)
      throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "当前工作树证据与原验收目标不一致");
    await repo.publish({
      operation_id: operation(i),
      objects: [proof],
      expected_transaction_id: view.transaction_id ?? null,
    });
    return;
  }
  const origin = i.root === binding.root ? binding : await bindWorktree(i.root);
  if (origin.repo_identity !== binding.repo_identity || origin.root !== i.root)
    throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "原工作树身份发生变化");
  const task = saved ?? (await new TaskStore(i.root).load(i.task));
  if (task.revision < i.revision) throw new Error("等待工作树确认关闭");
  await confirm(j, task, i);
  const view = await readProjectKnowledge(origin, { modelId: i.model });
  if (view.state === "unavailable") throw new Error("项目模型暂时不可读");
  if (!i.target) {
    const current = view.selected_models?.find((model) => model.model_id === i.model);
    if (!current || !i.target_body || digest(JSON.stringify(current.content)) !== i.target_body)
      throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "关闭时的模型正文无法与当前唯一快照核对");
    i = { ...i, target: hash.parse(await immutable(j, file(j, "resolved", i.id), current.snapshot_id)) };
  }
  await publishModelVerification(
    origin,
    {
      operation_id: operation(i),
      task_id: i.task,
      model_id: i.model,
      snapshot_id: i.target!,
      review_snapshot: i.review,
      ...(i.base ? { base_snapshot_id: i.base } : {}),
      expected_transaction_id: view.transaction_id ?? null,
    },
    {
      verifiedAt: i.created,
      saveProof: async (object) => {
        const previous = validateProof(await immutable(j, proofPath, object), i);
        if (previous.object_id !== object.object_id)
          throw new AppError("PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED", "复核生成的对象已与初次验收不同");
      },
    },
  );
}
async function processEntry(binding: WorktreeBinding, entry: Entry, task?: Task): Promise<Diagnostic[]> {
  let { journal: j, intent: i } = entry;
  try {
    if (entry.local) {
      const original = j;
      if (task) await confirm(original, task, i);
      j = shared(binding);
      try {
        await saveIntent(j, i);
        for (const kind of ["confirmed", "proof"]) {
          const contents = await optional(original, file(original, kind, i.id));
          if (contents) await immutable(j, file(j, kind, i.id), JSON.parse(contents));
        }
        await remove(original, file(original, "pending", i.id));
        await remove(original, original.base + "/tasks/" + digest(i.task) + "/" + i.id + ".json");
      } catch {
        return [
          {
            code: "PROJECT_MODEL_VERIFICATION_LOCAL_ONLY",
            message: i.model + "：本地已登记，项目回写暂未登记。原工作树需保留至同步成功。",
          },
        ];
      }
    }
    if (task) await confirm(j, task, i);
    await j.files.directory(j.base + "/locks");
    const unlock = await acquireFileLock(j.files, j.base + "/locks/" + i.id + ".lock", "MODEL_WRITEBACK_BUSY");
    try {
      let outcome = await optional(j, file(j, "result", i.id));
      if (!outcome) {
        let status = "verified",
          diagnostics: Diagnostic[] = [];
        try {
          await applyIntent(binding, j, i, task);
        } catch (error) {
          if (
            !(error instanceof AppError) ||
            ![
              "PROJECT_MODEL_VERIFICATION_INTEGRATION_REQUIRED",
              "PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED",
            ].includes(error.code)
          )
            throw error;
          status = error.code.endsWith("INTEGRATION_REQUIRED") ? "awaiting_integration" : "needs_review";
          diagnostics = [{ code: error.code, message: i.model + "：" + error.message }];
        }
        const record = {
          operation_id: operation(i),
          task_id: i.task,
          model_id: i.model,
          target: i.target,
          review_snapshot: i.review,
          status,
          diagnostics,
        };
        outcome = JSON.stringify(await immutable(j, file(j, "result", i.id), record));
      }
      // 终态按任务留一个小索引；两个工作树的部分验收结果永远各自存储。
      const result = JSON.parse(outcome);
      await immutable(j, j.base + "/by-task/" + digest(i.task) + "/" + i.id + ".json", result);
      await remove(j, file(j, "pending", i.id));
      await remove(j, j.base + "/tasks/" + digest(i.task) + "/" + i.id + ".json");
      return result.diagnostics;
    } finally {
      await unlock();
    }
  } catch (error) {
    return [pending(i, error instanceof Error ? error.message : "项目回写待重试")];
  }
}
export async function finishModelVerification(binding: WorktreeBinding, entries: Entry[], task: Task) {
  const diagnostics: Diagnostic[] = [];
  for (const entry of entries) diagnostics.push(...(await processEntry(binding, entry, task)));
  return diagnostics;
}
/** 只在项目准备或查关闭任务时消费有界待办；不会把重试加入每次写前 Hook。 */
export async function recoverModelVerification(binding: WorktreeBinding, taskId?: string) {
  const diagnostics: Diagnostic[] = [];
  try {
    for (const journal of [local(binding), shared(binding)]) {
      const path = journal.base + (taskId ? "/tasks/" + digest(taskId) : "/pending");
      const directory = await journal.files.path(path).catch((error) => {
        if (!hasCode(error, "ENOENT")) throw error;
      });
      if (!directory) continue;
      const names: string[] = [];
      for await (const entry of await opendir(directory))
        if (entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name)) names.push(entry.name);
      names.sort();
      const after = !taskId ? recoveryCursor.get(directory) : undefined;
      const start = after
        ? Math.max(
            0,
            names.findIndex((name) => name > after),
          )
        : 0;
      for (const name of [...names.slice(start), ...names.slice(0, start)].slice(0, taskId ? names.length : 8)) {
        try {
          const raw = await optional(journal, journal.base + "/pending/" + name);
          if (!raw) continue;
          const i = intentSchema.parse(JSON.parse(raw));
          if (name !== i.id + ".json" || (taskId && taskId !== i.task)) throw new Error("项目回写文件身份不符");
          diagnostics.push(
            ...(await processEntry(binding, { journal, intent: i, local: journal.files.root === binding.root })),
          );
        } catch {
          diagnostics.push({
            code: "PROJECT_MODEL_VERIFICATION_PENDING",
            message: "一项回写凭据无法核实，已保留并继续处理其他待办。",
          });
        } finally {
          if (!taskId) {
            recoveryCursor.set(directory, name);
            if (recoveryCursor.size > 32) recoveryCursor.delete(recoveryCursor.keys().next().value!);
          }
        }
      }
    }
    if (taskId) {
      const j = shared(binding),
        path = j.base + "/by-task/" + digest(taskId);
      const directory = await j.files.path(path).catch((error) => {
        if (!hasCode(error, "ENOENT")) throw error;
      });
      if (directory)
        for await (const entry of await opendir(directory)) {
          if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
          const result = JSON.parse(await j.files.read(path + "/" + entry.name));
          if (Array.isArray(result.diagnostics)) diagnostics.push(...result.diagnostics);
        }
    }
  } catch {
    diagnostics.push({
      code: "PROJECT_MODEL_VERIFICATION_PENDING",
      message: "项目回写记录暂不可读，保留待办供下次核验。",
    });
  }
  return [...new Map(diagnostics.map((item) => [item.code + item.message, item])).values()];
}
