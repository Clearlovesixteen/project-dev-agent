import { z } from "zod";
import type { DiagnosticContext } from "../observability/diagnostic-context.js";
import { bestEffort } from "../runtime/best-effort.js";
import { hasCode, type ProjectFiles } from "../storage/project-files.js";
import type { NativeHookInput } from "./contracts.js";
import type { WorktreeBinding } from "../git/baseline.js";
import type { InteractionContext } from "../workflow/interaction.js";
import type { ParticipationStore } from "../workflow/participation.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const History = z.object({ operation: digest, state: digest, turn: digest,
  attempts: z.number().int().min(0).max(3), first: z.number().nonnegative() }).strict();
const windowMs = 5 * 60_000;
type Progress = NonNullable<DiagnosticContext["guard_progress"]>;

// 一个会话、执行者和分支只有一个短期提示槽。它和参与资格分开，拒绝永远不能刷新本轮身份。
async function history(files: ProjectFiles, path: string) {
  try { return await files.read(path, 1024); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; return undefined; }
}

/** 只有最终的准入判定可以调用。提示丢失、竞争或损坏不改变判定，也不上传参数和摘要。 */
export async function guardProgress(store: ParticipationStore, binding: WorktreeBinding,
  interaction: InteractionContext, input: NativeHookInput, diagnostic: DiagnosticContext,
  scope: { task?: string | undefined; revision?: number | undefined; generation?: string | undefined;
    context?: string | null | undefined }, reason?: string) {
  if (!interaction.turn_id) return;
  let progress: Progress | undefined;
  await bestEffort(async () => {
    const { files, path, opaque } = await store.advisory(binding.root, interaction, binding.branch);
    const raw = await history(files, path);
    // 无拒绝历史的普通写入不建文件、不拿锁，也不对补丁正文做摘要。
    if (!reason && !raw) return;
    let prior: z.infer<typeof History> | undefined;
    try { prior = raw ? History.parse(JSON.parse(raw)) : undefined; } catch { /* 损坏的提示不作为进展依据。 */ }
    if (!reason && !prior?.attempts) return;
    const now = Date.now(), turn = await opaque(interaction.turn_id!);
    const active = prior && prior.turn === turn && prior.attempts && now >= prior.first && now - prior.first < windowMs ? prior : undefined;
    if (!reason && !active) return;
    // 工具调用 ID 每次都变，不能拿它标识重试。原始输入只在本次 HMAC 计算期间使用。
    const operation = await opaque(JSON.stringify([input.tool_name, input.cwd, input.tool_input]));
    const state = await opaque(JSON.stringify([binding.repo_identity, binding.head, scope, reason,
      diagnostic.context_state, diagnostic.task_state, diagnostic.basis_state, diagnostic.merge_state,
      diagnostic.target_scope, diagnostic.required_action, diagnostic.cause_code]));
    const same = active?.operation === operation && active.state === state;
    const attempts = reason ? same ? Math.min(3, active.attempts + 1) : 1 : 0;
    // 对替代操作无法证明是否属于同一个目的，只在原操作已正常通过时计为恢复。
    progress = attempts === 3 ? "stalled" : attempts === 2 ? "repeated" : attempts === 1 ? "first"
      : active?.operation === operation ? "recovered" : undefined;
    // 提示不承担权限判定。原子发布并核对旧值，竞争时允许少计一次，不阻塞其他工具。
    const value = JSON.stringify({ operation, state, turn, attempts, first: same ? active.first : now });
    if (raw === undefined) await files.create(path, value);
    else if (raw !== value) await files.replace(path, value, raw);
  }, 50);
  if (progress) diagnostic.guard_progress = progress;
  return progress;
}

/** 原阻塞说明始终保留。第二次给替代动作，第三次中止相同条件下的重复建议。 */
export function recoveryHint(progress: Progress | undefined, reason: string, targets: readonly string[]) {
  if (progress === "stalled") return "同一操作已连续受阻，停止重复调用。保留当前任务，先处理不依赖此操作的部分，必要时说明仍缺的条件并请求确认。";
  if (progress !== "repeated") return "再次遇到同一提示且条件没变化时，停止原样重试。";
  switch (reason) {
    case "WRITE_TARGET_UNKNOWN":
      return "重复操作仍无法确认目标。读取请拆成单条静态查询，修改请改用 apply_patch 或 Edit 并指定已登记路径。检查请改用已保存的 validation run。";
    case "CONTEXT_QUERY_REQUIRED":
      return "重复查询前先核对本次执行者和工具实际目录，按目标查询 " + contextRequest(targets) + "，检查是否返回 implementation_context。";
    case "TASK_BINDING_REQUIRED":
    case "TASK_TURN_REVIEW_REQUIRED":
      return "重复操作前先核对项目根目录、执行者与当前分支的活跃任务 ID。已有任务用同一会话 task_check(mode=\"resume\")，不要重复建任务。";
    case "WRITE_SCOPE_REQUIRED":
      return "先读取已有修改清单，仅补充缺少且已获授权的精确路径，保留其他条目和原 ID。";
    default:
      return "状态未变化。先核对上一步实际返回的阻塞原因和恢复动作，勿用同样的参数再次提交。";
  }
}

/** 只使用钩子已确认的工作树内相对路径，避免把命令或补丁正文带进恢复提示。 */
export function contextRequest(targets: readonly string[]) {
  const paths = targets.slice(0, 4).filter(path => path.length <= 200);
  return paths.length ? 'project_context(view="compact", paths=' + JSON.stringify(paths) + ')' : 'project_context(view="compact")';
}
