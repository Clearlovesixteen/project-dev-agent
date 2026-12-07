import { AppError } from "../domain/error.js";
import { digest } from "../knowledge/document.js";
import {
  belongsToProject,
  discoverSessions,
  historyHome,
  parseSession,
  sessionMeta,
  type ParsedSession,
  type SessionFile,
  type SessionMeta,
} from "../history/codex-reader.js";

type Source = { session_id?: string | undefined; message_id?: string | undefined; quote: string };
/** 先按会话与项目缩小来源，每次只保留一个会话的归档一致性索引。内部对话不参与纠正。 */
export async function feedbackSource(root: string, codexHome: string, source: Source) {
  const inventory = await discoverSessions(await historyHome(codexHome));
  const sessions = new Map<string, { file: SessionFile; meta: SessionMeta }[]>();
  for (const file of inventory.files) {
    const meta = await sessionMeta(file).catch(() => undefined);
    if (
      !meta ||
      meta.internal ||
      (source.session_id && meta.id !== source.session_id) ||
      !(await belongsToProject(meta.cwd, root))
    )
      continue;
    const copies = sessions.get(meta.id) ?? [];
    copies.push({ file, meta });
    sessions.set(meta.id, copies);
  }
  const matches = new Map<string, ParsedSession["messages"][number]>();
  let incompleteTarget = false;
  for (const [session, copies] of sessions) {
    const versions = new Map<string, string>(),
      divergent = new Set<string>(),
      matched = new Set<string>();
    let complete = false;
    for (const { file, meta } of copies) {
      const parsed = await parseSession(file, meta, root, copies.length > 1).catch(() => undefined);
      if (!parsed || parsed.diagnostics.length) continue;
      complete = true;
      for (const message of parsed.messages) {
        if (message.role !== "user") continue;
        const origin = parsed.origins?.get(message.id) ?? message.id;
        const version = digest(message.text);
        if (copies.length > 1) {
          if (versions.has(origin) && versions.get(origin) !== version) divergent.add(origin);
          versions.set(origin, version);
        }
        if ((source.message_id && source.message_id !== message.id) || !message.text.includes(source.quote))
          continue;
        matched.add(origin);
        matches.set(JSON.stringify([session, message.id, version]), message);
        if (matches.size > 1)
          throw new AppError("FEEDBACK_SOURCE_INVALID", "用户原话命中多条消息，请明确session_id或message_id");
      }
    }
    if (!complete && session === source.session_id) incompleteTarget = true;
    if ([...matched].some((id) => divergent.has(id)))
      throw new AppError("FEEDBACK_SOURCE_INVALID", "同一原始消息有不同内容，需核实归档来源");
  }
  if (incompleteTarget) throw new AppError("FEEDBACK_SOURCE_INVALID", "目标会话不完整，无法核验用户原话");
  const message = matches.values().next().value;
  if (!message)
    throw new AppError("FEEDBACK_SOURCE_INVALID", "未找到当前项目的用户原话，不能用助手说明或其他项目记录代替");
  return message;
}
