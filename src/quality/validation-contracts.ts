import { z } from "zod";
import { IdSchema, RelativePathSchema, ReviewSnapshotSchema, TextSchema } from "../domain/common.js";

/** 执行计划只定义本次应运行什么；不接收调用方声明的退出码或通过结果。 */
export const ValidationPlanInputSchema = z.object({
  checks: z.array(z.object({ id: IdSchema, description: TextSchema,
    command: z.string().min(1).max(1024).regex(/^[a-zA-Z0-9_./:-]+$/),
    args: z.array(z.string().max(2000).refine(value => !value.includes("\0"))).max(40),
    cwd: z.union([z.literal("."), RelativePathSchema]).default("."),
    // 长构建和端到端测试可显式申请十分钟；省略时仍只等待一分钟，执行器沿用记录的实际值。
    timeout_ms: z.number().int().min(100).max(600_000).default(60_000)
      .describe("单项检查超时毫秒数，常规检查省略，默认 60000。慢构建或端到端测试可指定 100 至 600000。"),
    acceptance_ids: z.array(IdSchema).min(1).max(100),
    source_paths: z.array(RelativePathSchema).max(10).default([]),
    // 仅显式声明同一数据库、端口或输出目录的检查需串行。未声明保持旧版计划指纹。
    exclusive_resources: z.array(IdSchema).min(1).max(8).optional()
      .describe("可选。不可同时使用的同任务资源名称，例如共用测试数据库填写 test-db。"),
    behavior_report: z.enum(["node-test", "playwright"]).optional().describe("命名场景使用 node --test 或项目安装的 Playwright Test CLI，加具体测试文件。普通包脚本省略此字段。"),
  }).strict()).max(20),
  not_applicable_reason: z.string().trim().min(10).max(2000).optional(),
}).strict().superRefine((plan, ctx) => {
  if ((!plan.checks.length) !== !!plan.not_applicable_reason) ctx.addIssue({ code: "custom", message: "无自动检查时必须说明不适用原因；有检查时不填写该原因" });
  if (new Set(plan.checks.map(item => item.id)).size !== plan.checks.length) ctx.addIssue({ code: "custom", message: "检查计划 ID 不能重复" });
  if (plan.checks.some(item => new Set(item.acceptance_ids).size !== item.acceptance_ids.length)) ctx.addIssue({ code: "custom", message: "检查关联的验收 ID 不能重复" });
});
export const ValidationPlanRecordSchema = z.object({ plan: ValidationPlanInputSchema,
  source_versions: z.array(z.object({ path: RelativePathSchema, sha256: ReviewSnapshotSchema }).strict()).max(40),
  version: ReviewSnapshotSchema, recorded_at: z.string().datetime({ offset: true }) }).strict();
// 原始运行只存受控原因，不保存对用户的提示语，旧运行缺少这些可选字段时按原规则判断。
const StaleReason = z.enum(["snapshot_changed", "baseline_changed", "task_inactive", "plan_changed",
  "behavior_changed", "check_invalid", "unreadable", "unknown"]);
export const ValidationRunSchema = z.object({ schema_version: z.literal(1), id: IdSchema, task_id: IdSchema,
  strict_evidence_fingerprint: ReviewSnapshotSchema.optional(),
  syntax_input: ReviewSnapshotSchema.optional(),
  stale_reason: StaleReason.optional(),
  snapshot_change_counts: z.object({ added: z.number().int().nonnegative(), modified: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative() }).strict().optional(),
  changed_paths_fingerprint: ReviewSnapshotSchema.optional(),
  repeat_of: IdSchema.optional(),
  stale_stage: z.enum(["baseline", "snapshot", "task", "check"]).optional(),
  observed_reasons: z.array(StaleReason).max(8).optional(),
  // 仅对可供辅助修复复现的运行记下当时的有效任务修订，旧失败不能倒推为有效。
  repair_revision: z.number().int().nonnegative().optional(),
  repo_identity: z.string(), worktree_path: z.string(), plan_version: ReviewSnapshotSchema, check_id: IdSchema,
  command: z.string(), args: z.array(z.string()), cwd: z.string(),
  started_at: z.string().datetime({ offset: true }), finished_at: z.string().datetime({ offset: true }),
  start_snapshot: ReviewSnapshotSchema, end_snapshot: ReviewSnapshotSchema.nullable(),
  exit_code: z.number().int().nullable(), signal: z.string().nullable(),
  state: z.enum(["passed", "failed", "timed_out", "cancelled", "start_failed", "stale"]),
  output: z.string().max(20_000), output_sha256: ReviewSnapshotSchema, output_truncated: z.boolean(),
  error: z.string().max(1000).optional(),
  behavior: z.object({ adapter: z.enum(["node-test", "playwright"]), complete: z.boolean(),
    business_plan_fingerprint: ReviewSnapshotSchema.optional(),
    cases: z.array(z.object({ name: z.string().max(300), file: RelativePathSchema,
      assertion_lines: z.array(z.number().int().positive()).max(500).optional(),
      state: z.enum(["passed", "failed", "skipped", "todo"]) }).strict()).max(1000),
  }).strict().optional(),
}).strict();
export type ValidationPlanInput = z.infer<typeof ValidationPlanInputSchema>;
export type ValidationPlanRecord = z.infer<typeof ValidationPlanRecordSchema>;
export type ValidationRun = z.infer<typeof ValidationRunSchema>;
