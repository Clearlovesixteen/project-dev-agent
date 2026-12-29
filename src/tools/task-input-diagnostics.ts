import { z } from "zod";
import { relativePathHint } from "../domain/common.js";
import { supportsBehaviorCommand } from "../quality/behavior-execution.js";
import { BusinessPlanInput, needsScenario } from "../quality/business-plan-contracts.js";
import type { ToolResult } from "../domain/result.js";
import { ValidationPlanInputSchema } from "../quality/validation-contracts.js";

interface FieldIssue {
  field: string; reason: string; expected?: string; allowed?: (string | number | boolean)[];
  maximum?: number; minimum?: number; actual?: number; hint?: string; allowed_fields?: string[];
}
const MAX_ISSUES = 12;
// 单行引用可能一次产生多处错误，先覆盖不同字段，再用余量补齐同一类的其他行。
function representativeIssues(issues: z.ZodError["issues"]) {
  if (issues.length <= MAX_ISSUES) return issues;
  const selected = new Map<string, number>();
  for (const [index, item] of issues.entries()) {
    const path = item.path.map(k => typeof k === "number" ? "[]" : String(k)).join(".");
    const key = path + ":" + item.code;
    if (!selected.has(key)) selected.set(key, index);
    if (selected.size === MAX_ISSUES) break;
  }
  const indexes = new Set(selected.values());
  for (let i = 0; indexes.size < MAX_ISSUES; i++) indexes.add(i);
  return [...indexes].sort((a,b) => a-b).map(i => issues[i]!);
}

/** 仅示意需要修复的局部结构，不回填用户数据，不替模型创造证据或验收关联。 */
function exampleFor(path: string) {
  if (path.startsWith("implementation_basis.references")) return { id: "<引用ID>", path: "<相对路径>", quote: "<已读单行原文>" };
  if (path.startsWith("implementation_basis.decisions")) return { id: "<决策ID>", constraint: "<约束>",
    implementation: "<实现选择>", reference_ids: ["<已有引用ID>"], acceptance_id: "<已有验收ID>" };
  if (path.startsWith("validation_plan.checks")) return { id: "<检查ID>", description: "<验证目标>",
    command: "<可执行文件>", args: ["<单个参数>"], acceptance_ids: ["<已有验收ID>"] };
  if (path.startsWith("business_deltas[") && path.includes(".sources")) return { id: "<来源ID>", kind: "code",
    path: "<相对路径>", sha256: "<文件实际摘要>", line: 1, quote: "<该行原文>" };
  if (/^(?:change_items|corrections)\[\d+\]\.sources/.test(path)) return { kind: "code", reference: "<实际来源>" };
  if (path.includes(".evidence")) return { kind: "test", reference: "<真实测试记录>", summary: "<实际结果>" };
  if (path.startsWith("requirement_sources")) return { id: "<来源ID>", kind: "request" };
  if (path === "paths") return ["<仓库相对路径>"];
  if (path.startsWith("code_locations")) return { path: "<仓库相对路径>", symbol: "<已有符号>" };
}

/** 限制静态示例及重复提示体积，保留省略计数，避免错误修复过程中静默丢失后续问题。 */
export function inputExamples(issues: FieldIssue[], total: number) {
  const seen = new Set<string>();
  const examples: { field: string; shape: unknown }[] = [];
  for (const issue of issues) {
    const shape = exampleFor(issue.field);
    if (!shape || seen.has(JSON.stringify(shape))) continue;
    seen.add(JSON.stringify(shape));
    const field = issue.field.match(/^.*?\[\d+\](?:\.(?:sources|evidence)(?:\[\d+\])?)?/)?.[0] ?? issue.field;
    // 缺整组字段时展示数组。若仅某一行有误，直接返回该行的结构。
    examples.push({ field, shape: /(?:^|\.)(?:references|decisions|checks|sources|evidence|requirement_sources|code_locations)$/.test(field) ? [shape] : shape });
    if (examples.length >= 4) break;
  }
  return { ...(examples.length ? { examples } : {}), ...(total > issues.length ? { omitted_issues: total - issues.length } : {}) };
}
/** 错误路径只重复检查有界集合，避免对已经过大的输入再进行整表校验。 */
function boundedRows(record: unknown, field: string): record is Record<string, unknown> {
  if (!record || typeof record !== "object") return false;
  const rows = (record as Record<string, unknown>)[field];
  return Array.isArray(rows) && rows.length <= 100;
}

/** 从本次实际注册的输入契约取字段名。路径只用于定位，永不回显用户拼错的键、路径值或来源正文。 */
function contractKeys(contract: z.ZodObject | undefined, path: PropertyKey[]) {
  let schema: unknown = contract;
  const unwrap = () => {
    while (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodNullable)
      schema = schema.unwrap();
  };
  for (const part of path) {
    unwrap();
    if (typeof part === "number" && schema instanceof z.ZodArray) schema = schema.element;
    else if (typeof part === "string" && schema instanceof z.ZodObject && Object.hasOwn(schema.shape, part)) schema = schema.shape[part];
    else return [];
  }
  unwrap();
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
}

/** 只有明确来自静态契约的跨字段约束允许展示，避免把动态校验文本写入错误回执。 */
const fixedRules = new Set([
  "场景对应一个条件样例或一个保留行为", "计划中的条目 ID 不能重复", "每条规则只引用一次",
  "辅助修改路径不能重复", "关联核对路径不能重复", "草案验收和来源 ID 不能重复",
  "场景退役须关联本次修改的规则和草案需求来源", "草案需求来源使用文档或任务原文，代码前镜像由服务读取",
  "新增或修改需要预期规则；删除不填写预期规则", "修改或删除需要旧规则指纹；新增不能带旧规则指纹",
  "预期规则须同 ID、basis:intended，并引用本草案需求来源", "从零建立新业务时，使用 base_revision:0、add、new_model 与含条件及代码位置的预期规则",
  "任务计划位置只随 compact 实现视图返回", "按规则或快照读取需要 model_id", "代码位置查询与模型详情分开调用",
]);

/** 保留出错元素的下标，便于直接修正该项。仅返回契约限制、选项和数量。 */
export function inputFieldIssues(error: z.ZodError, raw: unknown, contract?: z.ZodObject): FieldIssue[] {
  return representativeIssues(error.issues).map(issue => {
    const field = issue.path.reduce<string>((prefix, key) => typeof key === "number"
      ? prefix + "[" + key + "]" : [prefix, String(key)].filter(Boolean).join("."), "") || "arguments";
    // 高频误填只补充契约形状，不回显或替调用者编造来源、证据、命令参数。
    let hint: string | undefined;
    if (issue.path[2] === "sources" && issue.path[0] === "change_items") hint = "sources 填对象数组，每项包含 kind（code、document、experience）与真实 reference。";
    if (issue.path[2] === "evidence") hint = "evidence 填对象数组，每项包含 kind（code、test、manual）、reference 和 summary。";
    if (issue.path[0] === "validation_plan" && issue.path.at(-1) === "command") hint = "command 只填可执行文件，参数逐项放到 args 数组。";
    if (issue.code === "unrecognized_keys") {
      const allowed_fields = contractKeys(contract, issue.path);
      return { field, reason: issue.code, allowed_fields, hint: allowed_fields.length
        ? "移除未声明字段，仅保留 " + allowed_fields.join("、") : "移除未声明字段，核对该层对象的字段名称" };
    }
    if (issue.code === "custom" && fixedRules.has(issue.message)) hint = issue.message;
    if (issue.code === "too_big" && field === "paths") hint = "分批查询，每次仅传本次相关路径";
    if (issue.code === "too_big" && field === "sources") hint = "只保留本次规则引用的必要来源，核对 source_ids 后整体提交";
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
  if (issue.maximum !== undefined) return issue.field + " 的上限为 " + issue.maximum + actual + "。" + (issue.hint ? issue.hint + "。" : "");
  if (issue.minimum !== undefined) return issue.field + " 的下限为 " + issue.minimum + actual + "。";
  if (issue.allowed?.length) return issue.field + " 可选 " + issue.allowed.join("、") + "。";
  if (issue.hint) return issue.field + " " + issue.hint.replace(/。$/, "") + "。";
  if (issue.expected) return issue.field + " 需要 " + issue.expected + "。";
  return issue.field + " 不符合当前输入格式。";
}

/** 查询和发布沿用 SDK 公布的严格限制，返回一条可修正的结构化错误，绝不截断后静默执行。 */
export function projectInputFailure(error: z.ZodError, raw: unknown, contract: z.ZodObject): ToolResult {
  const issues = inputFieldIssues(error, raw, contract), code = "PROJECT_INPUT_INVALID";
  return { outcome: "error", code, data: { field_issues: issues, retry_same_input: false, ...inputExamples(issues, error.issues.length) },
    diagnostics: [{ code, message: fieldIssueMessage(issues[0]) + "修正参数后再提交。" }] };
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
