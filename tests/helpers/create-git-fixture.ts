import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSample } from "../../src/sample/create.js";

export interface GitFixture {
  root: string;
  path: string;
  head: string;
  cleanup(): Promise<void>;
}

/** 给测试 CLI 和 STDIO 子进程指定隔离的用户目录，避免样本读写维护者的真实诊断。 */
export function fixtureProcessEnvironment(root: string) {
  return { HOME: root, USERPROFILE: root, PROJECT_DEV_TEST_ISOLATION: "1", CODEX_HOME: join(root, ".codex"), PATH: process.env.PATH ?? "" };
}

export async function createGitFixture(): Promise<GitFixture> {
  const root = await mkdtemp(join(tmpdir(), "project-dev-agent-sample-"));
  try {
    const sample = await createSample(join(root, "account sample"));
    return {
      root,
      ...sample,
      // 进程结束时最后一批诊断可能正在归档，仅对临时目录的短时占用作有界重试。
      cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
