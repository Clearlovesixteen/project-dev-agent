import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AppError } from "../domain/error.js";
import { IdSchema, RelativePathSchema, ReviewSnapshotSchema } from "../domain/common.js";
import { TaskSchema } from "../domain/task.js";
import { RequirementSourceRecord } from "../quality/requirement-contracts.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { archiveGroup, archiveMembers, historicalGroup, historicalMember } from "./group-history.js";
import { documentedIdentity, reserveTask, reservationLive, releaseReservation } from "./group-reservations.js";
import { acquireFileLock } from "../storage/file-lock.js";

type RequirementSourceRecord = z.infer<typeof RequirementSourceRecord>;

import { RequirementGroup, RequirementTaskKind, type ScopeEntry } from "../domain/requirement-group.js";
export { RequirementGroup, RequirementTaskKind } from "../domain/requirement-group.js";
const TaskPhase = z.enum(["active", "suspended", "closed", "aborted"]);

const Registry = z.object({ schema_version: z.literal(1), repository_key: ReviewSnapshotSchema,
  groups: z.array(RequirementGroup).max(200) }).strict();
type Registry = z.infer<typeof Registry>;

export type RequirementGroupResolution = {
  group_id: string;
  requirement_fingerprint: string;
  relationship: "new_requirement" | "same_requirement_child" | "continuation";
  link: "explicit" | "auto_source_match" | "new";
  scope_state: "standalone" | "parallel_allowed" | "scope_overlap_review";
  related_task_ids: string[];
};

/**
 * 需求组登记后的实际并发状态；该结果只供任务服务内部使用，MCP 协议不暴露新字段。
 * 登记必须在同一把公共索引锁内重算，避免两个工作树同时解析到旧快照而漏掉范围冲突。
 */
export type RequirementGroupRegistration = {
  group: RequirementGroup;
  scope_state: RequirementGroupResolution["scope_state"];
  related_task_ids: string[];
};

export type RequirementGroupReconcileResult = {
  archived_task_ids: string[];
  synchronized_task_ids: string[];
  unreadable_task_ids: string[];
};

/**
 * 同一仓库的需求组保存到 Git 公共目录。任务记录由各自的工作树独立维护。
 */
export class RequirementGroupStore {
  private readonly commonDir: string;
  private readonly repositoryKey: string;
  private readonly base: string;

  constructor(repository: string) {
    this.commonDir = repository;
    this.repositoryKey = createHash("sha256").update(repository).digest("hex");
    this.base = `project-dev-agent/requirement-groups/${this.repositoryKey}`;
  }

  /** 使用 Git 已核验的公共目录，文件操作继续检查符号链接和实际路径。 */
  private async files() { return new ProjectFiles(await realpath(this.commonDir)); }
  private registryPath() { return `${this.base}/registry.json`; }

  /** 不同工作树同时建组或登记时短暂排队，读到最新索引再追加。 */
  private async lock(files: ProjectFiles) {
    await files.directory(this.base);
    for (let attempt = 0; ; attempt++) {
      try { return await acquireFileLock(files, `${this.base}/registry.lock`, "REQUIREMENT_GROUP_BUSY"); }
      catch (error) {
        if (!hasCode(error, "REQUIREMENT_GROUP_BUSY") || attempt === 40) throw error;
        await delay(20);
      }
    }
  }

  private async read(): Promise<{ files: ProjectFiles; raw?: string; registry: Registry }> {
    const files = await this.files();
    try {
      const raw = await files.read(this.registryPath(), 1_000_000);
      const registry = Registry.parse(JSON.parse(raw));
      if (registry.repository_key !== this.repositoryKey) throw new AppError("REQUIREMENT_GROUP_REPOSITORY_MISMATCH", "需求组登记不属于当前仓库");
      return { files, raw, registry };
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      return { files, registry: { schema_version: 1, repository_key: this.repositoryKey, groups: [] } };
    }
  }

  private async write(files: ProjectFiles, raw: string | undefined, registry: Registry) {
    // registry.json 始终是新旧进程共同的活跃写入口。历史先归档，绝不切走旧写端。
    if (registry.groups.length > 150 || Buffer.byteLength(JSON.stringify(registry)) > 48_000) {
      const hot: RequirementGroup[] = [];
      for (const group of registry.groups) {
        if (group.tasks.length && group.tasks.every(task => task.phase === "closed" || task.phase === "aborted")) await archiveGroup(files,this.base,group);
        else hot.push(group);
      }
      registry.groups = hot;
    }
    const text = JSON.stringify(Registry.parse(registry)) + "\n";
    if (raw === undefined) await files.create(this.registryPath(), text, 1_000_000);
    else await files.replace(this.registryPath(), text, raw, 1_000_000);
  }

  private normalize(value: string) { return value.trim().replace(/\s+/g, " "); }
  private fingerprint(requirement: string, sources: RequirementSourceRecord[], acceptance: { id: string; description: string }[]) {
    const sourceFingerprints = [...new Set(sources.filter(source => source.input.kind === "document")
      .map(source => source.fingerprint))].sort();
    return { requirement: createHash("sha256").update(this.normalize(requirement)).digest("hex"), sourceFingerprints,
      acceptance: createHash("sha256").update(JSON.stringify(acceptance.map(item => [item.id, this.normalize(item.description)]).sort(([left], [right]) => left!.localeCompare(right!)))).digest("hex") };
  }

  /** 判断目录是否同一范围；父路径覆盖子路径也算重叠，避免只比较字符串相等。 */
  private overlap(left: string[], right: string[]) {
    if (!left.length || !right.length) return true;
    return left.some(a => right.some(b => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
  }

  /** 工作树路径由 Git 绑定后应为 canonical path；兼容旧记录时按绝对路径比较。 */
  private sameWorktree(left: string, right: string) {
    return resolvePath(left) === resolvePath(right);
  }

  /**
   * 在 registry 已更新后计算当前任务看到的并发状态。
   * 当前任务本身不参与相关任务计算，避免重复登记把自己误判为冲突。
   */
  private registrationState(group: RequirementGroup, entry: { task_id: string; worktree_path: string; scope_paths: string[] }) {
    const active = group.tasks.filter(task => task.phase === "active" && task.task_id !== entry.task_id);
    const related = active.filter(task => !this.sameWorktree(task.worktree_path, entry.worktree_path) && this.overlap(task.scope_paths, entry.scope_paths));
    return {
      scope_state: !active.length ? "standalone" as const : related.length ? "scope_overlap_review" as const : "parallel_allowed" as const,
      related_task_ids: related.map(task => task.task_id),
    };
  }

  /**
   * 读取工作树中的任务状态，供公共索引对过期条目做保守清理。
   * 缺失记录可以安全归档，损坏或越界记录必须保留并报告，不能静默删除。
   */
  private async localTaskPhase(entry: ScopeEntry): Promise<z.infer<typeof TaskPhase> | "missing" | "unreadable"> {
    try {
      const files = new ProjectFiles(entry.worktree_path);
      const raw = await files.read(`.project-dev/local/tasks/${entry.task_id}.json`, 1_000_000);
      const task = TaskSchema.safeParse(JSON.parse(raw));
      if (!task.success || task.data.id !== entry.task_id
        || task.data.worktree_path !== entry.worktree_path
        || task.data.repo_identity !== this.commonDir) return "unreadable";
      return task.data.phase;
    } catch (error) {
      if (hasCode(error, "ENOENT") || hasCode(error, "PROJECT_PATH_INVALID")) return "missing";
      return "unreadable";
    }
  }

  /**
   * 重新核对公共需求组与各工作树的任务记录。
   *
   * 需求组是跨工作树的索引，工作树可能已被 Git 删除或任务已结束。只归档
   * 已明确不存在的本地记录，已关闭/中止记录同步 phase，无法读取的记录保留
   * 并报告，避免把可恢复的任务误删。调用方可以在 task_open/project_prepare
   * 前执行，确保旧工作树不会长期占用 active 范围。
   */
  async reconcile(): Promise<RequirementGroupReconcileResult> {
    const result: RequirementGroupReconcileResult = { archived_task_ids: [], synchronized_task_ids: [], unreadable_task_ids: [] };
    const files = await this.files();
    const release = await this.lock(files);
    try {
      const current = await this.read();
      let changed = false;
      const groups = [] as RequirementGroup[];
      for (const group of current.registry.groups) {
        let groupChanged = false;
        const tasks: ScopeEntry[] = [];
        for (const entry of group.tasks) {
          // 已经归档的条目不再参与并发判断，避免每次 task_open 都读取整段历史。
          if (entry.phase !== "active") {
            tasks.push(entry);
            continue;
          }
          const phase = await this.localTaskPhase(entry);
          if (phase === "missing") {
            if (await reservationLive(files,this.base,entry.task_id)) { tasks.push(entry); continue; }
            await releaseReservation(files,this.base,entry.task_id,group.id);
            result.archived_task_ids.push(entry.task_id);
            groupChanged = true;
            continue;
          }
          if (phase === "unreadable") {
            result.unreadable_task_ids.push(entry.task_id);
            tasks.push(entry);
            continue;
          }
          if (entry.phase !== phase) {
            result.synchronized_task_ids.push(entry.task_id);
            groupChanged = true;
            tasks.push({ ...entry, phase, updated_at: new Date().toISOString() });
          } else tasks.push(entry);
        }
        if (groupChanged) changed = true;
        groups.push(groupChanged ? { ...group, updated_at: new Date().toISOString(), tasks } : group);
      }
      if (changed) {
        current.registry.groups = groups;
        await this.write(current.files, current.raw, current.registry);
      }
    } finally { await release(); }
    return result;
  }

  /**
   * 检查其它需求组中的活跃范围，只生成提示，不自动合并任务或代码。
   * 同一需求组的关系由 resolve/register 负责，这里只补跨需求的冲突视图。
   */
  async crossScopeOverlaps(input: {
    exclude_group_id?: string;
    worktree_path: string;
    scope_paths: string[];
  }): Promise<{ related_task_ids: string[]; related_group_ids: string[] }> {
    const files = await this.files();
    const release = await this.lock(files);
    try {
      const { registry } = await this.read();
      const related_task_ids: string[] = [];
      const related_group_ids: string[] = [];
      for (const group of registry.groups) {
        if (group.status !== "active" || input.exclude_group_id && group.id === input.exclude_group_id) continue;
        for (const task of group.tasks) {
          if (task.phase !== "active" || this.sameWorktree(task.worktree_path, input.worktree_path)) continue;
          if (!this.overlap(task.scope_paths, input.scope_paths)) continue;
          if (!related_task_ids.includes(task.task_id)) related_task_ids.push(task.task_id);
          if (!related_group_ids.includes(group.id)) related_group_ids.push(group.id);
        }
      }
      return { related_task_ids, related_group_ids };
    } finally { await release(); }
  }

  /** 读取需求组并选择候选；没有唯一证据时创建新组，不把相似文案自动认领为同一需求。 */
  async resolve(input: {
    opening?: { task_id: string; role: RequirementTaskKind };
    requirement: string;
    sources: RequirementSourceRecord[];
    acceptance: { id: string; description: string }[];
    requested_group_id?: string;
    parent_task_id?: string;
    continuation_of_task_id?: string;
    worktree_path: string;
    branch: string | null;
    scope_paths: string[];
  }): Promise<RequirementGroupResolution> {
    const {requirement, sources, acceptance, requested_group_id, parent_task_id, continuation_of_task_id} = input;
    const fingerprints = this.fingerprint(requirement,sources,acceptance);
    const identity = await documentedIdentity(new ProjectFiles(input.worktree_path), sources);
    const requirementKey = identity ?? fingerprints.requirement;
    const files = await this.files(), release = await this.lock(files);
    try {
      const {registry,raw} = await this.read();
      let link: RequirementGroupResolution["link"] = "new";
      const parent = continuation_of_task_id ?? parent_task_id;
      const archivedParent = parent ? await historicalMember(files,this.base,parent) : undefined;
      const explicitId = requested_group_id ?? (parent ? registry.groups.find(g => g.tasks.some(t => t.task_id === parent))?.id ?? archivedParent?.group : undefined);
      let group: RequirementGroup | undefined;
      if (explicitId || parent) {
        group = registry.groups.find(g => g.id === explicitId);
        if (!group && explicitId) group = await historicalGroup(files,this.base,explicitId,this.repositoryKey);
        if (!group) throw new AppError(parent ? "REQUIREMENT_PARENT_NOT_FOUND" : "REQUIREMENT_GROUP_NOT_FOUND","找不到指定的父任务或需求组");
        if (group.status !== "active") throw new AppError("REQUIREMENT_GROUP_INACTIVE","此需求组已结束");
        for (const id of [parent_task_id,continuation_of_task_id]) {
          if (id && !group.tasks.some(t => t.task_id === id) && (await historicalMember(files,this.base,id))?.group !== group.id)
            throw new AppError("REQUIREMENT_PARENT_NOT_FOUND","父任务不属于当前需求组");
        }
        link = "explicit";
      } else if (fingerprints.sourceFingerprints.length) {
        const matches = registry.groups.filter(g => g.status === "active" && g.tasks.some(t => t.phase === "active")
          && g.requirement_fingerprint === requirementKey && (identity !== undefined || g.acceptance_fingerprint === fingerprints.acceptance
          && JSON.stringify(g.source_fingerprints) === JSON.stringify(fingerprints.sourceFingerprints)));
        if (matches.length > 1) throw new AppError("REQUIREMENT_GROUP_AMBIGUOUS","有多个相符的需求组，请明确父任务或需求组");
        group = matches[0]; if (group) link = "auto_source_match";
      }
      const now = new Date().toISOString();
      group ??= RequirementGroup.parse({schema_version:1,id:"rg-"+randomUUID(),repository_key:this.repositoryKey,requirement_fingerprint:requirementKey,
        source_fingerprints:fingerprints.sourceFingerprints,acceptance_fingerprint:fingerprints.acceptance,created_at:now,updated_at:now,status:"active",tasks:[]});
      const relationship = continuation_of_task_id ? "continuation" : link === "new" ? "new_requirement" : "same_requirement_child";
      const active = group.tasks.filter(t => t.phase === "active");
      if (active.some(t => t.branch === input.branch && this.sameWorktree(t.worktree_path,input.worktree_path)))
        throw new AppError("ACTIVE_TASK_EXISTS","当前工作树已有活跃任务，请续接原任务或使用独立工作树");
      const related = active.filter(t => !this.sameWorktree(t.worktree_path,input.worktree_path) && this.overlap(t.scope_paths,input.scope_paths));
      if (!registry.groups.some(g => g.id === group!.id)) registry.groups.push(group);
      if (input.opening) {
        if (group.tasks.length >= 95) {
          await archiveMembers(files,this.base,group.id,group.tasks.filter(t=>t.phase==="closed"||t.phase==="aborted"));
          group.tasks = group.tasks.filter(t=>t.phase==="active"||t.phase==="suspended");
        }
        await reserveTask(files,this.base,input.opening.task_id,group.id);
        group.tasks.push({task_id:input.opening.task_id,worktree_path:input.worktree_path,branch:input.branch,requirement_role:input.opening.role,
          scope_paths:input.scope_paths,phase:"active",relationship,updated_at:now});
      }
      try { if (input.opening || link === "new") await this.write(files,raw,registry); }
      catch (error) {
        if (input.opening) await releaseReservation(files, this.base, input.opening.task_id, group.id).catch(() => {});
        throw error;
      }
      return {group_id:group.id,requirement_fingerprint:requirementKey,relationship,link,scope_state:!active.length?"standalone":related.length?"scope_overlap_review":"parallel_allowed",related_task_ids:related.map(t=>t.task_id)};
    } finally { await release(); }
  }

  /** 仅撤销本次尚未落盘的任务预留，保留已经加入同组的其他工作树。 */
  async cancelOpening(groupId:string, taskId:string) {
    const files=await this.files(), unlock=await this.lock(files);
    try {
      const {registry,raw}=await this.read();
      const group=registry.groups.find(g=>g.id===groupId);
      if (!group || !await releaseReservation(files,this.base,taskId,groupId)) return;
      group.tasks=group.tasks.filter(t=>t.task_id!==taskId);
      if (!group.tasks.length) registry.groups=registry.groups.filter(g=>g.id!==groupId);
      await this.write(files,raw,registry);
    } finally { await unlock(); }
  }

  /** 任务保存成功后登记工作树和范围；登记是追加式，供其它 worktree 判断同组关系。 */
  async register(entry: {
    group_id: string; task_id: string; worktree_path: string; branch: string | null; requirement_role: RequirementTaskKind;
    scope_paths: string[]; relationship: RequirementGroupResolution["relationship"]; phase?: "active" | "suspended" | "closed" | "aborted";
  }): Promise<RequirementGroupRegistration> {
    const files = await this.files(), release = await this.lock(files);
    try {
      const current = await this.read();
      let group = current.registry.groups.find(item => item.id === entry.group_id);
      if (!group) {
        group = await historicalGroup(files,this.base,entry.group_id,this.repositoryKey);
        if (group) current.registry.groups.push(group);
      }
      if (!group) throw new AppError("REQUIREMENT_GROUP_NOT_FOUND", `需求组 ${entry.group_id} 不存在`);
      if (group.status !== "active" && entry.phase === "active") throw new AppError("REQUIREMENT_GROUP_INACTIVE", `需求组 ${entry.group_id} 已处于 ${group.status} 状态，不能恢复活跃任务`);
      const existing = group.tasks.find(task => task.task_id === entry.task_id);
      if (existing && existing.phase === (entry.phase ?? "active") && existing.branch === entry.branch
        && this.sameWorktree(existing.worktree_path, entry.worktree_path) && existing.requirement_role === entry.requirement_role
        && existing.relationship === entry.relationship && JSON.stringify(existing.scope_paths) === JSON.stringify(entry.scope_paths)) {
        await releaseReservation(files,this.base,entry.task_id,group.id);
        return { group, ...this.registrationState(group, entry) };
      }
      if ((entry.phase ?? "active") === "active"
        && group.tasks.some(task => task.task_id !== entry.task_id
          && task.phase === "active" && task.branch === entry.branch
          && this.sameWorktree(task.worktree_path, entry.worktree_path))) {
        throw new AppError("ACTIVE_TASK_EXISTS", "当前工作树已有另一活跃需求；切换分支也不能在同一目录并行写入");
      }
      const next = RequirementGroup.parse({ ...group, updated_at: new Date().toISOString(), tasks: [...group.tasks.filter(task => task.task_id !== entry.task_id), {
        task_id: entry.task_id, worktree_path: entry.worktree_path, branch: entry.branch, requirement_role: entry.requirement_role,
        scope_paths: entry.scope_paths, phase: entry.phase ?? "active", relationship: entry.relationship, updated_at: new Date().toISOString(),
      }] });
      current.registry.groups = current.registry.groups.map(item => item.id === group.id ? next : item);
      await this.write(current.files, current.raw, current.registry);
      await releaseReservation(files,this.base,entry.task_id,group.id);
      return { group: next, ...this.registrationState(next, entry) };
    } finally { await release(); }
  }

  /** 本地任务创建被互斥规则拒绝时清理刚创建的空组，避免空组成为后续自动关联的假证据。 */
  async discardIfEmpty(groupId: string) {
    const files = await this.files(), release = await this.lock(files);
    try {
      const current = await this.read();
      const group = current.registry.groups.find(item => item.id === groupId);
      if (group && group.tasks.length === 0) {
        current.registry.groups = current.registry.groups.filter(item => item.id !== groupId);
        await this.write(current.files, current.raw, current.registry);
      }
    } finally { await release(); }
  }

  async group(id: string) {
    const { files, registry } = await this.read();
    return registry.groups.find(item => item.id === id) ?? await historicalGroup(files,this.base,id,this.repositoryKey);
  }
}
