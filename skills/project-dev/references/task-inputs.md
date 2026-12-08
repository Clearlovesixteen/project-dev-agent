# 任务工具输入

工具包括 `project_prepare`、`task_open`、`task_update`、`task_check`、`knowledge_search` 和 `experience_propose`，具体参数以工具声明为准。以下示例展示数据形状，应按真实项目填写，不能当作业务需求清单。自然语言字段默认使用中文，标识和引用原文保持不变。

工作目录模式下，每次调用都要补充 `"project": "/absolute/current/repository"`。先用 `project_prepare` 检查状态；授权开发时传 `"apply": true`，首次及切换项目时会精确登记当前仓库并准备本地忽略规则，新版主动配置的 workspace 限制除外。返回 `state_ignored`、`worktree_clean`、`ready_to_open` 和 `active_task`。准备过程保留未提交改动；0.11 起 task_open 捕获接入内容基线，无需先提交。未解决合并冲突阻止普通任务；用户明确要求修复当前 merge 冲突时使用下述恢复任务。

延续已有需求且需要恢复任务时，用 `task_check(mode:"resume")` 核对当前工作树的任务归属和修订号。需要完整复核或获取 `review_snapshot` 时用 `mode:"review"`。没有任务返回 `NO_ACTIVE_TASK`。跨聊天不能自动接管。指定 ID 查看历史任务时仍需核对工作树与原基线。更新使用最新修订号。

MCP 创建或更新任务时可传 `response_view:"compact"`。成功后直接沿用回执中的 `id`、`revision` 和 `phase`。需要详情时按 `details_request` 读取。省略此参数或传 `"full"` 时返回原本的完整记录。

同一分支独立需求可由所属会话显式挂起旧任务：`task_update` 只传 `task_id`、`expected_revision`、`phase:"suspended"`、`suspend_reason`。恢复只传最新修订号与 `phase:"active"`，须在原分支且没有其他活跃任务；中止仍用 `aborted` 和原因。生命周期操作不能同时改业务内容，历史只追加，原基线不重写。

同一需求拆分到现有独立工作树时，通过 `requirement_group_id`、`parent_task_id` 或 `continuation_of_task_id` 关联同一需求，按实际分工填写可选 `requirement_role`（`full`、`ui`、`api`、`test`、`integration` 或 `review`）。普通任务省略分工字段。范围重叠时逐项核对两边的修改和验证；任务关闭只更新本任务状态。Git 冲突恢复仍使用独立的 `task_kind:merge_recovery`。

需求来源为追加/按 ID 修订，不需回传全部历史。`task-request` 由服务保存；完整回传相同只读引用可接受，改变原文或类型仍拒绝。引用已保存需求/纠正时可省略 quote，服务补齐原文；提供 quote 时必须精确匹配，不能用摘要冒充原话。图片可放 `.project-dev/local/requirements/` 或兼容的 `reviews/`，保留格式、边界及版本校验。

创建任务示例：

```json
{
  "requirement": "实现用户提出的需求",
  "acceptance_criteria": [
    { "id": "behavior", "description": "填写可观察、可验证的预期结果" }
  ]
}
```

### 项目实现依据

上例是需求与验收的最小形状。实际编码前，Agent 还要在同一 `task_open` 中附 `implementation_basis`，或建任务后通过 `task_update` 保存：

```json
{
  "implementation_basis": {
    "references": [{"id":"existing","path":"src/实际参考文件.ts","quote":"已读取的一行源码中的原文"}],
    "decisions": [{"id":"boundary","constraint":"本次适用的职责、复用或代码约定","implementation":"本次具体怎样实现及原因","reference_ids":["existing"],"acceptance_id":"behavior"}]
  }
}
```

MCP 会在当前工作树内核对实际原文，并计算整份文件的 SHA-256。仅当原文匹配唯一一行时才自动定位行号。多行均匹配时补 1 起算的 `line`。也可提交旧版完整引用 `{id,path,quote,line,sha256}`，显式提供的行号和哈希仍要通过服务核验。仓库外的 SDD 不能作为仓库实现依据。每条引用都须对应实际决策，决策要关联本任务已有的验收 ID。引用最多 12 条，决策最多 20 条。确实没有可参考实现时传 `references: []`，用至少 20 字的 `absence_reason` 描述实际检索范围、结果及采用该方案的原因。

若旧调用只提供 `path/reason` 或 `id/decision`，服务返回 `TASK_INPUT_INVALID` 和需要修正的字段。读取实际源码，补齐引用、约束、实现选择与验收关联后再提交。相同错误参数再次提交会收到 `TASK_INPUT_RETRY_STOPPED`。保留当前任务和已有版本，仅修改参数。遇到 `IMPLEMENTATION_REFERENCE_INVALID` 时重新核对对应文件的当前行文及指纹。

调用任务工具时选用 `response_view:"compact"`。输入或领域校验首次失败时，读取 `data.guidance_v1`，按 action 和 tool 处理当前先决条件。`reference_issues` 给出原请求中待核对的引用、字段和原因，`verified_reference_ids` 表示本次已核实的条目。失败请求整体未写入。保留完整引用和验收集合，修正后再提交。

携带项目与宿主会话身份时，结构错误回执可返回 `contract_id`。已理解该项静态说明后，同一工作树和会话的下一次任务操作可附 `guidance_contract_id`；上下文压缩或标识遗失时直接省略，服务会在下次格式失败时返回完整说明。当前失败字段、来源、任务归属和修订号仍逐次核对。关闭成功时，紧凑回执的 `closure_receipt_v1` 给出当前任务、工作树、代码快照以及实际执行的检查及运行 ID。工作树或代码变化后重新核验。

服务读取真实文件，核对哈希与指定行原文，检查验收 ID 是否存在。任务内 `implementation_bases` 是追加历史，`implementation_policy`、`timing`、记录时间与快照由服务生成，工具输入不能伪造。`before_changes` 仅表示记录时相对任务基线无改动；`after_changes` 如实表示已有改动，不证明先前读过代码。依据和理解是不同层次，真实引用不自动证明设计取舍正确。

新任务缺失依据返回 `IMPLEMENTATION_BASIS_REQUIRED`，尚未核对返回 `IMPLEMENTATION_BASIS_REVIEW_REQUIRED`。`task_check.quality.implementation` 返回引用状态、决策对应验收状态及记录时机；完整内容在 `recorded_task.implementation_bases`。依据原文若正在本次任务中修改，可回查任务 Git 基线，标为 `task_baseline`，当前实现仍需重新验收。原文不可核验或现已排除时不能认定依据有效。

改变方案时在 `task_update.implementation_basis` 追加新版本，并先把该版所有关联验收恢复为 `pending`；不能同时补依据并关闭，保存后再在当前快照上实际复核。保留旧记录、原需求与纠正，不用新方案抹掉未解决要求。最多保留10版；仅在实际选择变化时修订，不逐轮重复保存。旧任务没有策略标记时返回 `legacy`，不强制补造编码前记录；按需补录后纳入通用核对。所有字段由 Agent 自动维护，不让使用者填写。

使用返回的 `id` 和 `revision` 更新：

```json
{
  "task_id": "returned-task-id",
  "expected_revision": 0,
  "change_items": [{
    "id": "entry-point",
    "target_path": "src/entry.js",
    "action": "modify",
    "requirement": "调整此入口的行为",
    "rationale": "说明该入口为什么受到本次需求影响",
    "sources": [{ "kind": "code", "reference": "src/entry.js" }],
    "status": "pending"
  }]
}
```

来源类型为 `code/document/experience`，必须提供 `reference`，可用 `description` 补充说明。已检查项需填写 `reviewed_by` 和非空 `evidence`；证据包含 `kind: code/test/manual`、`reference`、`summary`。跳过项需填写 `reviewed_by` 和 `skip_reason`。

验收记录包含 `id`、`description`、`status: pending/checked`、`reviewed_by`、`evidence`。验证记录包含 `id`、`description`、`outcome: passed/failed/not_run`、`evidence`；已执行验证必须有证据。纠正记录包含 `id`、`description`、`rationale`、`sources`。

仅更新发生变化的集合，但每个集合必须传完整内容并保留已有 ID。通过 `task_check` 读取最新记录；`pending_acceptance` 和 `pending_items` 是未完成项的 ID。每次成功更新会返回新修订号。存储繁忙或版本冲突时，先读最新状态再决定是否重试。

提交已审查项、已执行验证或已检查验收项时，还需要顶层 `review_snapshot`：在实际审查/验证前调用 `task_check` 获取指纹，在该代码版本上核验，再用同一个指纹提交记录。服务为各项保存对应指纹；回传单项的 `review_snapshot` 不能刷新旧证据。`REVIEW_SNAPSHOT_CHANGED` 表示核验期间代码已变化，需重新检查；不要获取新指纹后直接复用旧测试结果。提交 `pending`、`not_run` 或普通纠正记录无需指纹。

`task_check.stale_evidence` 按改动项、验收项和验证项列出过期证据。已检查记录对应的代码变化后，检查返回 `REVIEW_STALE` 并阻止关闭。重新核验后，提交完整集合、新指纹和 `reviewed_ids`，例如 `"reviewed_ids": { "change_items": ["entry-point"], "validations": ["unit-tests"] }`。只列出本次实际复核的 ID；未列出的已有完成项即使随完整列表回传，也保留原指纹。已有完成项的内容变化同样需要显式复核；新完成项仍可直接带指纹保存。重复、不存在、待处理的 ID，或未同时提交对应集合，都会被拒绝。

旧版本记录可读取和中止，缺少指纹的完成记录需通过 `reviewed_ids` 显式复核才能关闭。指纹覆盖 Git 基线、有效改动和未跟踪文件，未覆盖被 Git 忽略的依赖或外部服务状态。

结束前用 `task_check` 检查任务。`structurally_reviewed` 只表示记录与文件覆盖符合结构要求，不独立验证业务正确性；完整任务位于 `recorded_task`。工作完成后用最新修订号、有效记录和 `phase: closed` 关闭。停止工作使用 `phase: aborted` 并填写 `abort_reason`。结束的任务是只读历史，后续需求可保留已有改动，从新的接入内容基线建立任务。

## 生码规则如何进入任务记录

[默认生码规则](generation-rules.md)使用现有任务字段，不增加 `design`、`component_choice` 等 MCP 参数。

| 内容 | 保存位置 | 要求 |
| --- | --- | --- |
| 本次明确需求 | `task_open.requirement`、`acceptance_criteria` | 验收描述应能观察或核对；初始要求不用伪造为纠正 |
| 模块职责、设计模式取舍、组件选型 | 对应 `change_items.rationale` 和 `sources` | 写清选择与原因，引用实际源码、组件 API 或文档；无需另造设计文件 |
| 需要验收的生码约束 | `acceptance_criteria` | 只加入适用且具体的项，例如“订单金额计算不依赖 UI 和网络请求”；不机械复制五条口号 |
| 开发中新增、修订或纠正的要求 | `corrections`，同步调整验收项与清单 | 记录实际来源与原因，不编造会话 ID；保留原记录 ID 和历史修订 |
| 代码规则的实际审查 | 对应清单项或验收项的 `evidence` | `kind: code/manual`，引用具体文件并描述已核对的行为；不能当作自动测试结果 |
| 项目验证结果 | `validations` | 实际执行后记录命令和结果，保留失败与未运行状态 |

任务的原始 `requirement` 由 `task_open` 保存，`task_update` 不接受改写它。用户改变要求时，新增带来源的纠正记录，保留验收项 ID 并修订描述，使当前验收反映新要求。受影响的旧完成项先改为 `pending`，清除旧 `reviewed_by`、`review_snapshot` 和 `evidence`，再实际核验；不要把新描述和旧通过结论一起沿用。已记录的验证若需要重跑，设为 `not_run` 并清除旧证据与指纹。更新集合仍需完整回传，保留其他条目。

下面是结构示例，路径和选择理由均须替换为本次阅读得到的真实内容：

```json
{
  "id": "amount-calculation",
  "target_path": "src/orders/calculate.ts",
  "action": "modify",
  "requirement": "支持本次订单金额规则",
  "rationale": "金额计算独立于页面交互和请求；当前只有一种算法，使用纯函数，私有舍入辅助函数共置，无需策略层；公共函数与舍入依据配套中文注释。本项不涉及组件选型。",
  "sources": [{ "kind": "code", "reference": "src/orders/existing-calculation.ts" }],
  "status": "pending"
}
```

不适用的项在相应理由中说明，不伪造“通过”证据。已有清单项经核对确实不需处理时，可用 `skipped` 并附 `reviewed_by`、`skip_reason`；验收项没有 `skipped` 状态，需求变更应保留 ID、修订当前验收描述并重新核验。恢复旧任务沿用现有字段和记录，不为补齐新规则重建任务或刷新旧指纹。

## 知识与纠正

查询形状：`{ "query": "任务关键词", "paths": ["src/entry.js"], "modules": ["module-name"], "limit": 5 }`。未知模块名省略；同时提供的范围筛选需要全部满足。结果含 ID、文件、内容哈希 `version`、来源、`effective` 和适用条件。`include_unconfirmed: true` 会返回未生效的审查线索。不完整结果带有诊断，不能当作全量知识扫描。

修改来源文件前，用 `task_update` 保存已使用的确认知识：`knowledge_versions: [{ "id": "rule-id", "version": "returned-sha256" }]`，保留已有 ID。任务记录这些历史版本；来源变化后，当前查询可能要求重新审查。

经验草稿示例：`{ "task_id": "...", "correction_id": "existing-correction-id", "title": "可复用的经验标题", "type": "change_relation", "modules": ["module-name"], "paths": ["src"], "applicable_conditions": ["具体适用情境"], "rule": "拟采用的行为规则", "review_questions": ["需要同事核实哪些问题？"] }`。类型还包括 `code_convention` 和 `business_rule`。工具复制纠正记录的原因与来源，只生成本地草稿并返回相对路径，不确认或发布规则。


## 0.8：业务验收和效果统计

`task_check.data.quality` 返回关联线索、业务场景、规则分歧和现有检查脚本。`state` 为 `not_scanned/unavailable` 时不是检查通过。`index_state: needs_rescan` 先刷新索引。场景数量有限，检查 `truncated/models_truncated`，默认最多15个关联位置和10个业务场景；通过 `project_context {model_id, rule_ids}` 分批读取规则场景，再写入当前任务验收。

适用场景的 `business_check` 原样附在现有验收项：

```json
{"id":"freeze-boundary","description":"核对冻结状态成立及不成立时的编辑行为","status":"pending","business_check":{"model_id":"orders","rule_id":"editable","rule_fingerprint":"工具返回的64位哈希","scenario_id":"工具返回的场景ID"}}
```

上例哈希和 ID 是占位说明；必须采用工具实际返回值。完成时仍需审查者、证据和当前 `review_snapshot`。规则或来源变化后显示 `stale/needs_rule_review`，场景本身消失时通过 `obsolete_acceptance_ids` 提示；复核、修订验收后才能关闭，失败返回 `BUSINESS_CHECK_STALE`。普通已完成验收不会自动算作某条业务场景已覆盖。

收尾时在原工具加 `include_evaluation: true`，读取本项目至多100条任务统计；截断明确标识。`observed` 是当前记录数、纠正条目数、待验收与当前失败验证记录数，不是实际返工工时或历史交互总次数。

明确安排同需求对照时，可在 `task_open` 附 `evaluation: {"case_id":"real-case-1","variant":"baseline","sample":"real"}`；另一条使用 `variant: assisted`。元数据创建后不可改组。只有唯一、已完成、需求及验收描述一致的真实配对才比较纠正条目差异。`sample: fixture`、无对照、口径变化、重复样本和截断结果不产生真实改善结论。日常不要求填写该字段，也不自动伪造 baseline。


## 0.8.1：请求基础设施复用检查

创建任务时，服务自动捕获 `implementation_baseline`，记录已发现的项目请求入口；该字段不接收工具输入，也不能事后改写。`task_check.quality.reuse` 比较 Git 基线与本次底层 HTTP 新用法：已有封装时，业务模块新建 axios 客户端或直接使用底层请求会返回 `PROJECT_REUSE_REQUIRED`；即使其他清单完成，也不能直接关闭。旧任务缺少快照时按基线与当前索引补查，新写的客户端不能成为既有能力。覆盖不完整时返回 `PROJECT_REUSE_CONTEXT_REQUIRED`，不能声称复用审查通过。

必要例外由 Agent 在对应 `change_items` 中附：`reuse_exception: {capability: "http", reason: "具体缺口、已查扩展及验证理由", inspected_path: "实际统一入口", source_version: "current", sha256: "实际64位哈希", line: 1, quote: "该行的实际原文"}`。上例路径和哈希是占位说明；原文必须存在、哈希一致，清单项仍需 checked、审查者、证据与当前 review_snapshot。`source_version: baseline` 用于确实需要替换旧基础设施且当前原文已修改的情况，引用任务 Git 基线。

无项目封装时允许按需建立基础能力；既有底层调用未增加、原统一入口内部维护、类型导入与注释不算新增重复。检测是静态词法线索，不能保证覆盖动态调用、所有语言和语义等价的绕过方式；例外理由仍由执行者核实，不因引用格式有效就宣称架构正确。


## 0.10：真实检查计划与执行记录

编码前或执行前保存 `validation_plan`，例如：

```json
{"validation_plan":{"checks":[{"id":"project-tests","description":"运行项目已有业务测试","command":"node","args":["--test"],"cwd":".","timeout_ms":60000,"acceptance_ids":["behavior"],"source_paths":[]}]}}
```

检查命令取自当前项目。每个计划最多 20 项，每项最多 40 个参数。常规检查省略 `timeout_ms`，默认 60000 毫秒。慢构建和端到端测试可显式设置 100 至 600000 毫秒，执行器按保存值计时。`source_paths` 填影响检查的配置或脚本文件，服务同时绑定最近的 package.json。脚本变化后重新保存计划。每个检查 ID 可修订，已有检查须保留。计划最多保存 10 版，相同版本复用已有记录。

Agent 在原终端执行当前插件 `validation run --project <绝对仓库> --task-id <ID> --check-id <ID>`。命令采用参数数组且不经过额外 shell 解释；原项目包脚本仍可执行自己的命令和副作用，运行权限来自终端，不来自 MCP。终端审批拒绝或未执行时如实保留未完成，不能换成自报通过。

执行器生成本地 `run_id`，记录计划版本、真实退出码、启动/结束时间与代码指纹、超时/取消/启动失败、有限输出和全输出哈希。终端输出最多保留16000字符；输出截断会标识。`task_check.quality.execution` 只返回状态和日志路径，不重复输出完整日志。正常退出0、计划仍有效且开始/结束/当前代码指纹一致才算通过；进程未完成时不能复用上次成功结果。每任务最多100次运行，日志只属于当前项目。

验收中的自动验证记录可附 `run_id`；不存在、失败或与当前代码不符的记录不能自报为 passed。旧的文字验证保留，不能替代新任务的真实检查计划。无生产代码变化时可不设自动计划；显式空计划须附 `not_applicable_reason`。生产HTML及未知代码类型不会因后缀未识别就默认为纯文档。手工业务验收不冒充测试。

边界：开始/结束快照不涵盖被忽略的依赖、外部服务或运行中改后恢复的瞬态；本地资料不对文件所有者提供防篡改保证。超时会终止直接进程组并在硬截止结算失败，脱离进程组的后代不能保证全部回收。旧任务没有 validation_policy 时兼容保留；采用新计划后按真实运行核验。


## 0.11：连续开发、来源与纠正

`task_open` 自动保存 `workspace_baseline`，任务增量相对接入时有效内容计算；哈希仍覆盖完整工作区。接入前每文件最多8 MiB、共64 MiB、最多2000个改动路径，超限明确失败，不留下可用的部分基线。分块资料在 `.project-dev/local/baselines/`，不保存或重放 index。旧任务继续使用原 Git 基线。

新任务保存 `scope_paths`（本需求相对路径，最多30条）、`feedback_review`、`business_assessment` 及 `requirement_sources`。以下是组合示例：

```json
{
  "scope_paths":["src/orders"],
  "business_assessment":{"state":"unchanged","reason":"本次仅调整订单列表布局，不改变状态、权限或提交规则","model_ids":[],"delta_ids":[]},
  "requirement_sources":[{"id":"prototype","kind":"unavailable","locator":"本次原型地址","reason":"当前原型无法读取，视觉对齐保留待核验"}],
  "acceptance_criteria":[{"id":"layout","description":"按参考图核对列表布局","requirement_check":{"kind":"visual","source_ids":["prototype"]}}]
}
```

来源 kind 可为 request/correction/document/image/unavailable。request 引用本任务原始要求；correction 指定 `correction_id` 与原话；document 提供本项目 path、实际 quote、可选 sha256；image 使用 `.project-dev/local/requirements/` 内真实图片及可选 sha256；unavailable 保留 locator/reason。服务保存来源版本并为本次真实复核的验收绑定 `requirement_versions`，不能由调用方刷新旧证据。默认 task-request 来源保留本轮要求；未显式分类的旧调用兼容 technical，但 Agent 必须正确分类实际业务和视觉验收。

修改来源前把相关验收重开为 pending，来源追加历史，上限100条。验收含义或类别改变时额外传 `acceptance_revision:{reason,correction_id}`，引用已保存的纠正；服务保存 `acceptance_revisions` 前后定义，最多50版。不能直接把视觉项降为技术项或沿用旧通过结论。新任务缺少业务影响评估不能关闭；changed 绑定当前有效的 model_ids/delta_ids，unknown 继续待核实。旧任务缺少新策略时明确 legacy，不补造历史。

`knowledge_search.feedback` 返回 version/items。使用相同 scope_paths 查询，`feedback_review:{version,decisions:[{id,disposition:"apply"|"not_applicable",reason,acceptance_ids}]}` 保存适用选择；apply 必须关联实际验收，修订先重开为 pending。暂无相关纠正时服务保存空版本，新纠正出现后旧版本失效。最多返回20条，截断不能当成完整复核。

正式终端工具通道：`node <当前运行文件> tools preflight` 与 `tools call --tool <工具> --project <仓库> --file <JSON>`，默认沿用原生插件配置。preflight 只证明独立STDIO可连接，host_tool_visibility 为 not_checked；不能据此宣称当前会话已加载工具。只有原本明确使用手动范围的源码模式可附 --workspace。二者复用同一 MCP 工具校验，不执行任意业务脚本。不得用临时桥或切换单仓库模式绕开个人范围。

## 合并冲突恢复

当需求本身就是解决当前 Git merge 冲突时，仍先 prepare、scan/context 和实际阅读依据，然后调用 `task_open`，添加 `task_kind: "merge_recovery"`。沿用真实 `requirement`、`acceptance_criteria`、`implementation_basis`、验证计划及宿主 `interaction`，不让用户额外填表。服务读取 HEAD、MERGE_HEAD、原冲突文件及 index stages，并保存接入内容基线；调用者不能自己声明冲突身份或扩大原冲突范围。

- 手工合并双方修改：不填写 `resolution_source`，使用原冲突文件补丁，随后 `git add -- <原冲突路径>`。
- 用户明确选择用某个提交完整替换冲突文件：填写 `resolution_source` 为实际存在的引用/提交，服务固定其 commit。允许单条 `git restore --source=<该引用或固定提交> --staged --worktree -- <原冲突路径>`。不要把“以某分支业务逻辑为主”擅自解释为整文件替换；需要组合双方内容时使用手工合并模式。来源引用移动时核对并使用保存的提交 ID，不自动切换来源。
- 不允许目录、通配符、混合 shell、reset、checkout 或任意脚本借恢复任务修改。新冲突、分支或 merge 身份改变时停止沿用旧恢复记录。恢复任务不是 merge/commit/push 的授权。
- `task_check` 在冲突未清除时会保留任务及未完成状态；可以更新 pending 清单、依据和验证计划，不能登记已通过的证据。原冲突解决并暂存后，通过当前插件的 `validation run` 执行已保存检查，实际复核后更新证据和关闭。未提交合并只报告 `resolved_uncommitted`，不说已经合并提交。
- 当前分支自己的旧任务需要保留时，可显式挂起后建立恢复任务；其他聊天任务不能自动挂起或接管。其他分支记录不变。

当前恢复入口支持普通文件的 Git merge，最多 30 个冲突文件。rebase/cherry-pick、链接或子模块冲突、超限需说明限制，不能降级为无保护的任意写入。仍要核对业务结果、锁文件与依赖清单一致性；消除冲突标记不等于验证通过。
