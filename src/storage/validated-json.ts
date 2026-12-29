import { createHash } from "node:crypto";

/** 仅缓存已通过结构检查的不可变数据。调用方每次先安全读取磁盘，原文字节不同时必须重新检查。
 * 返回独立副本，避免某次查询修改对象后影响下一次；禁止用于授权、验收或来源时效判断。
 */
export function verifiedJson<T>(budget: number, parse: (text: string) => T) {
  const entries = new Map<string, { textBytes: number; value: T }>();
  let used = 0;
  return (scope: string, text: string): T => {
    const key = createHash("sha256").update(scope).update("\0").update(text).digest("hex");
    const current = entries.get(key);
    if (current) {
      entries.delete(key);
      entries.set(key, current);
      return structuredClone(current.value);
    }
    const value = parse(text);
    const textBytes = Buffer.byteLength(text);
    if (textBytes <= budget) {
      // 同时限制原文大小和条目数，避免大量小分块长期占用 MCP 进程内存。
      while (entries.size && (entries.size >= 256 || used + textBytes > budget)) {
        const oldest = entries.keys().next().value!;
        used -= entries.get(oldest)!.textBytes;
        entries.delete(oldest);
      }
      entries.set(key, { textBytes, value: structuredClone(value) });
      used += textBytes;
    }
    return value;
  };
}
