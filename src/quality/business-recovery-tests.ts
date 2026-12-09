import { AppError } from "../domain/error.js";
import type { BusinessRecoveryInput } from "./business-recovery-contracts.js";
import type { ValidationRun } from "./validation-contracts.js";

/** 在同次复核内占用一个真实用例，或其中一处已执行断言，防止同一份证据重复覆盖不同场景。 */
export function claimPassedScenario(report: NonNullable<ValidationRun["behavior"]>, scenario: BusinessRecoveryInput["scenarios"][number],
  claimed: Map<string, Set<number | undefined>>) {
  const { test_file, test_name, assertion_line } = scenario;
  const matches = report.cases.filter(item => item.file === test_file && item.name === test_name);
  if (!report.complete || matches.length !== 1 || matches[0]!.state !== "passed")
    throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", "指定测试缺少完整、唯一、通过的运行结果。", scenario);
  if (assertion_line !== undefined && (report.adapter !== "playwright" || !matches[0]!.assertion_lines?.includes(assertion_line)))
    throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", "该用例没有成功执行指定行的断言，请核对测试源码及本次运行报告。", scenario);
  const key = JSON.stringify([test_file, test_name]), used = claimed.get(key);
  if (used && (assertion_line === undefined || used.has(undefined) || used.has(assertion_line)))
    throw new AppError("BUSINESS_RECOVERY_EVIDENCE_REQUIRED", "多个场景共用 Playwright 用例时，每项须填写不同的已通过断言行 assertion_line。", scenario);
  if (used) used.add(assertion_line);
  else claimed.set(key, new Set([assertion_line]));
}
