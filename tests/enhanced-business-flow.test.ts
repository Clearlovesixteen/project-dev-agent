import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { interactionStorage } from "../src/workflow/interaction.js";
import { TaskSchema } from "../src/domain/task.js";
import { bindWorktree } from "../src/git/index.js";
import { digest } from "../src/knowledge/document.js";
import { businessDeltaScenarios } from "../src/quality/business-deltas.js";
import { runValidation } from "../src/quality/validation-runner.js";
import { ProjectFiles } from "../src/storage/project-files.js";
import { ProjectKnowledgeRepository } from "../src/project-knowledge/repository.js";
import { recoverModelVerification } from "../src/project-knowledge/model-verification.js";
import { readProjectKnowledge } from "../src/project-knowledge/service.js";
import { TaskService } from "../src/task-service.js";
import { ruleFingerprint } from "../src/understanding/model-evidence.js";
import { UnderstandingService } from "../src/understanding/service.js";
import { models, readMap } from "../src/understanding/store.js";
import type { RuleV3 } from "../src/understanding/model-contracts.js";
import type { BusinessPlan } from "../src/quality/business-plan-contracts.js";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { withImplementationBasis } from "./helpers/implementation-basis.js";
import { compactTaskReceipt } from "../src/tools/task-receipt.js";
import { reviewRecoveryBoundary } from "../src/quality/business-recovery-boundary.js";

const ruleId = "sync-permission", modelId = "purchase-sync", deltaId = "requested-sync";
const policyFile = "src/purchase-policy.mjs", consumerFile = "src/purchase-list.mjs", testFile = "test/purchase-sync.test.mjs";
const requestQuote = "已完成且未同步或同步失败的采购申请允许同步，未完成的申请禁止同步。";
const preserveQuote = "详情查询行为保持原样。";
const acceptance = ["completed", "draft", "synced", "details"];
const oldPolicy = "export const canSync = (status, syncStatus) => status === 'COMPLETED' && syncStatus === 'NOT_SYNCED';\nexport const detail = () => 'details';\n";
const newPolicy = "export const canSync = (status, syncStatus) => status === 'COMPLETED' && ['NOT_SYNCED', 'FAIL'].includes(syncStatus);\nexport const detail = () => 'details';\n";

function semanticRule(source: string, basis: "intended" | "observed", paths: RuleV3["bindings"], legacy = false): RuleV3 {
  return {
    id: ruleId, description: "采购申请同步权限", responsibility: "frontend", basis,
    conditions: ["申请已完成且同步状态可重试"], exceptions: ["已同步不能再次发起"],
    source_ids: [...new Set([source, ...(paths ?? []).flatMap(item => item.source_ids)])],
    semantics: { subject: "application", action: "sync", expected: "显示同步入口", source_ids: [source],
      when: { all: [{ field: "status", op: "eq", value: "COMPLETED" }, { field: "sync", op: "in", value: legacy ? ["NOT_SYNCED"] : ["NOT_SYNCED", "FAIL"] }] },
      cases: [
        { id: "completed", description: "已完成且可重试的申请允许同步", facts: { status: "COMPLETED", sync: legacy ? "NOT_SYNCED" : "FAIL" }, expected: "allowed", source_ids: [source] },
        { id: "draft", description: "未完成不能同步", facts: { status: "DRAFT", sync: "NOT_SYNCED" }, expected: "denied", source_ids: [source] },
        { id: "synced", description: "同步成功不能重复提交", facts: { status: "COMPLETED", sync: "SUCCESS" }, expected: "denied", source_ids: [source] },
      ], preserves: [{ id: "details", description: preserveQuote, source_ids: [source] }],
    },
    ...(paths ? { bindings: paths } : {}),
  };
}

function tests(existing: boolean, skip = false) {
  return `import test from 'node:test';
import assert from 'node:assert/strict';
import { canSync } from '../${existing ? consumerFile : policyFile}';
import { detail } from '../${policyFile}';
test('完成的失败申请可以同步', { skip: ${skip} }, () => assert.equal(canSync('COMPLETED', 'FAIL'), true));
test('草稿不能同步', () => assert.equal(canSync('DRAFT', 'NOT_SYNCED'), false));
test('同步成功不可重复', () => assert.equal(canSync('COMPLETED', 'SUCCESS'), false));
test('详情保持可读', () => assert.equal(detail(), 'details'));
`;
}

for (const mode of ["sdd", "prd", "retry", "deleted", "lost-ack", "partial", "changed", "recovery", "recovery-sdd", "strict", "strict-recovery"] as const) test(`${mode.toUpperCase()} 贯通原文、范围、真实场景和模型回写`, async t => interactionStorage.run({ session_id: "business-flow-owner" }, async () => {
  const fixture = await createGitFixture(); t.after(fixture.cleanup);
  const strict = mode === "strict" || mode === "strict-recovery";
  const recovering = mode === "recovery" || mode === "recovery-sdd" || mode === "strict-recovery";
  const input = (mode === "sdd" || mode === "partial" || mode === "recovery-sdd") ? "sdd" : "prd";
  let root = fixture.path;
  if (mode === "deleted") {
    root = join(fixture.root, "temporary-development");
    execFileSync("git", ["worktree", "add", "-q", "--detach", root], {cwd:fixture.path});
  }
  let binding = await bindWorktree(root);
  const files = new ProjectFiles(binding.root);
  const service = new TaskService(binding), understanding = new UnderstandingService(binding);
  const existing = input === "sdd";
  const put = async (path: string, content: string) => {
    const absolute = join(binding.root, path);
    await mkdir(dirname(absolute), { recursive: true }); await writeFile(absolute, content);
  };
  const modelInfo = { module: "purchase", title: "采购同步", scope: ["src"], summary: "采购申请同步权限", entities: [], flows: [], questions: [] };
  const bound = (source: string, planned = false): NonNullable<RuleV3["bindings"]> => [
    { id: "policy", path: policyFile, symbol: "canSync", role: "enforces", source_ids: [source], ...(planned ? { planned: true } : {}) },
    { id: "detail", path: policyFile, symbol: "detail", role: "entry", source_ids: [source === "spec-evidence" ? source : `${source}-detail`], ...(planned ? { planned: true } : {}) },
  ];
  const code = (id: string, text: string, line = 1) => ({ id, kind: "code", path: policyFile, sha256: digest(text), line, quote: text.split("\n")[line - 1] });
  const original = semanticRule("old", "observed", bound("old"), true);
  const retired = { rule_id: ruleId, kind: "case", id: "legacy-sync", reason: "废止旧同步失败场景", source_id: "retirement-spec" };
  const criteriaIds = existing ? [...acceptance, "retired"] : acceptance;
  if (existing) {
    // 原规则多一个旧入口；规格更新需要把该场景的消失纳入真实验收和模型回写。
    original.semantics!.cases.push({ ...original.semantics!.cases[0]!, id: retired.id });
    await put(policyFile, oldPolicy);
    await put(consumerFile, "export { canSync } from './purchase-policy.mjs';\n");
    await understanding.scan({});
    const recorded = await understanding.record({ ...modelInfo, id: modelId, schema_version: 3, scan_id: (await readMap(files))!.scan_id,
      revision_reason: "核对已有同步权限", related_paths: [policyFile, consumerFile], sources: [code("old", oldPolicy), code("old-detail", oldPolicy, 2)], rules: mode === "partial" ? [original, {id:"uncovered",description:"另一项独立规则",responsibility:"frontend",basis:"observed",conditions:["详情读取"],exceptions:[],source_ids:["old-detail"],
        bindings: [{ id: "shared-detail", path: policyFile, symbol: "detail", role: "entry", source_ids: ["old-detail"] }] }] : [original],
      relations: [{ id: "list", kind: "used_by", target_path: consumerFile, rule_ids: [ruleId], source_ids: ["old"], reason: "采购列表使用同一个同步权限入口" }] });
    assert.equal(recorded.outcome, "ok", JSON.stringify(recorded));
  }
  const specFile = `.project-dev/local/requirements/purchase-${input}.txt`;
  const spec = `${requestQuote}\n${preserveQuote}\n${existing ? "沿用采购列表已有权限函数。废止旧同步失败场景。\n" : ""}`;
  await put(specFile, spec);
  if (strict) await put(".project-dev/project.yaml", "schema_version: 1\nassistance:\n  strict_acceptance: true\n");
  const { validation_plan, ...open } = await withImplementationBasis(binding.root, {
    requirement: `按附件 ${input.toUpperCase()} 落地采购申请同步功能`, business_model_policy: 1,
    scope_paths: ["src", "test"], spec_input: { kind: input, source_ids: ["spec"] },
    requirement_sources: [{ id: "spec", kind: "document", path: specFile, quote: requestQuote }],
    acceptance_criteria: criteriaIds.map(id => ({ id, description: `核对 ${id}`, requirement_check: { kind: "business", source_ids: ["spec"],
      ...(strict ? { required_evidence: { kind: "named_test", check_id: "scenarios" } } : {}) } })),
  });
  // 复现旧任务的实际输入，明确有业务变化，但调用方没有传可选的策略标记。
  const { business_model_policy: _policy, ...unflagged } = open;
  if (recovering) await put("src/preexisting.js", "// 另一项工作已存在的未提交文件\n");
  let task = TaskSchema.parse((await service.open(recovering ? { ...unflagged,
    ...(mode === "recovery" ? { scope_paths: ["src"] } : {}),
    business_assessment: { state: "changed", reason: "本次明确改变采购同步状态和权限规则", model_ids: [], delta_ids: [] } } : open)).data);
  const update = async (changes: object, expected = "ok") => {
    const result = await service.update({ task_id: task.id, expected_revision: task.revision, ...changes });
    assert.equal(expected === "ok" ? result.outcome : result.code, expected, JSON.stringify(result));
    if (result.outcome === "ok") task = TaskSchema.parse(result.data);
    return result;
  };
  const quality = async () => ((await service.check({ task_id: task.id })).data as any).quality;
  assert.equal((await quality()).business_plan.state, "missing");
  // 对应翻译插件的顺序：先实施，随后登记从零建立的新模型草案。
  if (mode === "recovery") await put(policyFile, newPolicy);
  const draft = semanticRule("spec-evidence", "intended", bound("spec-evidence", !existing));
  const delta = { id: deltaId, model_id: modelId, rule_id: ruleId, base_revision: existing ? 1 : 0,
    ...(existing ? { expected_rule_fingerprint: ruleFingerprint(original) } : { new_model: modelInfo }),
    operation: existing ? "modify" : "add", reason: "按有效文档记录本轮预期行为", acceptance_ids: criteriaIds,
    proposed_rule: draft, sources: [{ id: "spec-evidence", kind: "task", task_id: task.id, requirement_source_id: "spec", quote: requestQuote }] };
  if (existing) await update({ business_deltas: [delta] }, "PROJECT_MODEL_SCENARIO_MISSING");
  await update({ business_deltas: [{ ...delta, ...(existing ? { scenario_retirements: [retired],
    sources: [...delta.sources, { ...delta.sources[0]!, id: retired.source_id, quote: retired.reason }] } : {}) }],
    business_assessment: { state: "changed", reason: "同步权限按有效文档扩展，单独核对详情兼容", model_ids: [modelId], delta_ids: [deltaId] } });
  const stored = task.business_deltas![0]!;
  assert.equal(stored.before_rule === null, !existing);
  assert.equal((await models(files)).length, existing ? 1 : 0);
  const definitions = businessDeltaScenarios(stored);
  const names = ["完成的失败申请可以同步", "草稿不能同步", "同步成功不可重复", "详情保持可读"];
  const plan: BusinessPlan = {
    input_items: [
      { id: "behavior", source_id: "spec", kind: "behavior", quote: requestQuote, acceptance_ids: acceptance.slice(0, 3) },
      { id: "retain", source_id: "spec", kind: "constraint", quote: preserveQuote, acceptance_ids: ["details"] },
    ],
    rules: [{ model_id: modelId, rule_id: ruleId, delta_id: deltaId }],
    decisions: bound("spec-evidence", !existing).map(item => ({ id: item.id, model_id: modelId, rule_id: ruleId, binding_id: item.id,
      action: item.id === "detail" && existing ? "protect" : "modify", reason: "同步权限变化，详情按原要求保留", acceptance_ids: acceptance })),
    related_checks: existing ? [{ path: consumerFile, action: "verify", reason: "列表复用同一个权限入口，核对无需修改", acceptance_ids: ["completed"] }] : [],
    scenarios: definitions.filter(item => item.kind !== "retirement").map((item, index) => ({ id: `case-${index}`, model_id: modelId, rule_id: ruleId,
      ...(item.case_id ? { case_id: item.case_id } : { preserve_id: item.preserve_id! }),
      acceptance_id: acceptance[index]!, check_id: "scenarios", test_file: testFile, test_name: names[index]! })),
    supporting_changes: [{ path: testFile, reason: "用独立命名测试核对业务场景", acceptance_ids: acceptance }],
  };
  const criteria = task.acceptance_criteria.map((item, index) => ({ ...item, business_delta_check: definitions[index]!.business_delta_check }));
  if (existing && !recovering) await update({ acceptance_criteria: criteria, business_plan: { ...plan, related_checks: [] } }, "BUSINESS_PLAN_RELATION_REQUIRED");
  if (!recovering) await update({ acceptance_criteria: criteria, business_plan: { ...plan, input_items: [{ ...plan.input_items[0], quote: "自行增加用户没有写的要求" }, plan.input_items[1]] } }, "BUSINESS_INPUT_QUOTE");
  const changeItems = [policyFile, testFile].map((path, index) => ({ id: `modify-${index}`, action: "modify", target_path: path,
    requirement: "采购同步权限与行为验证", rationale: "改动范围来自已核对的规则与测试", sources: [{ kind: "code", reference: path }], status: "pending" }));
  if (recovering) {
    // 老版本已在原任务写入代码，并完成验收和普通验证；不重建任务或改写原基线。
    await update({ acceptance_criteria: criteria, change_items: changeItems });
    // 原需求还修改了函数以外的导入。将实际符号外差异单独复核，不能一律算入规则函数。
    const implementation = newPolicy + (mode === "recovery" ? "import 'node:assert';\n" : "");
    await put(policyFile, implementation);
    const testCode = tests(existing) + (existing ? "test('旧失败限制已废止', () => assert.equal(canSync('COMPLETED', 'FAIL'), true));\n" : "");
    await put(testFile, testCode);
    const original = { id: task.id, head: task.baseline_head, baseline: task.workspace_baseline, created: task.created_at };
    const review = async () => (await service.check({ task_id: task.id })).data as any;
    const before = await review(), token = before.review_snapshot;
    assert.ok(before.recovery_actions.some((a: any) => a.action === "review_late_business_plan" && a.tool === "task_update"));
    assert.ok(!before.recovery_actions.some((a: any) => a.tool === "project_model_apply"));
    assert.ok(!before.changed_paths.includes("src/preexisting.js"));
    await update({ business_plan: plan }, "BUSINESS_PLAN_LATE");
    const check = { id: "scenarios", description: "执行采购行为测试", command: "node", args: ["--test", testFile], acceptance_ids: criteriaIds };
    await update({ validation_plan: { checks: [check] } });
    const general = await runValidation(binding, task.id, check.id);
    assert.equal(general.outcome, "ok");
    const checked = { status: "checked", reviewed_by: "reviewer", evidence: [{ kind: "test", reference: general.data.id, summary: "原任务验收" }] };
    await update({ review_snapshot: token, change_items: task.change_items.map(i => ({ ...i, ...checked })),
      acceptance_criteria: task.acceptance_criteria.map(i => ({ ...i, ...checked })) });
    const additional_paths = mode === "recovery" ? [testFile] : [];
    assert.deepEqual(before.quality.business_plan.recovery.additional_paths, additional_paths);
    const expectedEdits: {path: string; before_fingerprint: string; after_fingerprint: string}[] = before.quality.business_plan.recovery.supporting_edits_required;
    assert.deepEqual(expectedEdits.map(edit => edit.path), mode === "recovery" ? [policyFile] : []);
    const supporting_edits = expectedEdits.map(edit => ({ ...edit, reason: "已阅读函数外的依赖导入，并核对同步验收。", acceptance_ids: ["completed"] }));
    const recovery = { additional_paths, supporting_edits, scenarios: plan.scenarios.map(({ acceptance_id, check_id, test_file, test_name }) => ({ acceptance_id, check_id, test_file, test_name })) };
    if (existing) recovery.scenarios.push({ acceptance_id: "retired", check_id: "scenarios", test_file: testFile, test_name: "旧失败限制已废止" });
    const submit = (expected: string, value = recovery, snapshot = token) => update({ review_snapshot: snapshot, business_plan_recovery: value }, expected);
    await submit("REVIEW_SNAPSHOT_CHANGED", recovery, "a".repeat(64));
    await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED");
    if (strict) assert.equal((await quality()).strict_acceptance.items[0].state, "check_required");
    await update({ validation_plan: { checks: [{ ...check, behavior_report: "node-test" }] } });
    const named = await runValidation(binding, task.id, check.id);
    assert.equal(named.outcome, "ok");
    await update({ business_plan_recovery: recovery }, "REVIEW_SNAPSHOT_REQUIRED");
    await update({ review_snapshot: token, business_plan_recovery: recovery, phase: "closed" }, "BUSINESS_RECOVERY_NOT_APPLICABLE");
    await update({ review_snapshot: token, business_plan: plan }, "BUSINESS_PLAN_LATE");
    await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", { ...recovery, scenarios: recovery.scenarios.slice(1) });
    await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", { ...recovery, scenarios: recovery.scenarios.map((s,i) => i ? s : { ...s, test_name: "未执行的用例" }) });
    if (additional_paths.length) await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", { ...recovery, additional_paths: [] });
    if (supporting_edits.length) {
      await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", { ...recovery, supporting_edits: [] });
      await submit("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", { ...recovery, supporting_edits: supporting_edits.map(edit => ({ ...edit, after_fingerprint: "0".repeat(64) })) });
    }
    const foreign = await interactionStorage.run({ session_id: "other" }, () => service.update({ task_id: task.id,
      expected_revision: task.revision, review_snapshot: token, business_plan_recovery: recovery }));
    assert.equal(foreign.code, "TASK_SESSION_MISMATCH");
    const ok = await submit("ok");
    const receipt = TaskSchema.parse(ok.data).business_plan_recoveries!.at(-1)!;
    assert.equal(receipt.kind, "retrospective");
    assert.equal(receipt.review_snapshot, token);
    assert.deepEqual(receipt.supporting_edits, supporting_edits);
    assert.ok(receipt.reviewed_at);
    assert.deepEqual(new Set(receipt.scenarios.map(s => s.run_id)), new Set([named.data.id]));
    assert.deepEqual({ id: task.id, head: task.baseline_head, baseline: task.workspace_baseline, created: task.created_at }, original);
    assert.equal(task.business_plans?.length ?? 0, 0);
    assert.ok(task.acceptance_criteria.every(c => c.status === "checked" && c.evidence[0]?.reference === general.data.id));
    await submit("ok");
    assert.equal(task.business_plan_recoveries!.length, 1);
    assert.equal((await quality()).business_plan.state, "checked");
    if (strict) assert.equal((await quality()).strict_acceptance.state, "checked");
    await put(policyFile, implementation + "// 入证后代码再次变化\n");
    assert.notEqual((await quality()).business_plan.state, "checked");
    await put(policyFile, implementation);
    await understanding.scan({});
    const publication = { task_id: task.id, expected_revision: task.revision, delta_id: deltaId,
      observed_rule: semanticRule("fresh", "observed", bound("fresh")), sources: [code("fresh", implementation), code("fresh-detail", implementation, 2)] };
    const concurrent = await Promise.all([service.applyBusiness(publication), service.applyBusiness(publication)]);
    assert.equal(concurrent.filter(result => ["REVISION_CONFLICT", "STORE_BUSY"].includes(result.code)).length, 1, JSON.stringify(concurrent));
    assert.equal((await service.applyBusiness(publication)).code, "REVISION_CONFLICT");
    const applied = concurrent.find(result => result.outcome === "ok")!;
    assert.equal(applied.outcome, "ok", JSON.stringify(applied));
    assert.equal((applied.data as any).receipt.business_plan_recovery.fingerprint, receipt.fingerprint);
    task = TaskSchema.parse((await review()).recorded_task);
    if (mode === "recovery") {
      const modelRevision = (applied.data as any).receipt.model_revision;
      // 同一源码后续又执行测试，历史证据不能冒充最新结果，也不应因此重复发布模型。
      const rerun = await runValidation(binding, task.id, check.id);
      assert.equal(rerun.outcome, "ok");
      assert.equal((await service.applyBusiness({ ...publication, expected_revision: task.revision })).code, "BUSINESS_PLAN_RECOVERY_REQUIRED");
      await submit("ok");
      assert.equal(task.business_plan_recoveries!.length, 2);
      assert.equal(task.business_plan_recoveries![0]!.fingerprint, receipt.fingerprint);
      assert.equal((await quality()).business_delta.items[0].state, "stale");
      const refreshed = await service.applyBusiness({ ...publication, expected_revision: task.revision });
      assert.equal(refreshed.outcome, "ok", JSON.stringify(refreshed));
      assert.equal((refreshed.data as any).receipt.model_revision, modelRevision);
      assert.equal((refreshed.data as any).receipt.business_plan_recovery.fingerprint, task.business_plan_recoveries![1]!.fingerprint);
      task = TaskSchema.parse((await review()).recorded_task);
    }
    await update({ phase: "closed", review_snapshot: token });
    assert.equal(task.phase, "closed");
    assert.equal((await readProjectKnowledge(binding)).selected_models?.find(item => item.model_id === modelId)?.trust.state, "verified");
    return;
  }
  const savedPlan = await update({ acceptance_criteria: criteria, business_plan: plan, change_items: changeItems });
  if (mode === "sdd") {
    const receipt = compactTaskReceipt(savedPlan, true).data as { business_plan_status: string; business_plan_fingerprint: string };
    assert.equal(receipt.business_plan_status, "saved");
    assert.equal(receipt.business_plan_fingerprint, task.business_plans!.at(-1)!.fingerprint);
    // 当前模型来源仍然有效，同时制造两项已发生的范围外改动。
    const extra = ["src/extra-a.mjs", "src/extra-b.mjs"];
    for (const path of extra) await put(path, "export const added = true;\n");
    const support = (paths: string[]) => paths.map(path => ({ ...plan.supporting_changes[0]!, path }));
    const denied = await update({ business_plan: { ...plan, supporting_changes: support([policyFile, consumerFile, ...extra]) } }, "BUSINESS_PLAN_SHARED_SCOPE");
    assert.deepEqual(denied.data, { protected_paths: [policyFile, consumerFile], expanded_paths: extra });
    const late = await update({ business_plan: { ...plan, supporting_changes: support(extra) } }, "BUSINESS_PLAN_RETROACTIVE_SCOPE");
    assert.deepEqual(late.data, { expanded_paths: extra });
    assert.equal(task.business_plans!.length, 1);
    for (const path of extra) await rm(join(binding.root, path));
  }
  assert.equal(task.business_plans![0]!.targets[0]!.bindings[0]!.initial.resolution, existing ? "resolved" : "planned");
  // 用同一份已登记计划核对 PRD、SDD 的修改位置。另一会话应得到正常只读摘要与缺口。
  const projection = async () => {
    const result = await understanding.context({ view: "compact", query: "采购同步", task_id: task.id });
    assert.equal(result.outcome, "ok", JSON.stringify(result));
    assert.ok(Buffer.byteLength(JSON.stringify(result.data)) <= 12_000);
    return (result.data as any).implementation_view_v1;
  };
  if (!existing) await understanding.scan({});
  const active = await projection();
  assert.ok(active.modify.items.some((item: any) => item.path === policyFile && item.symbol === "canSync"), JSON.stringify(active));
  assert.equal(active.input_kind, input);
  assert.ok(active.verify.items.some((item: any) => item.check_id === "scenarios"));
  if (existing) assert.ok(active.protect.items.some((item: any) => item.symbol === "detail"));
  const other = await interactionStorage.run({ session_id: "unrelated-chat" }, projection);
  assert.deepEqual(other.modify.items, []);
  assert.ok(other.gaps.includes("TASK_SESSION_MISMATCH"));
  await put(specFile, spec + "已修改需求\n");
  assert.equal((await projection()).modify.items.length, 0);
  await put(specFile, spec);
  await put(policyFile, newPolicy + "export const unrelated = 42;\n");
  if (existing) await put(consumerFile, "export const canSync = () => true;\n");
  const bad = (await quality()).business_plan;
  if (existing) assert.ok(bad.advisory.rule_reviews.current_task.some((item: { rule_id: string }) => item.rule_id === ruleId));
  assert.ok(bad.boundary.issues.some((item: any) => item.state === "outside_symbols"), JSON.stringify(bad));
  if (existing) {
    assert.ok(bad.boundary.issues.some((item: any) => item.path === consumerFile && item.state === "outside_plan"));
    await put(consumerFile, "export { canSync } from './purchase-policy.mjs';\n");
  }
  await put(policyFile, newPolicy);
  await put(testFile, tests(existing, true));
  const check = { id: "scenarios", description: "运行采购同步的命名场景", command: "node", args: ["--test", testFile],
    behavior_report: "node-test", acceptance_ids: criteriaIds };
  await update({ validation_plan: { checks: [{ ...check, args: ["-e", "process.exit(0)"] }] } }, "BUSINESS_TEST_ADAPTER_COMMAND");
  const savedChecks = await update({ validation_plan: { checks: [check] } });
  if (mode === "sdd") assert.equal((compactTaskReceipt(savedChecks).data as { business_plan_status: string }).business_plan_status, "retained");
  const skipped = await runValidation(binding, task.id, check.id);
  assert.equal(skipped.outcome, "ok", JSON.stringify(skipped));
  const reviewWithSkipped = (await service.check({task_id: task.id})).data as any;
  const pending = reviewWithSkipped.quality.business_plan;
  assert.ok(reviewWithSkipped.recovery_actions.some((item:any) => item.action === "review_business_scenarios"));
  assert.ok(!reviewWithSkipped.recovery_actions.some((item:any) => item.action === "record_business_plan"));
  assert.equal(pending.scenarios[0].state, "skipped", JSON.stringify(pending));
  if (strict) assert.equal(reviewWithSkipped.quality.strict_acceptance.items[0].state, "named_test_required");
  if (strict) assert.equal(reviewWithSkipped.quality.strict_acceptance.items[1].state, "review_required");
  assert.equal((await service.applyBusiness({ task_id: task.id, expected_revision: task.revision, delta_id: deltaId, sources: [code("fresh", newPolicy)] })).code,
    "BUSINESS_PLAN_INCOMPLETE");
  await put(testFile, tests(existing));
  assert.equal((await quality()).business_plan.scenarios[0].state, "plan_stale");
  await update({ validation_plan: { checks: [check] } });
  const run = await runValidation(binding, task.id, check.id);
  assert.equal(run.outcome, "ok", JSON.stringify(run));
  // PRD 和 SDD 都走真实审查。命名运行在每轮只读一次，下一轮必须重新读，不能跨快照缓存。
  const originalRead = ProjectFiles.prototype.read;
  let reads = 0;
  try {
    ProjectFiles.prototype.read = function(path, maximum) {
      if (path.endsWith("/" + run.data.id + ".json")) reads++;
      return originalRead.call(this, path, maximum);
    };
    for (let round = 1; round <= 2; round++) {
      const current = await quality();
      assert.equal(reads, round);
      assert.deepEqual(current.business_plan.scenarios.map((item: any) => item.state), acceptance.map(() => "passed"));
      const summary = current.acceptance_coverage;
      assert.equal(summary.total, task.acceptance_criteria.length);
      assert.equal(summary.supported, 0, "不能把普通命名用例通过当成逐条断言已经覆盖");
      assert.ok(summary.items.some((item: any) => item.observed.includes("named_test")));
      assert.ok(!JSON.stringify(summary).includes(run.data.output_sha256));
    }
  } finally { ProjectFiles.prototype.read = originalRead; }
  if (existing) {
    // 完整验收可复用同一源码的解析；再次检查前修改受保护代码必须立即失效。
    assert.equal((await quality()).business_plan.boundary.state, "checked");
    await put(policyFile, newPolicy.replace("'details'", "'changed'"));
    assert.ok((await quality()).business_plan.boundary.issues.some((item: any) => item.state === "outside_symbols"));
    if (mode === "partial") await assert.rejects(reviewRecoveryBoundary(binding, task, [policyFile]), /其他规则绑定的符号发生变化/);
    await put(policyFile, newPolicy);
  }
  await put(specFile, spec + "需求版本变化\n");
  assert.ok((await quality()).business_plan.issues.includes("input_changed"));
  await put(specFile, spec);
  const token = ((await service.check({ task_id: task.id })).data as any).review_snapshot;
  const checked = { status: "checked", reviewed_by: "fixture", evidence: [{ kind: "test", reference: run.data.id, summary: "核对命名测试、代码和项目原文" }] };
  await update({ review_snapshot: token, change_items: task.change_items.map(item => ({ ...item, ...checked })),
    acceptance_criteria: task.acceptance_criteria.map(item => ({ ...item, ...checked })) });
  await understanding.scan({});
  const observed = { ...semanticRule("fresh", "observed", bound("fresh")), description: draft.description };
  const actual = await readFile(join(binding.root, policyFile), "utf8");
  const publication = { task_id: task.id, expected_revision: task.revision, delta_id: deltaId, observed_rule: observed,
    sources: [code("fresh", actual), code("fresh-detail", actual, 2)] };
  const published = await service.applyBusiness(publication);
  assert.equal(published.outcome, "ok", JSON.stringify([published, (await quality()).business_plan]));
  if (strict) {
    const result = await quality();
    assert.equal(result.strict_acceptance.state, "checked");
    assert.equal(result.strict_acceptance.total, acceptance.length);
    assert.equal(result.acceptance_coverage.supported, 0, "命名测试通过不得宣称已完整验证业务断言");
  }
  const [model] = await models(files);
  assert.equal(model?.schema_version, 3);
  assert.equal(model?.revision, existing ? 2 : 1);
  assert.equal(model?.rules[0]?.basis, "observed");
  if (existing) {
    assert.deepEqual(model.scenario_retirements, [retired]);
    assert.equal(model.sources.find(source => source.id === retired.source_id)?.kind, "task");
  }
  task = TaskSchema.parse(((await service.check({ task_id: task.id })).data as any).recorded_task);
  const repeated = await service.applyBusiness({ ...publication, expected_revision: task.revision });
  assert.equal(repeated.outcome, "ok", JSON.stringify(repeated));
  assert.equal((await models(files))[0]?.revision, model?.revision);
  task = TaskSchema.parse(((await service.check({ task_id: task.id })).data as any).recorded_task);
  const publishOriginal = ProjectKnowledgeRepository.prototype.publish;
  const failure = ["retry", "deleted", "lost-ack", "changed"].includes(mode);
  const injected = failure ? t.mock.method(ProjectKnowledgeRepository.prototype, "publish", async function(this:ProjectKnowledgeRepository, value:Parameters<typeof publishOriginal>[0]) {
    if (value.operation_id.startsWith("model-verify:")) {
      if (mode === "lost-ack") await publishOriginal.call(this, value);
      throw new Error("模拟写入中断或确认丢失");
    }
    return publishOriginal.call(this, value);
  }) : undefined;
  const closed = await update({ phase: "closed", review_snapshot: token });
  assert.equal(task.phase, "closed");
  if (injected) {
    injected.mock.restore();
    assert.ok(closed.diagnostics.some(d => d.code === "PROJECT_MODEL_VERIFICATION_PENDING"));
    if (mode === "changed") {
      await put(policyFile, actual + "\n// 新的未验收改动\n");
      const result=await service.check({task_id:task.id});
      assert.ok(result.diagnostics.some(d=>d.code==="PROJECT_MODEL_VERIFICATION_REVIEW_REQUIRED"));
      return;
    }
    if (mode === "deleted") {
      // 在同一项目留下内容一致的集成工作树，然后真的回收原工作树及其任务文件。
      const paths = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {cwd:root}).toString().split("\0").filter(Boolean);
      for (const path of paths) {
        const dest = join(fixture.path, path);
        await mkdir(dirname(dest),{recursive:true}); await writeFile(dest, await readFile(join(root,path)));
      }
      execFileSync("git", ["worktree","remove","--force",root],{cwd:fixture.path});
      binding = await bindWorktree(fixture.path);
      assert.deepEqual(await recoverModelVerification(binding), []);
    } else {
      const recheck = await service.check({task_id:task.id});
      assert.ok(!recheck.diagnostics.some(d => d.code.startsWith("PROJECT_MODEL_VERIFICATION")), JSON.stringify(recheck.diagnostics));
    }
    const repo = (await ProjectKnowledgeRepository.openExisting(binding.repo_identity))!;
    const before = (await repo.current())!.transaction_id;
    await recoverModelVerification(binding);
    assert.equal((await repo.current())!.transaction_id, before);
  }
  const verified = await readProjectKnowledge(binding);
  if (mode === "partial") {
    assert.ok(closed.diagnostics.some(d=>d.code==="PROJECT_MODEL_VERIFICATION_INTEGRATION_REQUIRED"),JSON.stringify(closed.diagnostics));
    assert.notEqual(verified.selected_models?.find(item=>item.model_id===modelId)?.trust.state,"verified");
  } else assert.equal(verified.selected_models?.find(item => item.model_id === modelId)?.trust.state, "verified");
}));
