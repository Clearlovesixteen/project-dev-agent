import { z } from "zod";
import { IdSchema, RelativePathSchema, ReviewSnapshotSchema } from "./common.js";

/** 同一需求的实现切片；full 适用于没有拆分的普通任务。 */
export const RequirementTaskKind = z.enum(["full", "ui", "api", "test", "integration", "review"]);
export type RequirementTaskKind = z.infer<typeof RequirementTaskKind>;

const TaskPhase = z.enum(["active", "suspended", "closed", "aborted"]);
export const Scope = z
  .object({
    task_id: IdSchema,
    worktree_path: z.string().min(1).max(4_096),
    branch: z.string().max(1_000).nullable(),
    requirement_role: RequirementTaskKind,
    scope_paths: z.array(RelativePathSchema).max(30),
    phase: TaskPhase,
    relationship: z.enum(["new_requirement", "same_requirement_child", "continuation"]),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type ScopeEntry = z.infer<typeof Scope>;

export const RequirementGroup = z
  .object({
    schema_version: z.literal(1),
    id: IdSchema,
    repository_key: ReviewSnapshotSchema,
    requirement_fingerprint: ReviewSnapshotSchema,
    source_fingerprints: z.array(ReviewSnapshotSchema).max(100),
    acceptance_fingerprint: ReviewSnapshotSchema,
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
    status: z.enum(["active", "integrated", "aborted"]),
    tasks: z.array(Scope).max(100),
  })
  .strict();
export type RequirementGroup = z.infer<typeof RequirementGroup>;
