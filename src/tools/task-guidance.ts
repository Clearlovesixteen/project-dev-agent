/** 只有这个先决条件失败时才建议对应动作，不把一次校验失败当作重新接入项目。 */
const actions = {
  references: ["refresh_references", "task_update", "重新读取报错引用对应的文件和行，核实引用原文、行号和指纹。修正引用或恢复对应源码后再提交。"],
  sources: ["review_requirement_sources", "task_update", "核对需求原文和当前授权的来源，只修正失效的来源条目。"],
  run: ["review_validation_state", "task_check", "先查看已有审查的 quality.execution 和 recovery_actions。缺少当前审查时再读取一次。核对未完成、过期和失败原因，只执行仍需验证的检查。"],
  runLimit: ["review_validation_limit", null, "保留已有运行记录，先核对目录截断或运行上限，不重复执行，也不删历史。"],
  plan: ["record_validation_plan", "task_update", "在当前任务保存对应的真实检查计划。"],
  businessPlan: ["record_business_plan", "task_update", "读取 task_check 返回的业务计划问题，在当前任务补充业务规则、影响范围、代码绑定和命名场景，再重新执行 task_check。"],
  businessPlanLate: ["review_late_business_plan", "task_update", "完整 task_check 取得当前 review_snapshot，按原任务的需求、实际差异和验收核对各场景的命名测试。运行保存的检查，再单独提交 business_plan_recovery 和该快照。保留原任务、基线和验证记录。"],
  assessment: ["record_business_assessment", "task_update", "读取当前任务的业务影响和验收范围，在 task_update 中提交 business_assessment；保存后重新核验受影响的验收项。"],
  delta: ["review_business_delta", "project_model_apply", "读取当前任务的业务模型草案、场景和验证结果，补齐 project_model_apply 所需的当前代码依据；绑定未确认前不要重复提交同一草案。"],
  deltaDraft: ["repair_business_delta", "task_update", "先读取当前任务的草案、需求来源和关联验收，用 task_update 单独保存 business_deltas，不要同时关闭任务。场景不足时补齐并关联验收；来源过期时用 supersedes_id 追加有当前依据的修订草案。草案保存并验收后再执行 project_model_apply。"],
  modelBinding: ["refresh_model_bindings", "project_context", "在当前工作树重新读取受影响符号和代码原文，确认唯一声明后再提交业务模型或草案回写。"],
  validationSource: ["repair_validation_plan", "task_update", "读取项目实际脚本和配置，修正 validation_plan 的 source_paths、cwd 或命令后重新保存计划。"],
  namedCheck: ["repair_behavior_check", "task_update", "按 check_id 核对 behavior_report。Node Test 使用 node --test 加 JS 文件，Playwright 使用 node node_modules/@playwright/test/cli.js test 加具体测试文件。现有包脚本可保留为普通检查。"],
  inputScenario: ["bind_input_scenario", "task_update", "按 input_id 核对业务要求，在 business_plan.scenarios 中用该条目的验收 ID 关联真实测试名称与检查 ID。"],
  sharedScope: ["repair_shared_scope", "task_update", "核对模型绑定的具体符号及 protected_paths。移除重复的整文件辅助授权，保留关联核对，并核对 expanded_paths 中已经发生的修改。"],
  priorScope: ["review_existing_changes", null, "逐项核对 expanded_paths 与上次保存的计划。已有改动保留在原范围内；如确需扩大范围，请开发者确认后续独立变更的边界。"],
  validationLimit: ["review_validation_plan_limit", null, "先核对本次限制原因：检查来源超过 40 条时缩小任务范围；任务计划修订已达 10 版时不能再追加计划。保留已有检查、修订与验证记录，由开发者决定拆分或后续处理；不要删除历史或重复提交相同计划。"],
  validationRun: ["verify_validation_record", "task_check", "先核对已有 quality.execution 的真实 run_id、结果和快照，缺少当前审查才补查。纠正填报错误，仅在证据确已失效且前提恢复后重验。"],
  scenarios: ["review_business_scenarios", "task_check", "复用当前审查，核对已有命名用例、执行报告及其绑定，先解除执行阻塞，不重复登记有效计划。"],
  basis: ["record_implementation_basis", "task_update", "读取项目约束和同类实现，记录本次实施依据并关联真实验收项；如已有验收已完成，先按 next_actions 重开后再提交。"],
  review: ["review_snapshot", "task_check", "执行完整 task_check，在返回的当前代码快照上完成指定项的复核。"],
  resume: ["reload_revision", "task_check", "使用 mode:resume 核对当前任务归属及实际修订号，再对照最新任务重提所需修改。"],
  prepare: ["prepare_project", "project_prepare", "用当前 Git 根目录调用 project_prepare(apply:true)。"],
  reload: ["reload_plugin", "plugin_status", "重新打开宿主会话，用 plugin_status 核对运行版本和安装版本。"],
  owner: ["confirm_owner", null, "保留原有归属。只读核对原任务，同一需求可按需求组续接；变更归属须由原会话明确处理。"],
  reopen: ["reopen_acceptance", "task_update", "把列出的验收恢复为 pending，保留其余条目，再提交本次实施依据。"],
  scope: ["review_scope", null, "核对当前工作树与已授权的项目范围。只有用户明确选择时才更改已有范围。"],
  mergeOpen: ["review_merge", null, "核对当前 Git 合并状态。用户已要求处理本次冲突时，在当前工作树以 task_kind:merge_recovery 建任务，按原冲突文件范围处理。"],
  mergeUpdate: ["review_merge", null, "在当前恢复任务内核对原冲突，处理并暂存原冲突文件，再执行检查；需选择业务内容时请用户决定。"],
} as const;
const byCode: Record<string, keyof typeof actions> = {
  IMPLEMENTATION_REFERENCE_INVALID: "references", IMPLEMENTATION_REFERENCE_STALE: "references",
  REQUIREMENT_SOURCE_INVALID: "sources", REQUIREMENT_SOURCE_UNAVAILABLE: "sources", REQUIREMENT_SOURCE_RESERVED: "sources",
  VALIDATION_RUN_REQUIRED: "run", VALIDATION_RUN_INVALID: "validationRun", VALIDATION_PLAN_REQUIRED: "plan",
  VALIDATION_RUN_LIMIT: "runLimit", VALIDATION_PLAN_STALE: "validationSource",
  VALIDATION_SOURCE_MISSING: "validationSource", VALIDATION_PLAN_LIMIT: "validationLimit",
  BUSINESS_TEST_ADAPTER_COMMAND: "namedCheck", BUSINESS_INPUT_SCENARIO: "inputScenario",
  BUSINESS_PLAN_SHARED_SCOPE: "sharedScope", BUSINESS_PLAN_RETROACTIVE_SCOPE: "priorScope",
  BUSINESS_PLAN_REQUIRED: "businessPlan", BUSINESS_PLAN_INCOMPLETE: "businessPlan",
  BUSINESS_PLAN_RECOVERY_REQUIRED: "businessPlanLate", BUSINESS_RECOVERY_EVIDENCE_REQUIRED: "businessPlanLate",
  BUSINESS_PLAN_INPUT_PENDING: "businessPlan", BUSINESS_SCENARIO_REQUIRED: "scenarios",
  BUSINESS_BOUNDARY_VIOLATION: "businessPlan", BUSINESS_PLAN_LATE: "businessPlanLate",
  BUSINESS_PLAN_SCENARIO: "businessPlan", BUSINESS_PLAN_SCENARIO_COVERAGE: "businessPlan",
  BUSINESS_PLAN_SYMBOL_REQUIRED: "businessPlan", BUSINESS_PLAN_BINDING: "businessPlan",
  BUSINESS_PLAN_BINDING_ID: "businessPlan", BUSINESS_PLAN_RELATION_REQUIRED: "businessPlan",
  BUSINESS_PLAN_RELATION_UNRESOLVED: "businessPlan", BUSINESS_PLAN_SOURCE_STALE: "businessPlan",
  BUSINESS_ASSESSMENT_REQUIRED: "assessment", BUSINESS_ASSESSMENT_REVIEW_REQUIRED: "assessment",
  BUSINESS_DELTA_REVIEW_REQUIRED: "delta", BUSINESS_DELTA_BINDINGS: "modelBinding",
  PROJECT_MODEL_BINDING_SOURCE: "modelBinding", PROJECT_MODEL_SOURCE_REFERENCE: "modelBinding",
  PROJECT_MODEL_REVISION_CONFLICT: "modelBinding", PROJECT_MAP_CHANGED: "modelBinding",
  BUSINESS_DELTA_SCENARIO: "deltaDraft", BUSINESS_DELTA_SOURCE_STALE: "deltaDraft",
  REVIEW_SNAPSHOT_REQUIRED: "review", REVIEW_SNAPSHOT_CHANGED: "review", REVIEW_ITEM_INVALID: "review",
  REVIEW_STALE: "review", IMPLEMENTATION_BASIS_REVIEW_REQUIRED: "basis", IMPLEMENTATION_BASIS_REQUIRED: "basis", REVISION_CONFLICT: "resume",
  PROJECT_NOT_ENROLLED: "prepare", PLUGIN_NOT_CONFIGURED: "prepare", PROJECT_SETUP_REQUIRED: "prepare",
  PLUGIN_RELOAD_REQUIRED: "reload", TASK_SESSION_MISMATCH: "owner", TASK_SESSION_REQUIRED: "owner",
  PROJECT_OUTSIDE_WORKSPACE: "scope",
};

/** 不复制宿主权限，不用用户提交的 expected_revision 冒充服务端的当前修订号。 */
export function domainGuidance(name: string, code: string, message: string, facts: Record<string, unknown>) {
  let key = byCode[code];
  // task_update 的草案保存失败时尚无可回写版本；必须先修草案，不能直接发布模型。
  if (code === "BUSINESS_DELTA_REVIEW_REQUIRED" && name === "task_update") key = "deltaDraft";
  if (facts.reference_issues) key = "references";
  if (code === "IMPLEMENTATION_BASIS_REVIEW_REQUIRED" && facts.acceptance_ids) key = "reopen";
  if (code === "UNMERGED_CHANGES") key = name === "task_open" ? "mergeOpen" : "mergeUpdate";
  const [action, tool, defaultInstruction] = key ? actions[key] : ["review_error", null, message];
  const instruction = code === "BUSINESS_RECOVERY_EVIDENCE_REQUIRED" ? message : key === "sources" && facts.field === "quote" ? message : defaultInstruction;
  const retryTool = key === "references" || key === "sources" || key === "namedCheck" ? name : tool;
  const issueValues = facts.issues;
  const issues = Array.isArray(issueValues)
    ? issueValues.filter((item): item is string => typeof item === "string").slice(0, 20)
    : undefined;
  const nextActions = [{ action, ...(retryTool ? { tool: retryTool } : {}), instruction }];
  return {
    action, ...(retryTool ? { tool: retryTool } : {}), instruction, retry_same_input: false,
    next_actions: nextActions,
    ...(issues?.length ? { issues } : {}),
    ...(facts.reference_issues ? { reference_issues: facts.reference_issues, verified_reference_ids: facts.verified_reference_ids } : {}),
    ...(facts.acceptance_ids ? { acceptance_ids: facts.acceptance_ids } : {}),
    ...(typeof facts.task_revision === "number" ? { task_revision: facts.task_revision } : {}),
  };
}
