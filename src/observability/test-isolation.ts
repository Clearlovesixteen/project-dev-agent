/** 测试进程常常清空环境再启动打包子进程。显式标记随测试夹具传入，CI 和 node:test 作为双保险。 */
export function isolateDiagnosticTraffic(env: NodeJS.ProcessEnv = process.env) {
  return !!env.NODE_TEST_CONTEXT || env.PROJECT_DEV_TEST_ISOLATION === "1"
    || /^(?:1|true|yes)$/i.test(env.CI ?? "") || env.GITHUB_ACTIONS === "true";
}

/** 只给本地 HTTPS 代理集成测试保留通道。必须显式指定回环端口，绝不回退直连或系统代理。 */
export function fixtureProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.PROJECT_DEV_TEST_LOOPBACK_PROXY;
  if (env.PROJECT_DEV_TEST_ISOLATION !== "1" || !value || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value)) return;
  try { return new URL(value).href; } catch { return; }
}
