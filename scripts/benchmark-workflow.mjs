import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// 标签只用于区分报告，两版收到完全一致的请求。冷启动和进程内执行分别统计。
const [directory, label, profile = "small", scale = "normal"] = process.argv.slice(2);
if (!directory || !["baseline", "candidate"].includes(label) ||
    !["small", "packages", "history"].includes(profile) || !["normal", "smoke", "cold", "warm"].includes(scale))
  throw new Error("用法 node scripts/benchmark-workflow.mjs <已构建目录> baseline|candidate [small|packages|history] [normal|smoke|cold|warm] [--stages]");
const root = resolve(directory);
const load = name => import(pathToFileURL(join(root, "dist", name + ".js")).href);
const home = await mkdtemp(join(tmpdir(), "pda-benchmark-"));
process.env.PROJECT_DEV_TEST_ISOLATION = "1";
process.env.CODEX_HOME = home;
const light = scale === "smoke" ? 2 : 100, heavy = scale === "smoke" ? 2 : 30;

// 出错立即退出，不能把快速失败的样本统计为提速。保留计时序列便于汇总交替批次。
async function measure(count, operation, after) {
  const times = [], sizes = [];
  for (let i = 0; i <= count; i++) {
    const start = performance.now();
    const result = await operation(i);
    const elapsed = performance.now() - start;
    if (after) await after(i);
    assert.notEqual(result.outcome, "error", JSON.stringify(result.diagnostics));
    if (i) {
      times.push(Number(elapsed.toFixed(3)));
      sizes.push(Buffer.byteLength(JSON.stringify(result)));
    }
  }
  const sorted = [...times].sort((a,b) => a-b);
  const p = n => sorted[Math.ceil(n*count)-1];
  return { samples: count, failures: 0, median_ms: p(.5), p95_ms: p(.95), max_ms: p(1),
    median_bytes: sizes.sort((a,b) => a-b)[Math.ceil(count/2)-1], times_ms: times };
}

// 仅基准进程可显式启用。监听既有诊断对象的阶段切换，无需在运行包新增计时或上报。
function stageRecorder() {
  const rows = [];
  return {
    async record(index, operation) {
      const times = new Map();
      let stage = "parse", last = performance.now();
      function advance(next) {
        const now = performance.now();
        times.set(stage, (times.get(stage) ?? 0) + now - last);
        last = now;
        stage = next;
      }
      const result = await operation({
        onDiagnostic(context) {
          advance(context.stage);
          // 多次定位或校验同一阶段时累加，只返回步骤名和耗时，不记录请求内容。
          Object.defineProperty(context, "stage", { enumerable:true, configurable:true,
            get:() => stage, set:advance });
        }
      });
      advance("done");
      assert.ok(times.has("ready"), "写前检查未到达就绪阶段，不能计为有效样本");
      if (index) rows.push(times);
      return result;
    },
    summary() {
      const names = new Set(rows.flatMap(row => [...row.keys()]));
      return Object.fromEntries([...names].map(name => {
        const times = rows.filter(row => row.has(name)).map(row => +row.get(name).toFixed(3));
        const sorted = [...times].sort((a,b) => a-b);
        const p = n => sorted[Math.ceil(times.length*n)-1];
        return [name, { samples:times.length, median_ms:p(.5), p95_ms:p(.95), max_ms:p(1), times_ms:times }];
      }));
    },
  };
}

// 文件数与历史运行数互相独立。所有变更限定在全新样本里，禁用诊断发送。
async function addPackages(project) {
  for (let i = 0; i < 12; i++) {
    const dir = join(project, "packages", "ui-" + i);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({name: "ui-" + i}));
    await Promise.all(Array.from({length: 24}, (_,j) =>
      writeFile(join(dir, "view-" + j + ".ts"), "// 管理页面\nexport const page = " + j + ";\n")));
  }
  const git = args => execFileSync("git", args, {cwd:project});
  git(["add", "--", "packages"]);
  git(["-c","user.name=Benchmark","-c","user.email=bench@example.invalid","commit","-m","多包样本"]);
}

let fixture, client, server;
try {
  const [{ createGitFixture }, { withImplementationBasis }, { PluginSettings }, { RuntimeSettings },
    { handleHook }, { TaskService }, { UnderstandingService }, { bindWorktree }, {compactReview},
    {createServer}, {runValidation}] = await Promise.all(["tests/helpers/create-git-fixture", "tests/helpers/implementation-basis",
    "src/plugin-settings","src/runtime/config","src/hooks/handler","src/task-service","src/understanding/service",
    "src/git/index","src/tools/task-review","src/server","src/quality/validation-runner"].map(load));
  await new RuntimeSettings(home).configure({ apply: true, expected_revision: null, mode: "auto", diagnostics: {local:false, upload:false} });
  fixture = await createGitFixture();
  const project = fixture.path;
  if (profile === "packages") await addPackages(project);
  const binding = await bindWorktree(project), tasks = new TaskService(binding), index = new UnderstandingService(binding);
  const settings = new PluginSettings(home);
  server = createServer(path => settings.bind(path), undefined, settings);
  client = new Client({name:"workflow-bench",version:"1"});
  const [left,right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  const interaction = {session_id:"benchmark", turn_id:"benchmark-turn"};
  const hook = (extra, control) => handleHook({cwd:project, ...interaction, ...extra}, root, home, control);
  const call = async (name, args={}) => {
    const result = (await client.callTool({name, arguments:{project,interaction,...args}})).structuredContent;
    assert.ok(result && result.outcome !== "error", JSON.stringify(result));
    return result.data;
  };
  await call("project_prepare",{apply:true});
  await call("project_scan");
  const contextInput = {query:"account",paths:["src/auth.js"],view:"compact"};
  await call("project_context",contextInput);
  const opened = await call("task_open",await withImplementationBasis(project,{
    requirement:"沿用已有实现修改账户状态",acceptance_criteria:[{id:"account",description:"按现有规则检查账户状态"}]
  }));
  const {interactionStorage} = await load("src/workflow/interaction");
  const fields = {task_id:opened.id};
  await call("task_update",{...fields,expected_revision:opened.revision,change_items:[{
    id:"auth",target_path:"src/auth.js",action:"modify",requirement:"补充认证入口说明",rationale:"沿用已有认证入口",
    sources:[{kind:"code",reference:"src/auth.js"}]
  }]});
  const bash = command => ({hook_event_name:"PreToolUse",tool_name:"Bash",tool_use_id:"bench",tool_input:{command}});
  const results = {};
  if(scale !== "warm") results.cold_read = await measure(light, () => {
    const value = JSON.parse(execFileSync(process.execPath,[join(root,"plugins/project-dev-agent/runtime/hooks.mjs")],{
      input:JSON.stringify({cwd:project,...interaction,...bash("git ls-files")}),encoding:"utf8",
      env:{...process.env, HOME:home, USERPROFILE:home, CODEX_HOME:home},timeout:8000
    }));
    assert.deepEqual(value, {});
    return value;
  });
  if(scale !== "cold"){
    results.ordinary = await measure(light, () => hook({hook_event_name:"UserPromptSubmit",prompt:"解释一下已有代码"}));
    results.read = await measure(light, async () => {
      const value = await hook(bash("git ls-files"));
      assert.deepEqual(value,{});
      return value;
    });
    // 每次写前检查都配对归档，只计前置调用，避免把未结束请求堆满当成正常延迟。
    const patch = i => ({tool_name:"apply_patch",tool_use_id:"patch-"+i,
        tool_input:{patch:"*** Begin Patch\n*** Update File: src/auth.js\n@@\n+// 认证入口\n*** End Patch"}});
    const stages = process.argv.includes("--stages") ? stageRecorder() : undefined;
    results.write = await measure(light, async i => {
      const event = {...patch(i),hook_event_name:"PreToolUse"};
      const value = stages ? await stages.record(i, control => hook(event, control)) : await hook(event);
      assert.notEqual(value.hookSpecificOutput?.permissionDecision,"deny",JSON.stringify(value));
      return value;
    }, i => hook({...patch(i),hook_event_name:"PostToolUse",tool_response:"Success"}));
    if (stages) results.write_stages = stages.summary();
    results.context = await measure(heavy, () => index.context(contextInput));
    await appendFile(join(project,"src/auth.js"),"\n// 同一项账户变更的对照样本。\n");
    const validation = await runValidation(binding,opened.id,"project-tests");
    assert.equal(validation.code,"VALIDATION_PASSED", JSON.stringify(validation.data.output));
    if(profile === "history"){
      // 仅在临时基准夹具内复制一条已执行记录，测量接近上限时的读取成本，不参与真实验收。
      const {log_reference:path}=validation.data;
      const saved=JSON.parse(await readFile(path,"utf8"));
      for(let i=1;i<98;i++) {
        const id="bench-"+i;
        // 历史记录始终早于本次真实运行。相同时间会触发 ID 排序，导致不同轮次偶尔命中夹具。
        const earlier = time => new Date(Date.parse(time) - i * 1000).toISOString();
        const history = {...saved,id,started_at:earlier(saved.started_at),finished_at:earlier(saved.finished_at)};
        await writeFile(join(project,".project-dev/local/validation",opened.id,id+".json"),JSON.stringify(history));
      }
    }
    results.resume = await measure(light,async () => {
      const result=await interactionStorage.run(interaction, () => tasks.check({...fields,mode:"resume"}));
      assert.equal(result.code,"TASK_CONTINUATION_READY");
      return result;
    });
    const review=async compact=>{
      const result=await tasks.check(fields);
      assert.ok(result.data?.review_snapshot,JSON.stringify(result.diagnostics));
      assert.equal(result.data.quality.execution.state,"checked");
      // 快照与状态相同仍可能选错运行，不能把读取了错误证据的样本记入对照。
      assert.equal(result.data.quality.execution.checks[0].run_id,validation.data.id);
      return compact ? compactReview(result) : result;
    };
    results.review = await measure(heavy, () => review(false));
    results.compact = await measure(heavy, () => review(true));
  }
  console.log(JSON.stringify({label,profile,scale,node:process.version,...results}));
} finally {
  await client?.close();
  await server?.close();
  await fixture?.cleanup();
  await rm(home, { recursive:true,force:true });
}
