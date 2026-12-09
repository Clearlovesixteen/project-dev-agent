import { z } from "zod";
import { relativePathHint } from "../domain/common.js";
import { supportsBehaviorCommand } from "../quality/behavior-execution.js";
import { BusinessPlanInput, needsScenario } from "../quality/business-plan-contracts.js";
import { ValidationPlanInputSchema } from "../quality/validation-contracts.js";

interface FieldIssue {
  field: string; reason: string; expected?: string; allowed?: (string | number | boolean)[];
  maximum?: number; minimum?: number; actual?: number; hint?: string;
}
const MAX_ISSUES = 12;
/** 错误路径只重复检查有界集合，避免对已经过大的输入再进行整表校验。 */
function boundedRows(record: unknown, field: string): record is Record<string, unknown> {
  if (!record || typeof record !== "object") return false;
  const rows = (record as Record<string, unknown>)[field];
  return Array.isArray(rows) && rows.length <= 100;
}

/** 保留出错元素的下标，便于直接修正该项。仅返回契约限制、选项和数量。 */
export function inputFieldIssues(error: z.ZodError, raw: unknown): FieldIssue[] {
  return error.issues.slice(0, MAX_ISSUES).map(issue => {
    const field = issue.path.reduce<string>((prefix, key) => typeof key === "number"
      ? prefix + "[" + key + "]" : [prefix, String(key)].filter(Boolean).join("."), "") || "arguments";
    // 高频误填只补充契约形状，不回显或替调用者编造来源、证据、命令参数。
    let hint: string | undefined;
    if (issue.path[2] === "sources" && issue.path[0] === "change_items") hint = "sources 填对象数组，每项包含 kind（code、document、experience）与真实 reference。";
    if (issue.path[2] === "evidence") hint = "evidence 填对象数组，每项包含 kind（code、test、manual）、reference 和 summary。";
    if (issue.path[0] === "validation_plan" && issue.path.at(-1) === "command") hint = "command 只填可执行文件，参数逐项放到 args 数组。";
    const detail = { field, reason: issue.code, ...(hint ? { hint } : {}) };
    if (issue.code === "invalid_value") return { ...detail, allowed: issue.values.filter((value): value is string | number | boolean =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean") };
    if (issue.code === "invalid_type") return { ...detail, expected: issue.expected };
    if (issue.code === "too_big" || issue.code === "too_small") {
      const value = issue.path.reduce<unknown>((at, key) => at && typeof at === "object" && Object.hasOwn(at, key)
        ? (at as Record<PropertyKey, unknown>)[key] : undefined, raw);
      return { ...detail, ...(issue.code === "too_big" ? { maximum: Number(issue.maximum) } : { minimum: Number(issue.minimum) }),
        ...(typeof value === "number" ? { actual: value } : Array.isArray(value) || typeof value === "string" ? { actual: value.length } : {}) };
    }
    if (issue.code === "custom" && issue.message === relativePathHint) return { ...detail, hint: relativePathHint };
    return detail;
  });
}

/** 宿主只展示一行错误摘要时，也能看到第一处可直接修正的契约限制。 */
export function fieldIssueMessage(issue?: FieldIssue) {
  if (!issue) return "";
  const actual = issue.actual === undefined ? "" : "，本次为 " + issue.actual;
  if (issue.maximum !== undefined) return issue.field + " 的上限为 " + issue.maximum + actual + "。";
  if (issue.minimum !== undefined) return issue.field + " 的下限为 " + issue.minimum + actual + "。";
  if (issue.allowed?.length) return issue.field + " 可选 " + issue.allowed.join("、") + "。";
  if (issue.hint) return issue.field + "：" + issue.hint + "。";
  if (issue.expected) return issue.field + " 需要 " + issue.expected + "。";
  return "";
}

/** 失败后只从本次请求核对独立问题。无需读取工作树，也不会修改计划或执行检查。 */
export function independentPlanIssues(raw: unknown) {
  if (!raw || typeof raw !== "object") return [];
  const input = raw as Record<string, unknown>;
  const issues: { code: string; id: string; field: string; hint: string }[] = [];
  if (boundedRows(input.validation_plan, "checks")) {
    const parsed = ValidationPlanInputSchema.safeParse(input.validation_plan);
    if (parsed.success) for (const [index, check] of parsed.data.checks.entries()) {
      if (check.behavior_report && !supportsBehaviorCommand(check)) issues.push({ code: "BUSINESS_TEST_ADAPTER_COMMAND",
        field: "validation_plan.checks[" + index + "].behavior_report", id: check.id,
        hint: "命名场景使用 node --test 加 JS 文件，或 node node_modules/@playwright/test/cli.js test 加具体测试文件。包脚本可保留为普通检查。" });
    }
  }
  if (boundedRows(input.business_plan, "input_items") && boundedRows(input.business_plan, "scenarios")) {
    // 分开校验两个字段，使辅助修改列表超限时也能发现独立的场景缺口。
    const plan = input.business_plan as Record<string, unknown>;
    const inputs = BusinessPlanInput.shape.input_items.safeParse(plan.input_items);
    const scenarios = BusinessPlanInput.shape.scenarios.safeParse(plan.scenarios);
    if (inputs.success && scenarios.success) for (const [index, item] of inputs.data.entries()) {
      if (needsScenario(item, scenarios.data)) issues.push({ code: "BUSINESS_INPUT_SCENARIO", id: item.id,
        field: "business_plan.input_items[" + index + "].acceptance_ids",
        hint: "为该业务条目绑定已有验收 ID，并在 scenarios 中用同一验收 ID 登记真实命名测试。" });
    }
  }
  return issues.slice(0, MAX_ISSUES);
}
