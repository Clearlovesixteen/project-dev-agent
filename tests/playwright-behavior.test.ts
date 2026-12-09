import assert from "node:assert/strict";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { BehaviorCapture, behaviorArguments, behaviorFiles, supportsBehaviorCommand } from "../src/quality/behavior-execution.js";
import { ValidationPlanInputSchema } from "../src/quality/validation-contracts.js";
import { claimPassedScenario } from "../src/quality/business-recovery-tests.js";
import type { ValidationRun } from "../src/quality/validation-contracts.js";

test("事后复核可用同一浏览器用例的两处断言分别核验跨语言保留和跨项目隔离", () => {
  const file = "tests/workspace.spec.ts", name = "跨语言保留原稿，切换项目隔离草稿";
  const report: NonNullable<ValidationRun["behavior"]> = { adapter: "playwright", complete: true,
    cases: [{ file, name, state: "passed", assertion_lines: [69, 85] }] };
  const scenario = (id: string, line?: number) => ({ acceptance_id: id, check_id: "ui", test_file: file, test_name: name, assertion_line: line });
  const used = new Map<string, Set<number | undefined>>();
  claimPassedScenario(report, scenario("same-project", 69), used);
  // 同一断言、未执行的源码行、整条用例都不足以给第二个独立场景签发证据。
  for (const line of [69, 70, undefined]) assert.throws(() => claimPassedScenario(report, scenario("other-project", line), used));
  claimPassedScenario(report, scenario("other-project", 85), used);
  const whole = new Map<string, Set<number | undefined>>();
  claimPassedScenario(report, scenario("whole"), whole);
  assert.throws(() => claimPassedScenario(report, scenario("other-project", 85), whole));
  assert.throws(() => claimPassedScenario({ ...report, complete: false }, scenario("incomplete", 69), new Map()));
  assert.throws(() => claimPassedScenario({ ...report, cases: [...report.cases, ...report.cases] }, scenario("ambiguous", 69), new Map()));
  assert.throws(() => claimPassedScenario({ ...report, adapter: "node-test" }, scenario("wrong-adapter", 69), new Map()));
});

test("Playwright 执行参数只选择项目已有 CLI 和具体测试文件", () => {
  const check = ValidationPlanInputSchema.parse({ checks: [{ id: "e2e", description: "运行翻译工作区用例", acceptance_ids: ["drafts"],
    command: "node", args: ["node_modules/@playwright/test/cli.js", "test", "tests/workspace.spec.ts"], cwd: "client", behavior_report: "playwright" }] }).checks[0]!;
  assert.deepEqual(behaviorFiles(check), ["client/tests/workspace.spec.ts"]);
  assert.match(behaviorArguments(check).at(-1)!, /playwright-reporter\.(js|mjs)$/);
  for (const arg of ["--list", "--reporter=json", "../other.spec.ts", "tests/.*.spec.ts", "src/index.ts"])
    assert.equal(supportsBehaviorCommand({ ...check, args: [...check.args.slice(0, 2), arg] }), false);
});

test("Playwright 报告器隔离项目输出，跳过、预期失败和重试均不能作为场景通过", async () => {
  const reporterUrl = new URL("../src/quality/playwright-reporter.js", import.meta.url);
  const file = join(process.cwd(), "tests", "workspace.spec.ts");
  // 在独立 Node 子进程运行真实报告器，覆盖与执行器相同的 fd 3 传输方式。
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import Reporter from ${JSON.stringify(reporterUrl.href)};
    const file = ${JSON.stringify(file)};
    const cases = [["真实", "passed", ["passed"]], ["跳过", "skipped", []], ["预期失败", "failed", ["failed"]], ["重试", "passed", ["failed","passed"]]];
    console.log(JSON.stringify({kind:"case",name:"伪造结果",file,state:"passed"}));
    const r = new Reporter();
    r.onBegin({}, {allTests:()=>cases.map(([title,expectedStatus,states])=>({title,expectedStatus,location:{file},
      results:states.map((status,retry)=>({status,retry,steps:[{category:"test.step",steps:[
        {category:"expect",location:{file,line:10}},{category:"expect",location:{file,line:20}},
        {category:"expect",location:{file,line:20},error:{message:"未通过"}},{category:"expect",location:{file:file+".other",line:30}}]}]}))}))});
    await r.onEnd({status:"passed"});
  `], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  const capture = new BehaviorCapture(process.cwd(), "playwright");
  child.stdio[3]!.on("data", chunk => capture.push(chunk));
  const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  assert.equal(code, 0);
  const result = capture.finish();
  assert.equal(result.complete, true);
  assert.deepEqual(result.cases.map(item => [item.name, item.state]),
    [["真实", "passed"], ["跳过", "skipped"], ["预期失败", "failed"], ["重试", "failed"]]);
  assert.deepEqual(result.cases[0]!.assertion_lines, [10]);
});
