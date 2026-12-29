import {
  AcceptanceRevisionInput,
  BusinessAssessmentSchema,
  RequirementSourceInput,
  RequirementCheckSchema,
} from "../quality/requirement-contracts.js";
import { FeedbackReviewSchema } from "../feedback/contracts.js";
import { GuidedRepairRequest } from "../repair/contracts.js";
import { RelativePathSchema } from "../domain/common.js";
import {
  BusinessCheckSchema,
  EvaluationTagSchema,
} from "../quality/contracts.js";
import { ImplementationBasisInputSchema } from "../quality/basis-contracts.js";
import { ValidationPlanInputSchema } from "../quality/validation-contracts.js";
import { BusinessPlanInput } from "../quality/business-plan-contracts.js";
import { BusinessRecoveryInput } from "../quality/business-recovery-contracts.js";
import {
  BusinessDeltaInputSchema,
  BusinessDeltaCheckSchema,
} from "../quality/business-delta-contracts.js";
import { z } from "zod";
import { SpecificationInput } from "../requirements/spec-input.js";
import {
  IdSchema,
  ReviewSnapshotSchema,
  TextSchema,
} from "../domain/common.js";
import {
  AcceptanceCriterionSchema,
  ChangeItemSchema,
  CorrectionSchema,
  ValidationRecordSchema,
} from "../domain/task.js";
import { RequirementTaskKind } from "../coordination/requirement-groups.js";

// 工具只接收业务输入；任务 ID、Git 基线、时间和初始状态由服务生成，不能由调用方伪造。
export const TaskOpenInputSchema = z
  .object({
    requirement: TextSchema,
    task_kind: z.enum(["development", "merge_recovery"]).optional().describe("默认普通开发；用户明确要求解决当前 merge 冲突时使用 merge_recovery，服务限定原冲突文件"),
    resolution_source: z.string().min(1).max(500).optional().describe("仅当用户选择用某Git引用整文件替换冲突文件时填写；服务固定提交并核对整文件结果。手工结合双方修改时省略，不将优先参考一方理解为整文件覆盖"),
    spec_input: SpecificationInput.optional(),
    requirement_group_id: IdSchema.optional().describe("同一需求的 UI/API/测试子任务共用的需求组 ID；省略时仅在唯一来源指纹匹配时自动关联"),
    parent_task_id: IdSchema.optional().describe("同一需求组中的父任务；用于把 UI/API/测试子任务挂到同一需求"),
    continuation_of_task_id: IdSchema.optional().describe("继续已有任务时传入；会保留原任务并在当前工作树建立续接任务"),
    requirement_role: RequirementTaskKind.optional().describe("当前任务切片：full、ui、api、test、integration 或 review"),
    scope_paths: z.array(RelativePathSchema).max(30).optional(),
    feedback_review: FeedbackReviewSchema.optional(),
    business_assessment: BusinessAssessmentSchema.optional(),
    business_model_policy: z.literal(1).optional().describe("业务实现任务启用结构化规则、精确修改范围与真实场景验收。保存后须在编码前建立业务计划"),
    requirement_sources: z.array(RequirementSourceInput).max(30).optional(),
    evaluation: EvaluationTagSchema.optional(),
    validation_plan: ValidationPlanInputSchema.optional(),
    implementation_basis: ImplementationBasisInputSchema.optional().describe(
      "Agent 编码前读取项目后记录的原文依据和实现决策；每项决策关联一个现有验收项",
    ),
    acceptance_criteria: z
      .array(
        z
          .object({
            id: IdSchema,
            description: TextSchema,
            requirement_check: RequirementCheckSchema.optional().describe("按实际需求声明分类和来源。只有项目启用且需求明确约定时才填写 required_evidence，开启任务后承诺固定。"),
            business_check: BusinessCheckSchema.optional(),
            business_delta_check: BusinessDeltaCheckSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

// 集合字段省略表示保留，传入则完整替换；服务层另行检查旧 ID 不丢失和预期修订号。
// strict 拒绝未声明字段，防止把拼错的参数静默忽略为一次“成功更新”。
const ReviewedIds = (maximum: number) =>
  z
    .array(IdSchema)
    .max(maximum)
    .refine(
      (ids) => new Set(ids).size === ids.length,
      "本次复核的条目 ID 不能重复",
    )
    .default([]);
export const TaskUpdateInputSchema = z
  .object({
    task_id: IdSchema,
    expected_revision: z.number().int().nonnegative(),
    feedback_review: FeedbackReviewSchema.optional(),
    acceptance_revision:AcceptanceRevisionInput.optional(),
    business_assessment: BusinessAssessmentSchema.optional(),
    business_plan: BusinessPlanInput.optional().describe("编码前保存原文条目、规则/草案、关联位置处理和场景到命名测试的映射"),
    business_plan_recovery: BusinessRecoveryInput.optional().describe("已有实现且从未登记业务计划时，单独提交当前 review_snapshot 和验收对应的真实命名测试，申请原任务事后复核"),
    requirement_sources: z.array(RequirementSourceInput).max(30).optional(),
    business_deltas: z
      .array(BusinessDeltaInputSchema)
      .min(1)
      .max(20)
      .optional()
      .describe(
        "追加业务变化草案，服务保存旧规则前镜像；预期不直接覆盖当前模型",
      ),
    validation_plan: ValidationPlanInputSchema.optional().describe(
      "保存或修订真实检查计划；服务绑定脚本配置指纹，计划变更后需重新运行。MCP 不执行命令",
    ),
    implementation_basis: ImplementationBasisInputSchema.optional().describe(
      "追加本次实现依据；保留历史，相关验收须处于 pending，保存后再逐项复核。记录时机由服务判断",
    ),
    review_snapshot: ReviewSnapshotSchema.optional().describe(
      "审查和执行验证前由 task_check 获取的代码指纹；提交完成的审查或验证记录时必须传入，期间代码变化将拒绝写入",
    ),
    reviewed_ids: z
      .object({
        change_items: ReviewedIds(500),
        acceptance_criteria: ReviewedIds(100),
        validations: ReviewedIds(100),
      })
      .strict()
      .optional()
      .describe(
        "本次实际重新核验的条目 ID，按集合分类；须同时传该集合的完整列表和 review_snapshot。未指定的已有完成项保留旧指纹，不随完整回传自动刷新",
      ),
    change_items: z.array(ChangeItemSchema).max(500).optional(),
    acceptance_criteria: z
      .array(AcceptanceCriterionSchema)
      .min(1)
      .max(100)
      .optional().describe("回传完整验收集合。保留开任务时已约定的 requirement_check.required_evidence，不新增、移除或改写它。"),
    validations: z.array(ValidationRecordSchema).max(100).optional(),
    corrections: z.array(CorrectionSchema).max(100).optional(),
    knowledge_versions: z
      .array(
        z
          .object({ id: IdSchema, version: z.string().regex(/^[a-f0-9]{64}$/) })
          .strict(),
      )
      .max(100)
      .optional(),
    phase: z.enum(["active", "suspended", "closed", "aborted"]).optional(),
    abort_reason: TextSchema.optional(),
    suspend_reason: TextSchema.optional(),
  })
  .strict();

// 省略 ID 用于跨对话恢复唯一活跃任务；传入 ID 时也可查看已结束的历史任务。
export const TaskCheckInputSchema = z
  .object({
    task_id: IdSchema.optional(),
    guided_repair: GuidedRepairRequest.optional(),
    // 风险由主会话按需选择；计划、当前改动和隔离能力仍由服务自行核实。
    counterexample_review: z.object({
      risk: z.enum(["cross_module", "critical_write"]),
      acceptance_ids: z.array(IdSchema).min(1).max(5).refine(ids => new Set(ids).size === ids.length),
    }).strict().optional(),
    mode: z.enum(["resume", "review"]).default("review").describe("resume 仅核对当前任务及基线；review 完整审查并签发代码快照"),
    include_evaluation: z.boolean().default(false),
  })
  .strict().refine(input => !input.guided_repair || input.mode === "resume" && !!input.task_id,
    "辅助修复请明确传入 task_id 和 mode=resume")
  .refine(input => !input.counterexample_review || input.mode === "review" && !!input.task_id,
    "反例复核须指定 task_id 并执行完整审查");

export type TaskOpenInput = z.infer<typeof TaskOpenInputSchema>;
export type TaskUpdateInput = z.infer<typeof TaskUpdateInputSchema>;
