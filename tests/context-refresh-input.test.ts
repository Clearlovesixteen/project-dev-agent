import assert from "node:assert/strict";
import test from "node:test";
import { rememberRefresh, takeRefresh } from "../src/context/refresh-input.js";
import { digest } from "../src/knowledge/document.js";
import { MAP_DIR } from "../src/understanding/contracts.js";

/** 这里只测查询向参与状态传递的证明；准入由真实 MCP、回执文件和 Git 工作树的集成用例验证。 */
test("过期上下文仅接受一次原始交付，超限、非开发查询、残缺和变更来源都不生成证明", () => {
  const query = { context_query_kind: "implementation", state: "indexed", scan_id: digest("scan"),
    project_knowledge: { state: "not_initialized" }, snapshot: { coverage: { complete: true } } };
  const files = new Map(Array.from({ length: 24 }, (_, index) => ["src/" + index + ".ts", digest("body" + index)] as const));
  const raw = JSON.stringify([...files].map(([path, sha256]) => ({ path, sha256 })));
  const chunks = new Map([[MAP_DIR + "/chunks/" + digest(raw) + ".json", raw]]);
  const result = { received: true, files: [...files].map(([path, sha256]) => ({ path, sha256, source_state: "current" })) };
  Object.assign(query, { files: result.files });
  rememberRefresh(result, query, files, chunks);
  assert.equal(takeRefresh({ ...result }), undefined);
  const proof = takeRefresh(result);
  assert.equal(proof?.sources.length, 24);
  assert.equal(proof?.delivered?.length, 24);
  assert.doesNotMatch(JSON.stringify(proof), /src\/|body/);
  assert.equal(takeRefresh(result), undefined);
  for (const extra of [{ context_query_kind: "model_details" }, { state: "needs_rescan" },
    { snapshot: { coverage: { complete: false } } }, { project_knowledge: { state: "unavailable" } }]) {
    rememberRefresh(result, { ...query, ...extra }, files, chunks);
    assert.equal(takeRefresh(result), undefined);
  }
  files.set("src/24.ts", digest("extra"));
  rememberRefresh(result, query, files, chunks);
  assert.equal(takeRefresh(result), undefined);
  files.delete("src/24.ts");
  files.set("src/0.ts", digest("changed"));
  rememberRefresh(result, query, files, chunks);
  assert.equal(takeRefresh(result), undefined);
});

test("续用目标须匹配已交付文件、当前来源和摘要，不能靠缺失状态或相同正文猜测", () => {
  const sha256 = digest("identical");
  const files = new Map([["one.js", sha256], ["two.js", sha256]]);
  const records = [...files].map(([path]) => ({ path, sha256 }));
  const raw = JSON.stringify(records);
  const chunks = new Map([[MAP_DIR + "/chunks/" + digest(raw) + ".json", raw]]);
  const original = { context_query_kind: "implementation", state: "indexed", scan_id: digest("scan"),
    project_knowledge: { state: "not_initialized" }, snapshot: { coverage: { complete: true } },
    files: records.map(item => ({ ...item, source_state: "current" })) };
  const data = { files: [records[1]] };
  rememberRefresh(data, original, files, chunks);
  const proof = takeRefresh(data);
  assert.equal(proof?.sources.length, 2);
  assert.deepEqual(proof?.delivered, [1]);
  rememberRefresh(data, { ...original, files: records }, files, chunks);
  assert.equal(takeRefresh(data), undefined);
  for (const shown of [[], [{...records[1], source_state:"changed"}], [{...records[1], sha256:digest("other")}],
    [{ path:"one.js" }], [{ path:"three.js", sha256 }]]) {
    const rejected = { files: shown };
    rememberRefresh(rejected, original, files, chunks);
    assert.equal(takeRefresh(rejected), undefined);
  }
});
