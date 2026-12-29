import { loadConfig } from "../knowledge/config.js";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { AppError } from "../domain/error.js";
import { TaskStore } from "../storage/task-store.js";
import { ProjectFiles } from "../storage/project-files.js";
import {
  assertBaseline,
  assertStateIgnored,
  type WorktreeBinding,
} from "../git/index.js";
import { repeatedStaleHint } from "./validation-changes.js";
import { reviewSnapshot, type SnapshotEntries } from "../git/review-snapshot.js";
import { ValidationRunSchema } from "./validation-contracts.js";
import { validationCheckState } from "./validation-plan.js";
import { inspectValidationFinish, validationNextStep } from "./validation-freshness.js";
import { registerValidation } from "./validation-admission.js";
import { isolateDefaultReport, syntaxInputFingerprint } from "./validation-scope.js";
import { saveValidationRun } from "./validation-store.js";
import { behaviorArguments, BehaviorCapture } from "./behavior-execution.js";
import { assertEnhancedModelWrites } from "../runtime/business-model-release.js";
import { strictCheckFingerprints } from "./strict-acceptance.js";

/** 只能由 Codex 的原终端执行本 CLI 入口；MCP 查询与更新不会执行项目脚本。 */
export async function runValidation(
  binding: WorktreeBinding,
  taskId: string,
  checkId: string,
) {
  const store = new TaskStore(binding.root),
    task = await store.load(taskId);
  if (task.phase !== "active")
    throw new AppError("TASK_READ_ONLY", "只能执行活跃任务的检查");
  await assertBaseline(binding, task);
  await assertStateIgnored(binding);
  const plan = task.validation_plans?.at(-1),
    check = plan?.plan.checks.find((item) => item.id === checkId);
  if (!plan || !check)
    throw new AppError(
      "VALIDATION_PLAN_REQUIRED",
      "先保存真实检查计划，再选择其中的检查执行",
    );
  assertEnhancedModelWrites(!!check.behavior_report || !!task.business_model_policy || !!task.business_plans?.length);
  if (!(await validationCheckState(binding, plan, task.acceptance_criteria, checkId)).current.has(checkId))
    throw new AppError(
      "VALIDATION_PLAN_STALE",
      validationNextStep("check_invalid"),
    );
  const files = new ProjectFiles(binding.root);
  const cwd = check.cwd === "." ? binding.root : await files.path(check.cwd);
  const args = behaviorArguments(check), behavior = check.behavior_report ? new BehaviorCapture(binding.root, check.behavior_report) : undefined;
  const businessPlanFingerprint = task.business_plans?.at(-1)?.fingerprint;
  const evidence = task.strict_acceptance_fingerprint ? strictCheckFingerprints(task).get(checkId) : undefined;
  await isolateDefaultReport(files, check, args);
  const entries: SnapshotEntries = new Map();
  const snapshot = await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline, { entries });
  const syntaxInput = await syntaxInputFingerprint(files, task, check);
  const { id, started_at, unfinished, last } = await registerValidation(files, store, task, check);
  let output = "",
    bytes = 0,
    output_truncated = false;
  const outputHash = createHash("sha256");
  const capture = (chunk: Buffer) => {
    bytes += chunk.length;
    outputHash.update(chunk);
    output = (output + chunk.toString("utf8")).slice(-16_000);
    if (bytes > 16_000) output_truncated = true;
  };
  const result = await new Promise<{
    exit_code: number | null;
    signal: string | null;
    state: "passed" | "failed" | "timed_out" | "cancelled" | "start_failed";
    error?: string;
  }>((resolve) => {
    let timedOut = false,
      cancelled = false,
      launchError: string | undefined,
      killTimer: NodeJS.Timeout | undefined,
      hardTimer: NodeJS.Timeout | undefined,
      settled = false;
    const env = { ...process.env };
    // 子进程不继承测试运行器协议，但必须保留测试环境的诊断隔离。
    if (env.NODE_TEST_CONTEXT) env.PROJECT_DEV_TEST_ISOLATION = "1";
    delete env.NODE_TEST_CONTEXT;
    if (behavior) delete env.NODE_OPTIONS;
    const child = spawn(
      check.command === "node" ? process.execPath : check.command,
      args,
      {
        cwd,
        shell: false,
        env,
        stdio: ["ignore", "pipe", "pipe", check.behavior_report === "playwright" ? "pipe" : "ignore"],
        detached: process.platform !== "win32",
      },
    );
    const stop = () => {
      try {
        if (child.pid && process.platform !== "win32")
          process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        /* 已退出。 */
      }
      killTimer ??= setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32")
            process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* 已退出。 */
        }
      }, 500);
      // 脱离进程组的后代可能仍持有管道；到硬截止后关闭本端管道并结算失败，不能无限等 close。
      hardTimer ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(null, null);
      }, 1000);
    };
    const cancel = () => {
      cancelled = true;
      stop();
    };
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, check.timeout_ms);
    const captureStdout = (chunk: Buffer) => { capture(chunk); if (check.behavior_report === "node-test") behavior?.push(chunk); };
    const reportPipe = child.stdio[3] as Readable | null;
    const captureReport = (chunk: Buffer) => behavior?.push(chunk);
    reportPipe?.on("data", captureReport);
    child.stdout?.on("data", captureStdout);
    child.stderr?.on("data", capture);
    child.once("error", (error) => {
      launchError = error.message.slice(0, 1000);
    });
    const finish = (exit_code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      child.stdout?.removeListener("data", captureStdout);
      child.stderr?.removeListener("data", capture);
      reportPipe?.removeListener("data", captureReport);
      reportPipe?.destroy();
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
      resolve({
        exit_code,
        signal,
        state: launchError
          ? "start_failed"
          : cancelled
          ? "cancelled"
          : timedOut
          ? "timed_out"
          : exit_code === 0 && !signal
          ? "passed"
          : "failed",
        ...(launchError ? { error: launchError } : {}),
      });
    };
    child.once("close", finish);
  });
  // 结束时重新核验当前检查。即使命令失败，也要分别告知它是否仍代表当前快照。
  const { end_snapshot, stale } = await inspectValidationFinish(binding, task, store, {
    snapshot: snapshot.hash, entries, plan, checkId, behavior: !!behavior, businessPlanFingerprint, ...(syntaxInput ? { syntaxInput } : {}),
  });
  const state =
    result.state === "passed" && stale
      ? "stale"
      : result.state;
  // 失败与过期可同时出现。只有明确启用、状态核对完整且没有重叠执行时，才签发修复依据。
  // 配置读取失败不能改变原命令的退出状态或阻止运行归档。
  const repairable = state === "failed" && !stale && result.exit_code === 1 && check.behavior_report === "node-test"
    && !!businessPlanFingerprint && !unfinished.length
    && await loadConfig(files).then(({ config }) => config.assistance?.guided_repair === true, () => false);
  const changes = stale?.snapshot_changes;
  // 不自动重试，也不限制主动重试。只有同一计划、连续快照和相同写入路径才给出强化提示。
  const repeat = state === "stale" && changes && changes.paths.length && last?.state === "stale"
    && last.plan_version === plan.version && last.end_snapshot === snapshot.hash
    && last.stale_reason === stale?.stale_reason && last.changed_paths_fingerprint === changes.fingerprint
    && stale.observed_reasons.length === 1 ? last.id : undefined;
  const run = ValidationRunSchema.parse({
    schema_version: 1,
    id,
    task_id: taskId,
    repo_identity: binding.repo_identity,
    worktree_path: binding.root,
    plan_version: plan.version,
    check_id: checkId,
    ...(evidence ? { strict_evidence_fingerprint: evidence } : {}),
    ...(repairable ? { repair_revision: task.revision } : {}),
    command: check.command,
    args: check.args,
    cwd: check.cwd,
    started_at,
    finished_at: new Date().toISOString(),
    start_snapshot: snapshot.hash,
    end_snapshot,
    ...(syntaxInput ? { syntax_input: syntaxInput } : {}),
    ...(repeat ? { repeat_of: repeat } : {}),
    ...(changes ? { snapshot_change_counts: changes.counts, changed_paths_fingerprint: changes.fingerprint } : {}),
    ...(stale ? { stale_reason: stale.stale_reason, stale_stage: stale.stale_stage, observed_reasons: stale.observed_reasons } : {}),
    ...result,
    state,
    output,
    output_sha256: outputHash.digest("hex"),
    output_truncated,
    ...(behavior ? { behavior: { ...behavior.finish(), ...(businessPlanFingerprint ? { business_plan_fingerprint: businessPlanFingerprint } : {}) } } : {}),
  });
  await saveValidationRun(files, run);
  // 仅上报已保存的真实执行状态，不上报命令、输出、路径或错误消息。
  await (await import("../runtime/best-effort.js")).bestEffort(async () => new (await import("../observability/writer.js")).DiagnosticWriter().record("validation.finished", {
    project: binding.root, task: taskId, trace: id,
    outcome: state === "passed" ? "ok" : "incomplete", reason: `VALIDATION_${state.toUpperCase()}`,
    ...(stale ? { context: { version: 1, stage: "validation", stale_reason: stale.stale_reason, stale_stage: stale.stale_stage } } : {}),
    duration: Date.parse(run.finished_at) - Date.parse(run.started_at), attributes: { transport: "runner", coverage: "observed" },
  }));
  return {
    outcome: state === "passed" ? ("ok" as const) : ("incomplete" as const),
    code: state === "passed" ? "VALIDATION_PASSED" : "VALIDATION_NOT_PASSED",
    data: {
      ...run,
      ...stale,
      ...(repeat ? { retry_same_input: false, next_step: repeatedStaleHint } : {}),
      // 确认退出的旧标记仍保留，用于解释上一次中断。
      ...(unfinished.some(item => item.check_id === checkId && item.plan_version === plan.version)
        ? { unfinished_at_start: true, overlap_hint: "启动前存在同一检查和计划的未结记录。核对原进程或中断情况，以当前审查为准。" }
        : {}),
      log_reference: join(
        binding.root,
        `.project-dev/local/validation/${taskId}/${id}.json`,
      ),
    },
    diagnostics: [],
  };
}
