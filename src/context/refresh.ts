import { z } from "zod";
import type { WorktreeBinding } from "../git/baseline.js";
import type { Task } from "../domain/task.js";
import { loadConfig } from "../knowledge/config.js";
import { digest } from "../knowledge/document.js";
import { readProjectKnowledgeLight } from "../project-knowledge/service.js";
import { ProjectFiles } from "../storage/project-files.js";
import { FileSchema, MAP_DIR } from "../understanding/contracts.js";
import { mapConfigHash, safeSource } from "../understanding/scan.js";
import { optional, readMap } from "../understanding/store.js";
import type { InteractionContext } from "../workflow/interaction.js";
import type { ParticipationStore } from "../workflow/participation.js";
import { ContextReceipts } from "./receipts.js";
import { sharedVersion } from "./refresh-input.js";

type Prior = NonNullable<Awaited<ReturnType<ParticipationStore["read"]>>>;
type Result = "reused" | "invalidated" | "unavailable";

/**
 * 过期时只核验本次写入，绝不延长原回执，也不写入可被修复流程/下个请求复用的权限。
 * 缺少交付证据、压缩过的会话、另一执行者或合并恢复任务仍走原本的精确查询。
 */
export async function refreshForWrite(binding: WorktreeBinding, task: Task, state: Prior, actor: InteractionContext,
  home: string, targets: readonly string[]): Promise<Result> {
  const proof = state.context_proof;
  if (!proof?.delivered?.length || !state.context_ready || !state.context_id || !state.context_at || !state.context_turn ||
      state.branch !== binding.branch || state.task_id !== task.id || state.context_task !== task.id ||
      state.phase !== "active" || task.phase !== "active" || !actor.turn_id || state.last_turn !== actor.turn_id ||
      task.owner?.session_id !== actor.session_id || task.owner.actor_id !== (actor.actor_id ?? "main") ||
      task.workspace_baseline?.merge_recovery || state.repair_intent || state.repair_pending || state.repair_probe ||
      !targets.length || targets.length > proof.delivered.length || Date.now() - state.context_at > 86_400_000)
    return "unavailable";

  const files = new ProjectFiles(binding.root);
  try {
    const [issued, map, { config }, shared, local] = await Promise.all([
      new ContextReceipts(home).matchesDelivery(binding.root, actor, state.context_id, state.context_turn),
      readMap(files), loadConfig(files), readProjectKnowledgeLight(binding), optional(files, MAP_DIR + "/models.json"),
    ]);
    if (!issued || !map || shared.state === "unavailable") return "unavailable";
    if (!map.coverage.complete || map.scan_id !== proof.scan || map.repo_identity !== binding.repo_identity || map.head !== binding.head ||
      map.scan_id !== digest(JSON.stringify([1, binding.root, binding.head, map.config_hash, map.chunks])) ||
      map.config_hash !== await mapConfigHash(files, config) || digest(local ?? "[]") !== proof.local ||
      sharedVersion(shared) !== proof.shared) return "invalidated";

    // 分块是不可变对象，复核其摘要以及当时命中的真实源码，限定读取量，避免过期触发全仓重扫。
    const chunks = new Map<string, Promise<unknown[]>>();
    // 全部依赖照常核验。只有最终响应确实展示的、状态明确的文件可作为本次写入目标。
    const delivered = new Set(proof.delivered), checked = new Set<string>();
    for (let offset = 0; offset < proof.sources.length; offset += 4) {
      const current = await Promise.all(proof.sources.slice(offset, offset + 4).map(async ([id, index], position) => {
        if (!map.chunks.includes(id)) return false;
        if (!chunks.has(id)) chunks.set(id, files.read(MAP_DIR + "/chunks/" + id + ".json", 65_536)
          .then(raw => digest(raw) === id ? z.array(z.unknown()).parse(JSON.parse(raw)) : []));
        const entry = FileSchema.safeParse((await chunks.get(id)!)[index]);
        if (!entry.success || digest(await safeSource(files, entry.data.path, config)) !== entry.data.sha256) return false;
        if (delivered.has(offset + position)) checked.add(entry.data.path);
        return true;
      }));
      if (current.includes(false)) return "invalidated";
    }
    // 未出现在真实查询内的新增文件仍需要重新取得上下文。所有基线、引用、计划和路径授权随后照常执行。
    return targets.every(path => checked.has(path)) ? "reused" : "unavailable";
  } catch { return "unavailable"; }
}
