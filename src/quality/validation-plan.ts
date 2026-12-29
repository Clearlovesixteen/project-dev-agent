import type { WorktreeBinding } from "../git/index.js";
import { AppError } from "../domain/error.js";
import { ProjectFiles, hasCode } from "../storage/project-files.js";
import { digest } from "../knowledge/document.js";
import {
  ValidationPlanRecordSchema,
  type ValidationPlanInput,
  type ValidationPlanRecord,
} from "./validation-contracts.js";
import { assertEnhancedModelWrites } from "../runtime/business-model-release.js";
import {
  legacyVersion,
  proofPath,
  resolveValidationTargets,
  storedProofs,
  type CheckProofs,
  type Criterion,
} from "./validation-target.js";

type Criteria = Criterion[];

/** 保留对外计划格式，版本同时绑定实际脚本目标与每项验收定义。 */
export async function recordValidationPlan(
  binding: WorktreeBinding,
  input: ValidationPlanInput,
  criteria: Criteria,
  previous?: ValidationPlanRecord,
) {
  assertEnhancedModelWrites(input.checks.some((check) => !!check.behavior_report));
  const ids = new Set(input.checks.map((item) => item.id));
  if (previous?.plan.checks.some((item) => !ids.has(item.id)))
    throw new AppError("VALIDATION_PLAN_REMOVAL", "已有必需检查不能通过删除计划规避；调整命令后须重新运行");
  const acceptanceIds = criteria.map((item) => (typeof item === "string" ? item : item.id));
  if (input.checks.some((item) => item.acceptance_ids.some((id) => !acceptanceIds.includes(id))))
    throw new AppError("VALIDATION_ACCEPTANCE_UNKNOWN", "检查计划只能关联本任务现有验收项");
  const files = new ProjectFiles(binding.root);
  const { proofs, sources: source_versions } = await resolveValidationTargets(files, input.checks, criteria);
  if (source_versions.length > 40)
    throw new AppError("VALIDATION_PLAN_LIMIT", "检查配置超过40个来源，请缩小任务范围");
  const version = digest(JSON.stringify(["validation-plan-v2", input, source_versions, proofs]));
  const encoded = JSON.stringify(proofs),
    path = proofPath(version);
  try {
    await files.create(path, encoded);
  } catch (error) {
    if (!hasCode(error, "FILE_EXISTS") || (await files.read(path)) !== encoded) throw error;
  }
  return ValidationPlanRecordSchema.parse({
    plan: input,
    source_versions,
    version,
    recorded_at: new Date().toISOString(),
  });
}

/** 旧版只有整份来源清单；仅在完整重解析后仍完全一致时接受旧计划。 */
export async function validationCheckState(
  binding: WorktreeBinding,
  plan: ValidationPlanRecord,
  criteria: Criteria,
  onlyCheck?: string,
) {
  const files = new ProjectFiles(binding.root),
    saved = await storedProofs(files, plan);
  const current = new Set<string>();
  const state = { current, saved, execution: new Map<string, string>() };
  if (!saved) {
    if (legacyVersion(plan) !== plan.version) return state;
    try {
      const { sources } = await resolveValidationTargets(files, plan.plan.checks, criteria);
      if (JSON.stringify(sources) === JSON.stringify(plan.source_versions))
        for (const check of plan.plan.checks) current.add(check.id);
    } catch {
      /* 遗失旧计划的必要来源时保持过期。 */
    }
    return state;
  }
  // 单项运行只解析本次检查；缺少逐项指纹的历史计划仍在上面走整份核验。
  const checks = onlyCheck === undefined ? plan.plan.checks : plan.plan.checks.filter(check => check.id === onlyCheck);
  const { proofs } = await resolveValidationTargets(files, checks, criteria, true);
  for (const { id } of checks) {
    // 旧版 v2 侧文件只有完整绑定。先验证当前完整计划，再从实物计算同口径的运行指纹。
    if (saved[id] && saved[id] === proofs[id] && saved["@target/" + id] === proofs["@target/" + id]) {
      current.add(id);
      state.execution.set(id, proofs["@execution/" + id]!);
    }
  }
  return state;
}

/** 在执行结束与事后审查使用同一个单项等价判断。业务绑定变化仍由命名证据独立复核。 */
export function equivalentValidationCheck(id: string, prior: CheckProofs | undefined,
  now: Awaited<ReturnType<typeof validationCheckState>>) {
  const proof = now.saved?.[id], execution = now.execution.get(id);
  if (!prior || !proof || !execution || !now.saved?.["@target/" + id]
      || prior["@target/" + id] !== now.saved["@target/" + id]) return false;
  return prior[id] === proof || (prior["@execution/" + id] ?? prior[id]) === execution;
}

/** 执行器仍要求整个当前验收定义匹配，不能用历史结果启动已过期的计划。 */
export async function currentValidationChecks(binding: WorktreeBinding, plan: ValidationPlanRecord, criteria: Criteria) {
  return (await validationCheckState(binding, plan, criteria)).current;
}

/** 兼容只检查执行配置的原调用方。交付验收还需 currentValidationChecks 核对准则定义。 */
export async function validationPlanCurrent(
  binding: WorktreeBinding,
  plan: ValidationPlanRecord,
): Promise<boolean> {
  const files = new ProjectFiles(binding.root);
  try {
    const saved = await storedProofs(files, plan),
      current = await resolveValidationTargets(files, plan.plan.checks, []);
    if (saved)
      return plan.plan.checks.every(
        (check) => saved["@target/" + check.id] === current.proofs["@target/" + check.id],
      );
    return (
      legacyVersion(plan) === plan.version &&
      JSON.stringify(current.sources) === JSON.stringify(plan.source_versions)
    );
  } catch {
    return false;
  }
}
