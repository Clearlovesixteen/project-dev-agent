import { loadConfig } from "../knowledge/config.js";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { AppError } from "../domain/error.js";
import { TaskStore } from "../storage/task-store.js";
import { ProjectFiles } from "../storage/project-files.js";
import {
  assertBaseline,
  assertStateIgnored,
  type WorktreeBinding,
} from "../git/index.js";
import { reviewSnapshot } from "../git/review-snapshot.js";
import { ValidationRunSchema } from "./validation-contracts.js";
import { currentValidationChecks } from "./validation-plan.js";
import { inspectValidationFinish, validationNextStep } from "./validation-freshness.js";
import { MAX_VALIDATION_RUNS, saveValidationRun, validationRuns } from "./validation-store.js";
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
  if (!(await currentValidationChecks(binding, plan, task.acceptance_criteria)).has(checkId))
    throw new AppError(
      "VALIDATION_PLAN_STALE",
      validationNextStep("check_invalid"),
    );
  const files = new ProjectFiles(binding.root),
    previous = await validationRuns(files, taskId);
  // 读取条目到达上限时无法推断运行次数，避免误导用户清理历史或反复重跑。
  if (previous.truncated || previous.runs.length >= MAX_VALIDATION_RUNS)
    throw new AppError(
      "VALIDATION_RUN_LIMIT",
      previous.truncated
        ? "验证目录超出读取上限，运行记录读取不完整。停止重跑，保留原记录并核对中断与异常条目。"
        : `本任务已达 ${MAX_VALIDATION_RUNS} 次检查运行。停止重跑，保留原记录，先核对已有效的检查和仍缺的证据。`,
    );
  const cwd = check.cwd === "." ? binding.root : await files.path(check.cwd);
  const args = behaviorArguments(check), behavior = check.behavior_report ? new BehaviorCapture(binding.root, check.behavior_report) : undefined;
  const businessPlanFingerprint = task.business_plans?.at(-1)?.fingerprint;
  const evidence = task.strict_acceptance_fingerprint ? strictCheckFingerprints(task).get(checkId) : undefined;
  const snapshot = await reviewSnapshot(
      binding,
      task.baseline_head,
      task.workspace_baseline,
    ),
    id = randomUUID(),
    started_at = new Date().toISOString();
  // 保存启动事实；强制退出来不及生成结果时，没有可供验收采用的成功记录。
  await files.directory(`.project-dev/local/validation/${taskId}`);
  await files.create(
    `.project-dev/local/validation/${taskId}/${id}.running`,
    JSON.stringify({
      id,
      task_id: taskId,
      check_id: checkId,
      plan_version: plan.version,
      started_at,
      pid: process.pid,
    }),
  );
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
  // 结束时沿用原有效性判断。即使命令失败，也要分别告知它是否仍代表当前快照。
  const { end_snapshot, stale } = await inspectValidationFinish(binding, task, store, {
    snapshot: snapshot.hash, plan, checkId, behavior: !!behavior, businessPlanFingerprint,
  });
  const state =
    result.state === "passed" && stale
      ? "stale"
      : result.state;
  // 失败与过期可同时出现。只有明确启用、状态核对完整且没有重叠执行时，才签发修复依据。
  // 配置读取失败不能改变原命令的退出状态或阻止运行归档。
  const repairable = state === "failed" && !stale && result.exit_code === 1 && check.behavior_report === "node-test"
    && !!businessPlanFingerprint && !previous.unfinished.length
    && await loadConfig(files).then(({ config }) => config.assistance?.guided_repair === true, () => false);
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
    duration: Date.parse(run.finished_at) - Date.parse(run.started_at), attributes: { transport: "runner", coverage: "observed" },
  }));
  return {
    outcome: state === "passed" ? ("ok" as const) : ("incomplete" as const),
    code: state === "passed" ? "VALIDATION_PASSED" : "VALIDATION_NOT_PASSED",
    data: {
      ...run,
      ...stale,
      // 仅复用启动前已读取的记录。未完成标记可能来自中断进程，不能据此认定重复或阻止执行。
      ...(previous.unfinished.some(item => item.check_id === checkId && item.plan_version === plan.version)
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
