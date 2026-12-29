import { AppError } from "../domain/error.js";
import type { Task } from "../domain/task.js";
import { assertBaseline, type WorktreeBinding } from "../git/index.js";
import { reviewSnapshot, type SnapshotEntries } from "../git/review-snapshot.js";
import type { TaskStore } from "../storage/task-store.js";
import type { ValidationPlanRecord } from "./validation-contracts.js";
import { equivalentValidationCheck, validationCheckState } from "./validation-plan.js";
import { storedProofs } from "./validation-target.js";
import { ProjectFiles } from "../storage/project-files.js";
import { syntaxInputFingerprint } from "./validation-scope.js";
import { snapshotChanges } from "./validation-changes.js";
import { strictCheckFingerprints } from "./strict-acceptance.js";

// 持久化受控原因，建议文案按当前版本生成。命令退出状态与验收时效分开，避免把过期当作业务缺陷修复。
const recovery = {
  snapshot_changed: "先等待已知写入结束，核对并发编辑和生成文件。快照稳定后只重验必要项一次，同因再现时停止重跑并定位写入来源。",
  baseline_changed: "核对当前仓库、工作树、分支与合并状态。确认原任务基线仍适用前停止重跑，不自动切换分支。",
  task_inactive: "任务已不活跃，停止重跑。先核对任务状态与归属，不能自动恢复或新建任务。",
  plan_changed: "先读取最新检查计划，按当前审查结果核对等价执行与业务绑定，仅重验仍缺证据的必需项。",
  behavior_changed: "核对当前业务计划和命名用例绑定，按最新业务要求确认哪些行为仍需验证。",
  check_invalid: "核对检查的实际脚本、配置和验收关联，仅修订失效部分并保留检查 ID。确认计划有效后再验证。",
  unreadable: "先恢复对应阶段的读取条件，再复核当前任务和证据。不要按业务失败修改代码或重复运行。",
  unknown: "本次无法确认检查时效。先核对失效阶段和当前任务，不自动重跑或修改业务代码。",
} as const;
export type ValidationStaleReason = keyof typeof recovery;
type Stage = "baseline" | "snapshot" | "task" | "check";
const stageNames: Record<Stage, string> = { baseline: "仓库基线", snapshot: "结束快照", task: "最新任务", check: "检查计划" };

export function validationNextStep(reason: ValidationStaleReason): string {
  return recovery[reason];
}

// 只根据已知的结构化错误分类，不能把 Git 读取失败推断为分支变化，也不回传异常原文。
function failureReason(error: unknown): ValidationStaleReason {
  if (error instanceof AppError) {
    switch (error.code) {
      case "TASK_BINDING_MISMATCH":
      case "BASELINE_BRANCH_CHANGED":
      case "BASELINE_NOT_REACHABLE":
      case "MERGE_RECOVERY_CHANGED":
      case "UNMERGED_CHANGES":
        return "baseline_changed";
      case "REVIEW_SNAPSHOT_CHANGED":
        return "snapshot_changed";
    }
  }
  return error instanceof Error && "code" in error ? "unreadable" : "unknown";
}

/** 复用运行结束时的四个检查点。只输出已观察到的事实，计划失效后不再解析旧脚本。 */
export async function inspectValidationFinish(
  binding: WorktreeBinding,
  task: Task,
  store: Pick<TaskStore, "load">,
  start: { snapshot: string; entries?: SnapshotEntries; syntaxInput?: string; plan: ValidationPlanRecord; checkId: string; behavior: boolean; businessPlanFingerprint: string | undefined },
) {
  let stage: Stage = "baseline";
  const entries: SnapshotEntries | undefined = start.entries ? new Map() : undefined;
  let end_snapshot: string | null = null;
  const issues: { reason: ValidationStaleReason; stage: Stage }[] = [];
  const note = (reason: ValidationStaleReason) => issues.push({ reason, stage });
  try {
    await assertBaseline(binding, task);
    stage = "snapshot";
    end_snapshot = (await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline, entries ? { entries } : {})).hash;
    const files = new ProjectFiles(binding.root);
    const check = start.plan.plan.checks.find(item => item.id === start.checkId);
    if (!start.syntaxInput && end_snapshot !== start.snapshot) note("snapshot_changed");

    stage = "task";
    const latest = await store.load(task.id);
    // 即使全局快照相同，也按当前任务复核单文件依据，包括从普通检查升级为严格验收的情况。
    if (start.syntaxInput) {
      stage = "snapshot";
      if (!check || await syntaxInputFingerprint(files, latest, check) !== start.syntaxInput) note("snapshot_changed");
      stage = "task";
    }
    const active = latest.phase === "active";
    const current = latest.validation_plans?.at(-1);
    const samePlan = current?.version === start.plan.version;
    const strictChanged = (task.strict_acceptance_fingerprint || latest.strict_acceptance_fingerprint)
      && strictCheckFingerprints(task).get(start.checkId) !== strictCheckFingerprints(latest).get(start.checkId);
    const behaviorCurrent = !start.behavior ||
      latest.business_plans?.at(-1)?.fingerprint === start.businessPlanFingerprint;
    if (!active) note("task_inactive");
    if (!current || strictChanged) note("plan_changed");
    if (!behaviorCurrent) note("behavior_changed");
    if (active && current && behaviorCurrent && !strictChanged) {
      stage = "check";
      const state = await validationCheckState(binding, current, latest.acceptance_criteria, start.checkId);
      if (!samePlan && !equivalentValidationCheck(start.checkId, await storedProofs(files, start.plan), state)) {
        stage = "task";
        note("plan_changed");
      } else if (!state.current.has(start.checkId)) note("check_invalid");
    }
  } catch (error) {
    note(failureReason(error));
  }

  const first = issues[0];
  if (!first) return { end_snapshot, stale: undefined };
  // 首因按观察顺序保留。若同时存在任务或配置问题，应先解除前提，再考虑重验变化的快照。
  const prerequisite = issues.find(issue => issue.reason !== "snapshot_changed") ?? first;
  const context = prerequisite.reason === "unreadable" || prerequisite.reason === "unknown"
    ? stageNames[prerequisite.stage] + "核对未完成。" : "";
  return { end_snapshot, stale: {
    ...(first.reason === "snapshot_changed" && start.entries && entries && end_snapshot && end_snapshot !== start.snapshot
      ? { snapshot_changes: snapshotChanges(start.entries, entries) } : {}),
    stale_reason: first.reason,
    stale_stage: first.stage,
    observed_reasons: issues.map(issue => issue.reason),
    next_step: context + validationNextStep(prerequisite.reason),
  } };
}
