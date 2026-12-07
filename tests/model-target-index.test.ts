import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitFixture } from "./helpers/create-git-fixture.js";
import { bindWorktree } from "../src/git/baseline.js";
import { digest } from "../src/knowledge/document.js";
import { UnderstandingService } from "../src/understanding/service.js";
import { ProjectKnowledgeRepository } from "../src/project-knowledge/repository.js";
import { readProjectKnowledge } from "../src/project-knowledge/service.js";
import { ModuleSnapshotSchema } from "../src/project-knowledge/view-resolver.js";
import type { ObjectEnvelope } from "../src/project-knowledge/contracts.js";

test("增加 120 个无关修订后，模型详情只读取目标正文，未提交改动立即使旧依据失效", async (t) => {
  const fixture = await createGitFixture();
  t.after(fixture.cleanup);
  const binding = await bindWorktree(fixture.path),
    service = new UnderstandingService(binding);
  for (const id of ["orders", "inventory"])
    await writeFile(join(binding.root, "src", id + ".ts"), "export const " + id + " = true;\n");
  const scan = (await service.scan({})).data as { scan_id: string };
  for (const id of ["orders", "inventory"]) {
    const path = "src/" + id + ".ts",
      quote = "export const " + id + " = true;";
    const saved = await service.record({
      id,
      schema_version: 2,
      scan_id: scan.scan_id,
      expected_revision: 0,
      revision_reason: "核对真实业务依据",
      module: "src",
      title: id,
      scope: [path],
      summary: "模块业务",
      entities: [],
      flows: [],
      questions: [],
      related_paths: [path],
      relations: [],
      rules: [
        {
          id: "enabled",
          description: "当前模块启用",
          responsibility: "frontend",
          basis: "observed",
          conditions: ["加载"],
          exceptions: [],
          source_ids: ["impl"],
        },
      ],
      sources: [{ id: "impl", kind: "code", path, sha256: digest(quote + "\n"), line: 1, quote }],
    });
    assert.equal(saved.outcome, "ok");
  }
  const knowledge = await readProjectKnowledge(binding),
    repo = (await ProjectKnowledgeRepository.openExisting(binding.repo_identity))!;
  const inventory = knowledge.selected_models!.find((m) => m.model_id === "inventory")!,
    order = knowledge.selected_models!.find((m) => m.model_id === "orders")!;
  const original = ModuleSnapshotSchema.parse((await repo.readObject(inventory.snapshot_id)).content);
  let parent = inventory.snapshot_id;
  for (let batch = 0; batch < 6; batch++) {
    const objects: ObjectEnvelope[] = [];
    for (let index = 0; index < 20; index++) {
      const content = {
        ...original,
        parent_snapshot_ids: [parent],
        content: { ...(original.content as Record<string, unknown>), revision: batch * 20 + index + 2 },
      };
      parent = digest(JSON.stringify(content));
      objects.push({ schema_version: 1, object_type: "module_snapshot", object_id: parent, content });
    }
    await repo.publish({ operation_id: "inventory-" + batch, objects });
  }
  const reads: string[] = [],
    read = ProjectKnowledgeRepository.prototype.readObject;
  t.mock.method(
    ProjectKnowledgeRepository.prototype,
    "readObject",
    function (this: ProjectKnowledgeRepository, id: string) {
      reads.push(id);
      return read.call(this, id);
    },
  );
  assert.equal((await service.context({ model_id: "orders" })).outcome, "ok");
  assert.deepEqual(reads, [order.snapshot_id]);
  await writeFile(join(binding.root, "src/orders.ts"), "export const orders = false;\n");
  const changed = await readProjectKnowledge(binding, { modelId: "orders" });
  assert.equal(changed.modules?.[0]?.state, "needs_review");
  const pointer = (await repo.current())!;
  let count = 0;
  t.mock.method(ProjectKnowledgeRepository.prototype, "current", async () =>
    ++count === 1 ? pointer : { ...pointer, transaction_id: "f".repeat(64) },
  );
  const racing = await readProjectKnowledge(binding, { modelId: "orders" });
  assert.equal(racing.state, "needs_review");
  assert.equal(racing.selected_models, undefined);
});
