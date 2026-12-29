import { z } from "zod";
import { digest } from "../domain/digest.js";
import {
  IdSchema,
  RelativePathSchema,
  ReviewSnapshotSchema,
  TextSchema,
} from "../domain/common.js";
/** 原型、PRD与本轮原话保留独立版本。服务核验可读性和指纹，不代替视觉或业务判断。 */
export const RequirementSourceInput = z
  .object({
    id: IdSchema,
    kind: z.enum(["request", "correction", "document", "image", "unavailable"]),
    path: RelativePathSchema.optional(),
    sha256: ReviewSnapshotSchema.optional(),
    quote: TextSchema.optional().describe("request 或 correction 可省略，由服务取已保存的原文。提供引文时必须是逐字片段。"),
    correction_id: IdSchema.optional(),
    locator: TextSchema.optional(),
    reason: TextSchema.optional(),
  })
  .strict();
export const RequirementSourceRecord = z
  .object({
    input: RequirementSourceInput,
    fingerprint: ReviewSnapshotSchema,
    recorded_at: z.string(),
  })
  .strict();
/** 验收承诺与核验记录分开。仅声明证据种类和计划检查，运行与测试结果由服务查证。 */
const RequiredEvidence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("command"), check_id: IdSchema }).strict(),
  z.object({ kind: z.literal("named_test"), check_id: IdSchema }).strict(),
  z.object({ kind: z.literal("manual") }).strict(),
]).describe("项目启用 strict_acceptance 后可为新任务约定。command 仅限技术项，named_test 需有业务场景和命名测试，manual 仅限人工视觉核验。自动化项填写实际计划检查 check_id。");
export const RequirementCheckSchema = z
  .object({
    kind: z.enum([
      "technical",
      "business",
      "contract",
      "interaction",
      "visual",
    ]),
    source_ids: z.array(IdSchema).min(1).max(10),
    required_evidence: RequiredEvidence.optional(),
  })
  .strict()
  .refine(value => {
    const evidence = value.required_evidence;
    if (!evidence) return true;
    if (evidence.kind === "command") return value.kind === "technical";
    if (evidence.kind === "manual") return value.kind === "visual";
    return value.kind !== "visual";
  }, { path: ["required_evidence"], message: "证据类型应与验收分类匹配" })
  .refine(
    (value) => new Set(value.source_ids).size === value.source_ids.length,
    "验收来源ID不能重复",
  );

/** 保留首次约定的验收 ID、分类、证据强度和检查 ID。来源和表述仍走已有的修订复核流程。 */
export function strictAcceptanceFingerprint(items: readonly { id: string; requirement_check?: z.infer<typeof RequirementCheckSchema> | undefined }[]) {
  const entries: [string, string, string, string][] = [];
  for (const { id, requirement_check: check } of items) {
    const required = check?.required_evidence;
    if (check && required) entries.push([id, check.kind, required.kind, required.kind === "manual" ? "" : required.check_id]);
  }
  if (!entries.length) return undefined;
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return digest(JSON.stringify(["strict-acceptance-v1", entries]));
}
export const BusinessAssessmentSchema = z
  .object({
    state: z.enum(["unchanged", "changed", "unknown"]),
    reason: z.string().trim().min(10).max(2000),
    model_ids: z.array(IdSchema).max(20),
    delta_ids: z.array(IdSchema).max(20),
  })
  .strict();

/** 改变验收含义须保留需求修订依据，不能把缺少原型的视觉项静默改成技术项。 */
export const AcceptanceRevisionInput = z
  .object({
    reason: z.string().trim().min(10).max(2000),
    correction_id: IdSchema,
  })
  .strict();
export const AcceptanceRevisionRecord = z
  .object({
    before: z
      .array(
        z
          .object({
            id: IdSchema,
            description: TextSchema,
            check: RequirementCheckSchema,
          })
          .strict(),
      )
      .max(100),
    after: z
      .array(
        z
          .object({
            id: IdSchema,
            description: TextSchema,
            check: RequirementCheckSchema,
          })
          .strict(),
      )
      .max(100),
    reason: TextSchema,
    correction_id: IdSchema.optional(),
    recorded_at: z.string(),
  })
  .strict();
