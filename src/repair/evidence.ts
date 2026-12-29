import { resolve } from "node:path";
import { digest } from "../domain/digest.js";
import type { Task } from "../domain/task.js";
import { assertBaseline, type WorktreeBinding } from "../git/index.js";
import { reviewSnapshot } from "../git/review-snapshot.js";
import { loadConfig } from "../knowledge/config.js";
import { stat } from "node:fs/promises";
import { businessPlanIssues } from "../quality/business-plan-review.js";
import { loadWorktreeModels } from "../project-knowledge/worktree-models.js";
import { behaviorFiles } from "../quality/behavior-execution.js";
import { businessBoundary } from "../quality/business-boundary.js";
import { activeBusinessDeltas, ruleKey } from "../quality/business-plan-targets.js";
import type { ValidationRun } from "../quality/validation-contracts.js";
import { strictCheckFingerprints } from "../quality/strict-acceptance.js";
import { currentValidationChecks } from "../quality/validation-plan.js";
import { MAX_VALIDATION_RUNS, validationRuns } from "../quality/validation-store.js";
import { ProjectFiles } from "../storage/project-files.js";
import { loadSymbolIndex } from "../understanding/load-symbol-index.js";
import { safeSource } from "../understanding/scan.js";
import type { Ledger } from "./ledger.js";
import type { Change, RepairIntent } from "./contracts.js";

export const hash = (...items: unknown[]) => digest(JSON.stringify(items));
export const patchHash = (change: Change) => hash(change.path, change.old_line, change.new_line);
export class Advice extends Error {}
export function requireEvidence(condition: unknown, hint: string): asserts condition {
  if (!condition) throw new Advice(hint);
}

function assertion(run: ValidationRun, file: string, name: string) {
  const report = run.behavior;
  if (report?.adapter !== "node-test" || !report.complete || run.output_truncated || digest(run.output) !== run.output_sha256) return false;
  const failures = report.cases.filter(item => item.state !== "passed");
  if (failures.length !== 1 || failures[0]?.name !== name || failures[0].file !== file || failures[0].state !== "failed"
    || report.cases.filter(item => item.name === name && item.file === file).length !== 1) return false;
  // 框架控制的报告与解析后的命名结果必须一致，不从错误消息或模型归因猜测是断言。
  const events = run.output.trim().split("\n").map(line => JSON.parse(line));
  const failed = events.filter(event => event.kind === "case" && event.state === "failed");
  return failed.length === 1 && failed[0].name === name && failed[0].file === resolve(run.worktree_path, file)
    && failed[0].failure_kind === "assertion";
}

/** 运行目录按任务追加。记录小型版本标记，预留时可发现新开始或新结束的检查。 */
export async function runGeneration(files: ProjectFiles, id: string) {
  const info = await stat(await files.path(".project-dev/local/validation/" + id), { bigint: true });
  requireEvidence(info.isDirectory(), "缺少验证目录。");
  return [info.dev, info.ino, info.ctimeNs, info.mtimeNs].join("/");
}

/** 申请和真正的写入分别核对，服务只计算预计内容的摘要，不向工作树写入补丁。 */
export async function verifyEvidence(binding: WorktreeBinding, task: Task,
  request: Pick<RepairIntent, "run_id" | "scenario_id" | "revision">, change: Change, previous?: Ledger["completed"][number]) {
  const files = new ProjectFiles(binding.root), { config } = await loadConfig(files);
  requireEvidence(config.assistance?.guided_repair === true, "项目未启用辅助修复。");
  requireEvidence(task.phase === "active" && task.revision === request.revision && task.repo_identity === binding.repo_identity
    && task.worktree_path === binding.root && !task.workspace_baseline?.merge_recovery && task.parallel_state !== "scope_overlap_review",
  "请先核对任务状态、范围冲突和当前修订。");
  await assertBaseline(binding, task);
  const business = task.business_plans?.at(-1), plan = task.validation_plans?.at(-1);
  const scenario = business?.input.scenarios.find(item => item.id === request.scenario_id);
  const check = plan?.plan.checks.find(item => item.id === scenario?.check_id);
  requireEvidence(business && plan && scenario && check && check.behavior_report === "node-test" &&
    check.acceptance_ids.includes(scenario.acceptance_id) && behaviorFiles(check).includes(scenario.test_file)
    && !business.input.rules.some(ref => ref.delta_id !== activeBusinessDeltas(task).find(d => ruleKey(d.input) === ruleKey(ref))?.input.id)
    && (await currentValidationChecks(binding, plan, task.acceptance_criteria)).size === plan.plan.checks.length,
  "先核对需求来源、业务计划和全部必需检查的版本。仅支持绑定了 Node 命名测试的业务场景。");
  // 与完整审查复用规则和关联路径核对，但允许本轮要修复的命名断言尚未通过。
  const focused = new Set(business.input.rules.map(rule => rule.model_id + "/" + rule.rule_id));
  const loaded = await loadWorktreeModels(binding, files, focused);
  const issues = await businessPlanIssues(binding, task, business, loaded.knowledge, [...loaded.models, ...loaded.reviewCandidates]);
  requireEvidence(!issues.length, "业务计划存在未解决问题，先核对需求、规则和关联位置。");
  const snapshot = await reviewSnapshot(binding, task.baseline_head, task.workspace_baseline);
  const generation = await runGeneration(files, task.id);
  const { runs, unfinished, truncated } = await validationRuns(files, task.id);
  requireEvidence(!unfinished.length && !truncated && runs.length < MAX_VALIDATION_RUNS,
    "存在未归档的运行，或记录已达上限。保留记录并核对运行状况。");
  const proofs = task.strict_acceptance_fingerprint ? strictCheckFingerprints(task) : undefined;
  const byCheck = (id: string) => runs.filter(run => run.check_id === id).sort((a, b) => b.finished_at.localeCompare(a.finished_at));
  const [last, prior] = byCheck(check.id);
  requireEvidence(last && prior && last.id === request.run_id && prior.finished_at <= last.started_at
    && prior.finished_at < last.finished_at && [last, prior].every(run =>
      run.state === "failed" && run.repair_revision === task.revision && run.strict_evidence_fingerprint === proofs?.get(check.id) && run.exit_code === 1 && !run.error && !run.signal && run.started_at <= run.finished_at
      && run.repo_identity === binding.repo_identity && run.worktree_path === binding.root
      && run.plan_version === plan.version && run.behavior?.business_plan_fingerprint === business.fingerprint
      && run.command === check.command && run.cwd === check.cwd && JSON.stringify(run.args) === JSON.stringify(check.args)
      && run.start_snapshot === snapshot.hash && run.end_snapshot === snapshot.hash
      && assertion(run, scenario.test_file, scenario.test_name)),
  "缺少当前快照上同一命名断言的两份连续、独立失败记录。先区分环境、偶发、旧失败和快照失效，勿循环重跑。");

  const failure = hash(ruleKey(scenario), scenario.case_id, scenario.preserve_id);
  if (previous) {
    requireEvidence(previous.failure !== failure, "原失败已经修复过，本次没有独立的新场景证据。停止自动修改，保留原场景和剩余风险。");
    const old = business.input.scenarios.find(item => hash(ruleKey(item), item.case_id, item.preserve_id) === previous.failure);
    const oldCheck = old && plan.plan.checks.find(item => item.id === old.check_id);
    requireEvidence(old && oldCheck?.behavior_report === "node-test" && oldCheck.acceptance_ids.includes(old.acceptance_id)
      && behaviorFiles(oldCheck).includes(old.test_file), "上一轮场景的运行范围已变化，先核对原文件及验收绑定。");
    const verified = byCheck(old.check_id)[0];
    const matches = verified?.behavior?.cases.filter(item => item.file === old?.test_file && item.name === old?.test_name);
    requireEvidence(verified && verified.repo_identity === binding.repo_identity && verified.worktree_path === binding.root
      && verified.plan_version === plan.version && verified.behavior?.complete && verified.behavior.business_plan_fingerprint === business.fingerprint
      && verified.strict_evidence_fingerprint === proofs?.get(verified.check_id) && verified.start_snapshot === snapshot.hash
      && verified.end_snapshot === snapshot.hash && (verified.id === last.id || verified.state === "passed" && verified.exit_code === 0)
      && matches?.length === 1 && matches[0]?.state === "passed", "先在当前快照复测上一轮失败场景，确认已恢复后再核对其他必需项。");
  }
  const { path, old_line, new_line } = change;
  const target = business.targets.find(item => ruleKey(item) === ruleKey(scenario));
  const bindings = target?.bindings.filter(({ input }) => input.path === path && !!input.symbol
    && ["enforces", "entry"].includes(input.role) && business.input.decisions.some(decision =>
      ruleKey(decision) === ruleKey(scenario) && decision.binding_id === input.id && decision.action === "modify"
      && decision.acceptance_ids.includes(scenario.acceptance_id)));
  const symbol = bindings?.length === 1 && bindings[0]!.input.symbol;
  requireEvidence(symbol && old_line !== new_line && !business.input.scenarios.some(item => item.test_file === path)
    && task.change_items.some(item => item.action === "modify" && item.target_path === path && item.status === "pending")
    && (!task.scope_paths?.length || task.scope_paths.some(prefix => path === prefix || path.startsWith(prefix + "/")))
    && !snapshot.preexisting_paths.includes(path)
    && (await businessBoundary(binding, task, business, snapshot.paths)).state === "checked",
  "修改须对应失败场景唯一授权的实现符号，不能改动测试、已有未提交内容或越出本轮范围。");
  const before = await safeSource(files, path, config);
  const lines = before.split("\n"), index = lines.indexOf(old_line);
  requireEvidence(index >= 0 && lines.lastIndexOf(old_line) === index && !before.includes("\r") && before.endsWith("\n"),
    "目标原文须为唯一可定位的整行。");
  lines[index] = new_line;
  const after = lines.join("\n");
  const { outsideBindings, selectSymbol } = await loadSymbolIndex();
  const original = selectSymbol(path, before, symbol), proposed = selectSymbol(path, after, symbol);
  const outside = outsideBindings(path, before, [symbol]);
  requireEvidence(original.resolution === "resolved" && proposed.resolution === "resolved" && original.sha256 !== proposed.sha256
    && outside && outside === outsideBindings(path, after, [symbol]), "补丁无法限定在指定符号内，请人工核对。");
  return {
    check_id: check.id, patch: patchHash(change), before: digest(before), after: digest(after), snapshot: snapshot.hash,
    evidence: hash(last, generation), failure,
  };
}
