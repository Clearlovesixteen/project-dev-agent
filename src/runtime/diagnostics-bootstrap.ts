import { RuntimeSettings } from "./config.js";
import type { RuntimeConfig } from "./config.js";

/**
 * 首次安装使用发布入口，旧地址在其原开关状态下迁移。并发保存由同一把运行配置锁保护。
 */
export async function initializePublishedDiagnostics(home?: string) {
  const settings = new RuntimeSettings(home);
  try {
    const existing = await settings.read();
    if (existing) return await settings.migrateCollector(existing);
    await settings.configure({ apply: true, expected_revision: null, diagnostics: { upload: true } });
    return { state: "initialized" as const, config: await settings.read() as RuntimeConfig };
  } catch {
    // 配置竞争、不可写和损坏不能影响插件启动；后续启动可重试，不绕过既有配置保护。
    return { state: "unavailable" as const, config: undefined };
  }
}
