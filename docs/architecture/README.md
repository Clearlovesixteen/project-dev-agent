# Project Dev Agent 技术架构

[返回项目首页](../../README.md) · [实现基线 v0.18.0](https://github.com/Clearlovesixteen/project-dev-agent/tree/v0.18.0) · [测试目录](../../tests) · [版本记录](https://github.com/Clearlovesixteen/project-dev-agent/releases)

Project Dev Agent 是运行在 Codex 本机的开发辅助插件。它把一次需求关联到具体工作树、实现依据、计划修改的文件和验证结果。Codex 负责解释需求和修改源码，插件提供可追溯的项目记录，检查这些记录对当前代码是否仍然有效。

| 我正在排查 | 从这里开始 |
| --- | --- |
| 插件更新后仍加载旧代码，或没有自动参与 | [运行边界](#运行边界) · [发布与加载](#发布与加载) |
| 一份 SDD 怎样变成可核验的改动 | [一次开发请求](#一次开发请求) · [上下文与实施依据](#上下文与实施依据) |
| 另一个聊天占用任务，或只读搜索被拦 | [任务与并行开发](#任务与并行开发) · [写入判定](#写入判定) |
| 两个分支的同一条业务规则不同 | [业务模型与多工作树](#业务模型与多工作树) · [数据存储](#数据存储) |
| 测试已经通过，任务仍不能关闭 | [验证与关闭](#验证与关闭) · [故障定位](#故障定位) |
| 判断耗时发生在哪一步、哪些数据离开本机 | [诊断与数据边界](#诊断与数据边界) |
| 准备贡献代码 | [修改与测试索引](#修改与测试索引) |

## 运行边界

### 进程与依赖

```mermaid
flowchart TB
  C["Codex 宿主 · 会话与终端"]
  subgraph local["本机插件 · Node.js"]
    M["常驻 MCP 服务"]
    H["按事件启动的钩子"]
    R["按检查启动的 CLI"]
    F["项目绑定与领域校验"]
    M --> F
    H --> F
    R --> F
  end
  C <-->|"STDIO"| M
  C <-->|"事件与判定"| H
  C -->|"终端调用"| R
  R --> P["项目命令"]
  F --> W[("工作树记录")]
  F --> K[("Git 公共目录")]
  F --> U[("个人配置与诊断")]
  M -.->|"诊断"| D["Worker"]
  D --> DB[("D1")]
```

图中实线表示本地调用或数据访问，虚线表示可关闭的远程诊断。插件没有独立的生码模型。业务代码、模型快照和验收记录都在本机读写。Codex 自身如何处理会话内容由宿主决定。

| 组件 | 入口 | 执行职责 |
| --- | --- | --- |
| 开发指引 | [开发 Skill](../../skills/project-dev/SKILL.md) | 指导 Codex 何时查项目、阅读同类实现、登记范围和执行验收。指引本身不授予工具权限。 |
| MCP 服务 | [mcp.json](../../mcp.json) → [CLI](../../src/cli.ts) → [startPluginServer](../../src/server.ts) | `serve --plugin` 启动常驻进程。每次项目请求都按绝对路径绑定工作树。标准输出专用于 STDIO 协议。 |
| 原生钩子 | [事件清单](../../hooks/hooks.json) → [入口](../../src/hooks/entry.ts) → [分发](../../src/hooks/handler.ts) | 在宿主信任且匹配事件时，提供项目入口、核对受支持的修改、记录工具结果。 |
| 验证执行器 | [validation-runner.ts](../../src/quality/validation-runner.ts) | 由宿主终端启动，按已登记的检查 ID 解析命令并执行。MCP 不直接运行项目脚本。 |
| 诊断收集端 | [worker.ts](../../tools/diagnostics-collector/worker.ts) | 接收符合白名单的事件，限流、去重和定期清理。开发、验收和模型查询不依赖该服务在线。 |

### 关键设计取舍

| 选择 | 解决的问题 | 代价和约束 |
| --- | --- | --- |
| 每次请求重新绑定工作树 | 常驻服务能同时服务多个项目，切换聊天时不沿用上个仓库 | 每次要核对 Git 身份。只能在一次操作内合并探测，不能跨请求缓存写入许可。 |
| 共享不可变快照，按代码选择视图 | 并行版本可以复用共同知识，又能保留互相矛盾的实现 | 读时需要核对指纹。证据不足时只能给待复核候选。 |
| 命令执行和验收分离 | 运行项目脚本沿用宿主终端权限，审查能追溯到实际执行 | 需要保存计划、启动和结果。进程退出不代表当前改动已验收。 |
| 诊断先写本地，再异步上报 | 网络延迟不会成为写入前置条件 | 上报有延迟、容量和保留期限制。没有收到事件时不能推断未使用插件。 |

### MCP 接口

原生插件模式由 [createServer](../../src/server.ts) 注册 16 个工具。单仓库 `serve --project` 与限定目录 `serve --workspace` 共用服务实现，启动时的绑定方式和可用的配置工具不同。MCP 资源目录为空，项目资料经带范围校验的工具读取。

| 领域 | 工具 | 关键契约 |
| --- | --- | --- |
| 设置与接入 | `plugin_status`、`plugin_configure`、`project_prepare` | 核对版本、预览并按修订保存设置、登记当前仓库。 |
| 检索 | `project_scan`、`project_context`、`knowledge_search` | 更新结构索引、返回本次相关依据、查已审查知识。 |
| 开发任务 | `task_open`、`task_update`、`task_check` | 建立基线、修改任务、续作及审查。关闭由 `task_update` 完成。 |
| 业务模型 | `project_model_record`、`project_model_apply` | 维护带来源的模型，或在活跃任务通过相关复核后、关闭前应用业务变化。 |
| 历史 | `history_scan`、`history_next`、`history_record` | 定位本项目历史、分批读取、校验原话后保存候选。 |
| 纠正与经验 | `project_feedback_record`、`experience_propose` | 记录项目纠正或生成待审查草稿。草稿需另行审查才能成为共享知识。 |

[Zod 输入定义](../../src/tools/inputs.ts)负责参数结构，领域服务继续核对文件、权限、修订与证据。工具同时返回文本和结构化结果。调用方先读 `outcome`、`code` 与 `diagnostics`，再消费 `data`。`incomplete` 表示仍有缺口，不能只凭 MCP 没有报错就宣布交付成功。

## 一次开发请求

以下为新建开发任务的成功路径。以“采购申请完成后，允许手动重试同步”为例，SDD 指定了按钮条件，仍需要在当前仓库定位状态枚举、权限判断、请求封装和列表刷新入口。

```mermaid
sequenceDiagram
  participant C as Codex
  participant M as 本地 MCP
  participant H as 宿主钩子
  participant V as 原生终端
  opt 首次接入或切换项目
    C->>M: project_prepare (apply=true)
  end
  C->>M: project_context
  M-->>C: 文件、规则与待核实项
  C->>M: task_open 建立基线
  C->>M: task_update 登记范围和计划
  C->>H: 请求修改目标文件
  H-->>C: 写前核对通过
  C->>C: 修改源码
  C->>H: 通知工具返回
  C->>V: 按检查 ID 运行验证
  V-->>C: 结果与记录位置
  C->>M: task_check 复核证据
  opt 已验收的业务变化
    C->>M: project_model_apply
    M-->>C: 模型回执
  end
  C->>M: task_update 请求关闭
  M-->>C: 复核结果与任务状态
```

上述交互可以分多轮完成。原任务续作在已知任务 ID 时可直接先做 `task_check(mode:"resume")`，缺少或失效的资料再按需查询。写入被拒时先解决具体缺口。任务关闭不会执行 Git 提交、合并或发布。

### 从规格到验收

| 阶段 | 采购示例 | 可核对的记录 |
| --- | --- | --- |
| 输入 | SDD 规定哪些同步状态能重试。只有 PRD 时，先核实缺失的接口契约。 | [spec_input](../../src/requirements/spec-input.ts) 用 `request / prd / sdd / combined` 标注输入类型，`source_ids` 必须关联已登记的来源。 |
| 依据 | 查现有操作列、权限组件、服务层和状态字典，读实际调用点。 | [implementation_basis](../../src/quality/implementation-basis.ts) 将代码引用与实现决策绑定到验收项。查到文件不代表已经采用。 |
| 范围 | 修改操作列和服务适配层，关联核对共用列表刷新逻辑。 | [change_items](../../src/domain/task.ts) 用 `modify` 声明修改，`verify` 仅表示需要核对。 |
| 业务变化 | 记录允许重试、已同步不可重试，以及保持原有权限限制等场景。 | [业务计划策略](../../src/quality/business-plan-policy.ts) 判断是否需编码前的计划。计划、增量草案和已观察规则分开保存。 |
| 交付 | 校验允许和禁止两类状态、调用次数及完成后刷新。 | [验收覆盖](../../src/quality/acceptance-coverage.ts) 按验收 ID 关联来源、运行记录和证据缺口。仅能覆盖已登记的要求。 |

## 上下文与实施依据

1. **接入。** `project_prepare(apply:true)` 通过 [PluginSettings](../../src/plugin-settings.ts) 核验并登记工作树，[prepareProject](../../src/personal-setup.ts) 处理本地记录和 Git 本地忽略项，按需迁移旧模型并恢复未完成的回写。省略 `apply` 时仅预览。默认按仓库登记，显式限定的 workspace 保持原边界。准备阶段只查看已有索引和历史进度。
2. **建立索引。** 索引缺失或相关来源失效时调用 `project_scan`。[扫描器](../../src/understanding/scan.ts) 从 Git 已跟踪及未忽略的未跟踪文件中筛选，排除敏感、生成、已删除或不支持的条目。上限为 10,000 个文件、总计 80 MB、单文件 512,000 字节。覆盖不完整时须保留缺口。
3. **按任务检索。** [provideContext](../../src/context/provider.ts) 读取当前项目模型视图，并行查询结构上下文和范围内的知识。结合[词法与标识符检索](../../src/understanding/retrieval.ts)、导入关系和符号定位选择相关文件。`view:"compact"` 限制返回内容，`feature_map:true` 可补充入口、条件、操作、结果和测试线索。
4. **读取与决策。** Codex 阅读命中的实现及使用方。组件先查项目使用的组件库，再查仓库内的公共组件，确认无法满足需求后才设计新实现。请求、权限、缓存、表单和错误处理同样先查现有封装。模型建议、历史偏好均需对照当前代码。
5. **留下交付凭据。** [上下文回执](../../src/context/receipts.ts) 与[参与记录](../../src/workflow/participation.ts)关联真实项目、会话、执行者、轮次和已交付内容。后续写入核对这些记录。仅看到会话入口、工具名称或旧任务，不能证明本轮已经拿到实施依据。

历史处理走[独立的批次流程](../../src/history/service.ts)。Codex 从可归属该项目的本机历史中提取候选，插件核验原文和来源。即时纠正走[反馈服务](../../src/feedback/service.ts)。历史候选、当前任务决定与团队审查过的规则分开管理。

## 任务与并行开发

### 四种标识解决四个问题

| 标识 | 解决的问题 | 变化后如何处理 |
| --- | --- | --- |
| Git 公共目录与真实工作树根 | 是哪个仓库、哪份检出代码 | [工作树探测](../../src/git/worktree-probe.ts) 优先合并 Git 查询。输出有歧义时退回分步核对。关联工作树还要验证 Git 的双向登记。 |
| `requirement_group_id` | 两个任务是否交付同一需求 | [需求组](../../src/coordination/requirement-groups.ts) 接受显式组、父任务或续作关系，只有唯一的来源证据命中时才自动关联。分支名相似不足以认领。 |
| `task_id`、分支与 `owner` | 哪个任务、哪个会话和执行者负责 | 在同一工作树的同一分支上最多一个活跃任务。切换分支保留原任务，换聊天不自动取得所有权。 |
| `expected_revision` 与 `review_snapshot` | 任务记录和受审代码是否仍为读到的版本 | 修订号保护并发更新，审查快照绑定代码内容。两者需分别核对。 |

```mermaid
stateDiagram-v2
  [*] --> active : task_open
  active --> suspended : 显式挂起
  suspended --> active : 核对基线后恢复
  active --> closed : 通过关闭复核
  active --> aborted : 明确终止并记录原因
  suspended --> aborted : 明确终止并记录原因
  closed --> [*]
  aborted --> [*]
```

- **同一会话接着做。** `task_check(mode:"resume")` 校验归属与基线，返回当前范围和修订，不签发审查快照。已挂起的任务返回 `TASK_INACTIVE`。挂起与恢复走 `task_update` 的生命周期更新。
- **同一会话分派子任务。** [执行者身份](../../src/workflow/interaction.ts)区分主会话和协作者。协作者需独立取得上下文并确认本轮参与，只能修改普通主任务已登记的路径。范围调整、验证和生命周期由主会话处理。
- **同一需求拆成 UI 和 API。** 两个工作树可共用需求组，分别登记 `requirement_role`、`scope_paths`、任务基线与验收。另一棵树的验证结果不能替本树通过验收。
- **另一个聊天接续。** 先核对原任务。需要独立续接时，在满足归属与工作树约束的前提下，通过 `continuation_of_task_id` 建立有来源的新任务。保留原记录，不自动创建工作树、取消原任务或移动未提交代码。
- **不同需求修改同一模块。** 各自维护任务。不同工作树的活跃任务范围重叠时提供相关任务与复核提示，开发者决定集成顺序。需求组不执行 Git 合并，也不锁住整个仓库。

[TaskService](../../src/task-service.ts) 处理生命周期和领域检查，[TaskStore](../../src/storage/task-store.ts) 负责落盘与并发保护。核实真实目录、公共 Git 目录和分支之后，[基线校验](../../src/git/baseline.ts) 在 HEAD 不变时省去祖先查询，前移时核对原基线仍可达。初始已有改动由[工作区基线](../../src/git/workspace-baseline.ts)记录，审查时区分任务前后的差异。无提交仓库以初始工作区为基准，第一次提交不会重置任务起点。

## 写入判定

### 钩子实际执行的工作

| 事件 | 宿主上限 | 处理方式 |
| --- | ---: | --- |
| `SessionStart` | 3 秒 | 在适用的自动模式提供轻量入口。摘要未就绪时可只保留入口。 |
| `UserPromptSubmit` | 3 秒 | [独立脚本](../../hooks/prompt.mjs) 消费标准输入并返回 `{}`，不加载项目运行时，也不逐条分析提示。 |
| `PreToolUse` | 8 秒 | 对本插件 MCP 补充并核验宿主身份。对匹配的终端和编辑工具执行分类及必要的写前检查。 |
| `PostToolUse` | 3 秒 | 关联支持的终端或编辑工具返回，更新在途记录。工具成功仍需核对实际差异。 |
| `Stop` | 8 秒，异步 | 提醒未验收事项并在本地收尾。不会代替关闭任务，也不等待网络上传。 |

[运行模式](../../src/runtime/project-mode.ts)允许按仓库覆盖全局设置，同一 clone 的关联工作树共用覆盖值。`auto` 参与受支持的原生写入检查。`observe` 仅观察有限事件，`manual` 保留显式调用。显式使用项目工具时仍须核对命令参数和操作范围。未被宿主匹配的工具、未信任的钩子和外部编辑器都在钩子覆盖范围之外。

### 普通写入路径

以下只画已信任的 `auto` 钩子在范围内仓库的判定。已登记的验证命令、首次提交、合并恢复和受限辅助修复另有专门检查。

```mermaid
flowchart TD
  A["匹配到工具调用"] --> B{"调用类型"}
  B -->|"本插件 MCP"| C["核验会话身份并交给领域服务"]
  B -->|"确认只读"| D["直接读取"]
  B -->|"可能写入"| E{"目标与归属可核实？"}
  E -->|"否"| X["拒绝本次修改并给出下一步"]
  E -->|"是"| F{"上下文与本轮任务有效？"}
  F -->|"否"| X
  F -->|"是"| G{"基线、依据、计划与范围通过？"}
  G -->|"否"| X
  G -->|"是"| I["复核并登记在途操作"]
  I --> J["宿主执行工具"]
  J --> K["关联工具结果，等待差异审查"]
```

1. [分类器](../../src/hooks/tool-policy.ts)与 [shell 规则](../../src/hooks/shell-policy.ts)逐段检查静态命令。`rg -n "loadData|invoke" src` 中的竖线属于正则参数。若把结果重定向到文件，就有写入副作用。不能凭命令前缀让整条指令免检。
2. [目标解析](../../src/hooks/write-targets.ts)根据工具目录和文件所属 Git 根定位目标。含多个仓库、混合工作树或无法静态确定写入目标时，不猜测路径。只读查询不接管另一个会话的活跃任务。
3. [写前检查](../../src/hooks/write-gate.ts)核对任务归属、当前轮次、上下文、Git 基线和实现引用。适用时还要满足业务计划。普通写入目标必须属于 `modify` 清单，`verify` 不能授予修改权。
4. 允许前在锁内重新核对参与记录，按工具调用标识登记在途操作。[observeWriteResult](../../src/hooks/write-gate.ts)与写入记录共同用于后续核对。明确失败释放在途名额并保留待查信息。迟到或重复结果不能记成新任务的成功证据。
5. [重复受阻处理](../../src/hooks/guard-progress.ts)在同一轮中从首次受阻起的 5 分钟内累计记录。操作和判定条件均相同时，第二次给替代步骤，第三次提示停止原样重试。重复次数不降低检查要求。

### 过期上下文怎样复用

正常的写入仍核对当前任务和范围。超过 30 分钟的上下文仅在以下条件满足时，才由 [refreshForWrite](../../src/context/refresh.ts) 为**这一次**写入复核。

- 原回执不超过 24 小时，原会话与执行者仍拥有同一活跃任务，当前轮次已确认，目标都在实际交付证明内。
- 当前操作不处于合并恢复或辅助修复流程。回执、完整索引、HEAD、配置及本地和共享模型指纹均可核实。
- 分批读取原有来源，每批最多 4 项。任一来源有变化、证据缺失或无法读取，都回到精确的 `project_context` 查询。只有结构索引失效才需要重扫。

成功复核不延长原回执。Git 探测也只在一次操作内复用，下一次调用仍需确认当前工作树。这样可以减少重复读盘，同时保留切分支、改源码和并发更新后的复核。

### 两条特殊恢复路径

| 场景 | 前置条件及允许范围 | 不会自动执行的操作 |
| --- | --- | --- |
| [无 HEAD 的新仓库](../../src/hooks/bootstrap-gate.ts) | 无活动任务且无未合并索引时，仅放行能识别的初始暂存和提交形式。普通开发也可从初始工作区基线起步。 | 不代用户初始化提交，不放开任意 Git 写操作。 |
| [已有 Git merge 冲突](../../src/hooks/merge-recovery-gate.ts) | 明确要求处理合并冲突时，`task_open(task_kind:"merge_recovery")` 固定原冲突集合。只处理支持的普通文件，允许约束内的补丁、明确路径的暂存和已指定固定来源的整文件恢复。 | 不自动选边、提交或扩展到新路径。rebase、cherry-pick、链接、子模块不走此路径。 |

冲突清除后再执行计划检查。关闭恢复任务前，[Git 恢复校验](../../src/git/merge-recovery.ts)还要核对暂存状态、冲突标记及显式指定的来源。若任务本身的归属不合法，冲突恢复不会绕过归属检查。

## 业务模型与多工作树

**共享的是一份项目模型库。一次读取选出的是当前工作树适用的模块版本。** 同一模块可以保留多份不可变快照，旧工作树再次打开时按它实际检出的源码重新判定。环境分支名、记录时间和 Git 合并动作都不能决定哪份规则生效。

```mermaid
flowchart TB
  A["工作树 A · UI 实现"] --> FA["A 的源码与配置指纹"]
  B["工作树 B · 接口实现"] --> FB["B 的源码与配置指纹"]
  FA --> VA["按 A 的证据匹配"]
  FB --> VB["按 B 的证据匹配"]
  K[("Git 公共目录中的模型快照与父链")] --> VA
  K --> VB
  VA --> RA["A 的模块视图"]
  VB --> RB["B 的模块视图"]
  RA -.->|"显式复核与发布"| K
  RB -.->|"显式复核与发布"| K
```

### 模型数据契约

[模型正文](../../src/understanding/model-contracts.ts)描述业务，[快照外层](../../src/project-knowledge/view-resolver.ts)描述适用条件及来源，[项目事务](../../src/project-knowledge/contracts.ts)决定哪些对象对读者可见。正文 v2 支持规则和关联，v3 增加可选的结构化条件、场景与代码绑定。旧 v1 保留读取兼容。

| 字段 | 用途 |
| --- | --- |
| `id`、`module`、`title`、`summary` | 稳定的模型 ID、模块、标题和摘要。快照外层用 `model_id` 标识模型。 |
| `scope`、`related_paths`、`questions` | 模块覆盖范围、需要联动核对的路径、尚未确认的业务问题。它们不会自动加入本次写入清单。 |
| `entities`、`flows` | 记录业务对象、含义、别名和来源，以及流程名称和有序步骤。 |
| `rules[]` | 每条规则有独立 ID、描述、负责端、依据性质 `basis`、条件、例外和 `source_ids`。可用 `assertion` 表达对象、属性和值。 |
| `rules[].semantics` | [结构化语义](../../src/understanding/semantic-contracts.ts)用 `subject / action / when / expected` 表达行为，`preserves` 描述必须保留的约束，`cases` 记录事实和允许、拒绝或未知结果。 |
| `rules[].bindings` | 关联路径和符号，标明入口、实施点、使用方、契约、复用点或测试。保存后的解析状态区分已定位、计划中、歧义、缺失和不支持。 |
| `sources[]` | 代码与文档依据由相对路径、行号、原文和哈希定位。任务依据绑定已登记的任务、纠正或需求资料。 |
| `relations[]` | 用 `enforced_by / used_by / depends_on` 关联规则、目标路径、理由和证据，可进一步限定目标模型、实体或规则。 |
| `revision`、`scan_id`、`revision_reason`、`recorded_at` | 记录本地修订、结构索引、改动理由和时间。条目另存证据版本，防止重扫把所有规则一起标为已复核。 |
| `content`、`parent_snapshot_ids` | 快照承载的模型正文及显式父快照，保留分叉和复核后的来源链。 |
| `source_fingerprints`、`dependency_fingerprints`、`configuration_fingerprints` | 分别核对实现文件、关联依赖和项目配置。即使 HEAD 相同，未提交改动也可能让旧规则失效。 |
| `provenance`、`trust` | 前者记录产生快照的仓库、工作树、HEAD、源码状态和时间。后者记录证据复核状态、原因及可用的验证凭据。 |

### 读取时分三层判断

| 判断 | 取值与含义 |
| --- | --- |
| 规则表达的是什么 | `observed` 描述已观察行为，`intended` 表示目标行为，`inferred` 表示推断。提交需求不自动改变现状。 |
| 快照是否适合当前代码 | `matched` 表示可以选出适用快照。`needs_review` 要求复核，`ambiguous` 有未解决的候选歧义，`partial` 表示证据覆盖不全。后三者均不能当作确定的当前规则。 |
| 证据是否经过复核 | [可信度契约](../../src/project-knowledge/model-trust.ts)区分 `candidate / verified / stale / conflict / rejected`。缺少该字段的旧快照按候选处理。即使曾经通过验证，当前源码也必须匹配。 |

[readProjectKnowledge](../../src/project-knowledge/service.ts) 在事务视图内读取对象，按需定位模块、关系和冲突候选。[视图解析器](../../src/project-knowledge/view-resolver.ts)比较指纹和显式父链，读取结束再核对当前事务。[条目视图](../../src/understanding/model-view.ts)继续核对来源、目标规则、实体和符号。核验确保引用可追溯，仍需开发者判断规则语义是否正确。

### 更新与冲突

1. **建立或修订。** `project_model_record` 核对 `scan_id`、`expected_revision` 和来源。已有 v2 或 v3 模型必须按稳定 ID 提交 `patch`。只把显式重新提交的规则和关系视为已复核。普通修订建议传回 `knowledge_view_token` 来核对项目视图。指定 `base_snapshot_id` 时必须提供该令牌。
2. **随需求实施。** 首次修改实现前登记业务变化草案，关联仍待验收的场景和验收项，保存适用的业务计划。实现后在当前快照完成场景验收和真实检查，任务仍为 `active` 时执行 `project_model_apply`。[应用逻辑](../../src/quality/business-deltas.ts)核对真实检查和当前源码，借助日志恢复中断的写入。模型快照和应用回执在同一共享事务中发布。
3. **发布与读取。** [共享仓库](../../src/project-knowledge/repository.ts)写不可变对象、事务及操作标记，最后切换 `CURRENT.json`。相同操作重试可识别先前结果。`CURRENT` 是事务指针，同一事务可以包含多个模块的多个快照。
4. **关闭后确认。** [模型验证](../../src/project-knowledge/model-verification.ts)在关闭前登记待办，保存任务后再完成验证。仅当当前审查快照、规则覆盖、源码匹配和来源链满足要求时才发布 `verified` 子快照。未完成的待办可在项目准备或查询已关闭任务时恢复。

**两棵树改了同一条规则时会怎样？** 假设共同版本允许“未同步”重试。A 增加“失败”可重试，B 增加“申请已完成”前提。两棵树各自保留证据。合并后的代码可能同时包含两项变化，也可能只保留一项。插件不会按保存时间选择，也不会自行推导两个条件应该怎样组合。

在合并后的工作树查询模块。唯一匹配后仍须检查可信度和逐条证据。候选只提供线索，已降级、有冲突或被拒绝的快照不作为当前正文。出现歧义时，复核实际代码和验收场景，用 `base_snapshot_id` 指定基础，用 `reviewed_snapshot_ids` 标明复核过的其他来源。[三方合并](../../src/understanding/model-merge.ts)寻找唯一最近共同祖先，按 ID 处理独立变化。同一条目有分歧时需显式解决，随后重新核验来源。整个流程不调用 `git merge`，也不监听 `test / pre / master` 等分支名。

## 验证与关闭

### 检查如何执行

```mermaid
sequenceDiagram
  participant C as Codex
  participant M as MCP
  participant R as 验证执行器
  participant T as 项目命令
  participant S as 工作树记录
  C->>M: task_update 保存 validation_plan
  M->>S: 记录单项定义和验收绑定
  C->>R: validation run 指定任务和检查 ID
  R->>S: 短锁内核对既有启动记录
  alt 同一检查或资源被占用
    R-->>C: VALIDATION_IN_PROGRESS
  else 可以启动
    R->>S: 登记启动后释放短锁
    R->>T: 按已解析的计划执行
    T-->>R: 退出状态与输出
    R->>S: 复核代码和计划，保存运行结果
    C->>M: task_check 完整审查
    M->>S: 对照当前快照与验收证据
    M-->>C: 证据覆盖、缺口和快照
  end
```

[计划解析](../../src/quality/validation-plan.ts)记录工作目录、实际脚本、检查定义和关联验收。[启动检查](../../src/quality/validation-admission.ts)只在同一任务的登记阶段持锁。相同检查 ID 或声明了相同 `exclusive_resources` 的检查会返回在运行状态，不自动排队。其余检查可以并行。该机制不提供跨任务或跨机器的资源锁。

下面展示宿主可识别的调用形式。先将两个路径、任务 ID、检查 ID 换成实际值，在目标工作树单独运行。写前检查按[静态参数](../../src/hooks/merge-recovery-gate.ts)匹配，不能依赖 shell 变量展开或拼接其他命令。执行器按计划解析参数，通过 `spawn` 启动子进程，禁用隐式 shell。运行项目脚本仍受终端权限和项目脚本自身行为约束。

```sh
node '/opt/project-dev-agent/runtime/cli.mjs' validation run --project '/work/shop' --task-id 11111111-1111-4111-8111-111111111111 --check-id project-tests
```

### 哪些结果可以继续使用

| 运行期间发生的事 | 审查行为 |
| --- | --- |
| A 在运行，新增独立检查 B | 只要 A 的执行定义、关联验收与代码依据仍等价，A 的结果可以保留。B 要有自己的执行记录。 |
| 同一命令所引用的脚本或验收定义变化 | 重新解析运行依据。名称相同不代表检查仍等价，受影响的项目需要重跑。 |
| 只补充业务绑定 | 在满足等价条件时可沿用已有命令结果。新增的业务场景证据仍要单独核对。 |
| 检查期间源码变化 | [结束复核](../../src/quality/validation-freshness.ts)重新检查基线、快照、任务和单项计划。过期的成功结果不能用于关闭。若同时执行失败，保留执行失败及过期原因。 |
| 仅不相关文件变化 | 只有[限定的 Node 单文件语法检查](../../src/quality/validation-scope.ts)可按已核实输入缩小复核范围。普通项目脚本、构建、严格验收和行为检查仍依赖完整快照。 |

[审查快照](../../src/git/review-snapshot.ts)按内容核对 Git 差异、未跟踪文件和接入基线，最多处理 10,000 个文件和 128 MiB。它不能反映外部服务状态或两次采样之间已经恢复的瞬时改动。[运行记录](../../src/quality/validation-store.ts)保留启动事实、起止快照、退出状态和有界输出。详细的变化路径只在本地显示。

### 关闭是独立的写操作

完整 `task_check` 提供 `review_snapshot` 和验收缺口。对更新后仍为 `active` 的任务，`task_update` 可用 `review_after_update:true` 一并获取审查结果。保存成功后还需独立判断 `review`。请求 `phase:"closed"` 时，[任务服务](../../src/task-service.ts)再核对修订、快照、未审查改动、实施依据、复用决定、需求和反馈、[验证结果](../../src/quality/validation-review.ts)及适用的模型回执。保存前还会在短锁内复核运行记录清单。检查通过与任务已关闭是两个可单独查询的事实。

以下三项在 `.project-dev/project.yaml` 的 `assistance` 下按需启用，默认关闭。

| 开关 | 作用及限制 |
| --- | --- |
| [strict_acceptance](../../src/quality/strict-acceptance.ts) | 在开任务时固定要求的命令、命名测试或人工证据。后来关闭开关不会撤销已承诺的证据。 |
| [guided_repair](../../src/repair/service.ts) | 仅在可信自动钩子和主会话下，对两次可复现的同一 Node 断言失败，尝试已授权、唯一定位的单行替换。每任务最多两次，缺少有效回执时停止。 |
| [independent_review](../../src/review/counterexamples.ts) | 显式请求后在受限子进程中检查固定规则。无法隔离时标为自审。不会启动第二个模型或直接写入业务知识。 |

## 数据存储

开发任务和业务模型使用本地文件。下表中的 `$CODEX_HOME` 默认为 `~/.codex`。Git 公共目录以 `git rev-parse --git-common-dir` 的结果为准，不能把关联工作树中的 `.git` 文件当作目录。

| 位置 | 内容 | 共享范围 |
| --- | --- | --- |
| `$CODEX_HOME/project-dev-agent/settings.json` | 仓库接入记录或用户选择的工作目录范围 | 当前 Codex 用户 |
| 同目录的 `runtime.json`、`project-modes.json` | 全局运行方式、诊断选择，以及单独的仓库模式覆盖 | 仓库覆盖按 Git 公共目录身份计算，独立 clone 不继承该覆盖 |
| 同目录的 `contexts/`、`participation/` | 已交付的上下文与会话参与记录 | 读取时核对项目、会话与执行者 |
| 同目录的 `telemetry/` | 诊断身份、本地明细、小时计数、上传游标及回执 | 本机，符合上报条件的事件可离开本机 |
| `<工作树>/.project-dev/local/` | `tasks/`、`baselines/`、`requirements/`、`validation-plans/`、`validation/` 等 | 当前工作树，和其他工作树的执行结果隔离 |
| 同目录的 `understanding/`、`history/`、`feedback/`、`proposals/` | 结构索引、模型本地修订、历史候选、纠正和经验草稿 | 工作树本地，不作为团队正式知识自动提交 |
| `<Git 公共目录>/project-dev-agent/` | `identity.json`、`objects/`、`transactions/`、`operations/`、`CURRENT.json` | 同一 clone 的工作树共享 |
| 公共目录插件下的 `requirement-groups/`、`model-writeback/` | 需求组成员及范围、关闭后的模型验证待办与凭据 | 跨关联工作树协调 |
| `<工作树>/.project-dev/project.yaml`、`team-rules.json`、`knowledge/` | 可选配置、团队规则项目标识与默认共享知识目录 | 纳入业务仓库版本控制后可跨 clone 传递 |

**并发写入。** [文件访问层](../../src/storage/project-files.ts)核对范围、路径和文件类型。[文件锁](../../src/storage/file-lock.ts)保护短暂的修改阶段。任务按修订号校验，模型库按事务和操作标识识别冲突与重试。两类存储之间没有覆盖所有步骤的数据库事务，回写中断依靠记录和复核恢复。仍有仅存在本地的待办时，保留原工作树。

**跨 clone 共享。** 维护者显式启用团队规则，选择唯一匹配模型中有代码证据的 `observed` 规则，使用[导出工具](../../src/knowledge/team-rule-export.ts)生成本地草稿。通过[知识审查](../../src/knowledge/review.ts)复核后，将共享规则和项目标识纳入正常 Git 审查。其他 clone 重新核对各自的源码。完整操作见[团队规则导出](../../README.md#与其他-clone-共享已审核的业务规则)。

## 诊断与数据边界

诊断用于定位插件自身的问题，例如查询慢在检索还是 Git 基线、哪一步令验证过期、一次拒绝后是否恢复。判断业务交付是否正确仍需查看任务验收和项目测试。

```mermaid
flowchart TB
  A["MCP 工具、钩子、验证执行器"] --> B["按白名单生成本地事件"]
  B --> C[("每日明细与优先记录")]
  B --> H[("按小时汇总")]
  C --> U["常驻 MCP 后台发送器"]
  H -->|"小时封存后"| U
  U --> G{"上传已启用且周期匹配？"}
  G -->|"否"| X["不发送"]
  G -->|"是"| W["Worker 验证批次、限流"]
  W -->|"合法事件"| D[("D1 去重写入")]
  D --> R["核对回执后推进游标"]
  W -.->|"暂时失败"| P["保留未确认页并退避"]
```

### 本机采集

- [工具观测](../../src/observability/mcp.ts)与[写入器](../../src/observability/writer.ts)记录受控字段。[分阶段计时](../../src/observability/timings.ts)通过 `AsyncLocalStorage` 隔离并行请求。`timings_ms` 可用于定位索引、来源、候选、基线、快照、执行、业务和质量检查等阶段。阶段可能重叠或嵌套，各阶段耗时不能相加作为总耗时。
- [诊断契约](../../src/observability/diagnostic-context.ts)使用固定类别记录 `stale_reason`、`stale_stage`、`guard_progress`、`context_refresh` 等。工具、命令类型和结果可统计，未观测的字段保持未知。拒绝数包含正确的保护行为，不能当作误拦截数。
- [每日明细](../../src/observability/daily-events.ts)按 UTC 日期追加，常规记录 768 KiB，另留 256 KiB 给错误、拒绝和部分未完成事件。[小时汇总](../../src/observability/hourly-metrics.ts)单独计数，每小时最多 320 个分类单元、32 KiB，封存后通过 `report.generated` 发送。明细用于追踪具体问题，汇总用于看分布，两者不能累加。
- 默认首次运行时[初始化上报](../../src/runtime/diagnostics-bootstrap.ts)，既有关闭选择保留。在 Codex 输入 `$project-dev-setup 关闭远程诊断上报` 可关闭远程发送。本地记录和远程发送是两个设置。[测试隔离](../../src/observability/test-isolation.ts)阻止测试进程使用正式上报路径。

### 传输和接收

1. 插件模式的常驻 MCP 负责[调度](../../src/observability/upload-scheduler.ts)。同进程写入合并唤醒，空闲时约每 30 秒检查其他进程留下的事件。进程退出后，未确认的事件等待后续运行。钩子不直接连接 Cloudflare。
2. [上传器](../../src/observability/uploader.ts)默认每轮 4 秒，最多 4 页，每页最多 50 条。发送前重查开关与上传周期 `upload_epoch`。关闭后重新开启不会补传旧周期的事件。已确认的页保留进度，未确认页退避重试。
3. [发送协议](../../src/observability/send-page.ts)对带扩展字段的批次优先使用 v2，逐条核对接收和拒绝索引。旧 v2 收集端对新增字段返回 `EVENT_SCHEMA` 时，仅移除本版新增的上下文字段，重试相应条目。v2 端点返回 404 或 405 时才兼容回退到 v1。认证失败、限流和服务异常均不会触发协议降级。
4. [Worker](../../tools/diagnostics-collector/worker.ts)检查写入凭据、请求类型、限流、批次摘要与事件结构。D1 用 `(install_id, event_id)` 去重，批次写入成功后才确认已接收项。服务端按接收时间定期清理超过 30 天的数据，本地按日期清理。生产配置和数据库访问权限留在维护者环境。
5. 上报允许插件版本、固定原因码、阶段耗时、分类计数和用于关联事件的标识。项目、任务与会话标识使用本次安装的本地密钥计算 HMAC 后用于关联。不上报源码、PRD、SDD、聊天正文、原始命令、原始错误正文和真实路径。安装 ID 可关联同一安装的多次事件，不能据此认证个人身份。

## 发布与加载

```mermaid
flowchart LR
  A["源码和清单"] -->|"build:plugin"| B["发布目录"]
  B -->|"安装或升级"| C["Codex 插件缓存"]
  C -->|"新进程校验"| D["运行时缓存"]
```

- [插件源索引](../../.agents/plugins/marketplace.json)指向 [plugins/project-dev-agent](../../plugins/project-dev-agent)。[打包脚本](../../scripts/build-plugin.mjs)从根清单和源码生成 `.codex-plugin/plugin.json`、`mcp.json`、钩子、技能、运行归档与 `build-info.json`。修改发布目录会在下次构建时被覆盖。
- [运行加载器](../../scripts/plugin-runtime-loader.mjs)按版本和归档摘要定位 `$CODEX_HOME/cache/project-dev-agent/runtime/` 下的缓存，校验并按需恢复运行文件。这个缓存与 Codex 维护的已安装插件目录不同。
- [版本回执](../../src/runtime/version-receipt.ts)区分进程已加载的 `loaded_version`、启动目录的 `package_version` 和调用方根据安装记录传入的 `expected_version`。仅凭旧进程和旧目录相符无法发现并存的新版本。升级不会热替换当前 MCP 进程。新建会话后，再分别确认运行版本和宿主钩子信任状态。
- [诊断收集端构建](../../tools/diagnostics-collector/build.mjs)单独生成 Worker。修改上报字段时要同时核对客户端、接收白名单和旧客户端兼容性。插件源更新不会触发 Cloudflare 自动部署。

## 故障定位

| 可观测现象或返回码 | 优先核对 | 下一步 |
| --- | --- | --- |
| `PLUGIN_RELOAD_REQUIRED` | 安装记录和当前进程是否是同一版本 | 新建会话或重启宿主，按安装版本重新查询 `plugin_status`。不要手改旧缓存。 |
| `TASK_SESSION_MISMATCH` | 当前工作树、分支、会话和原任务归属 | 只读分析可继续。写入前由原会话处理任务或建立合法续作关系。 |
| `WRITE_TARGET_UNKNOWN` | 动态变量、重定向、跨目录工具调用 | 使用明确目标的标准补丁，或用精确静态参数执行已登记检查。 |
| `CONTEXT_QUERY_REQUIRED` | 当前代码、回执、轮次和模型视图 | 重新查询相关路径与依据，确有索引问题时再扫描。 |
| `WRITE_SCOPE_REQUIRED` | 实际写入路径是否在 `modify` 清单内 | 先确认是否属于这次需求。只有合理关联的文件才补充来源和范围。 |
| `BUSINESS_PLAN_LATE` | 已有实现却没有首次计划 | 普通计划不能倒填。符合条件的旧任务按[事后复核](../../src/quality/business-plan-recovery.ts)单独提交当前快照及真实命名测试，保留原基线。 |
| `VALIDATION_IN_PROGRESS` | 同检查或相同资源是否仍在运行 | 查看原运行状态，等待结束或运行无冲突的检查。 |
| `VALIDATION_STALE` | `stale_stage`、`stale_reason` 和本地变化路径 | 核对变更的是代码、任务还是计划。修复原因后只重跑受影响的检查。 |
| 收集端没有新数据 | 本地采集、上报开关、MCP 是否存活、上传游标、重试时间 | 分开检查本地是否产生事件、是否属于当前上传周期、是否得到有效回执。无需修改业务任务。 |

## 修改与测试索引

下列用例覆盖各模块边界。修改契约时应同步检查调用方、持久化兼容和失败路径。测试通过证明相应样例成立，不能替代真实项目中的业务验收。

| 修改点 | 对应测试 |
| --- | --- |
| 安装、更新及兼容性 | [打包](../../tests/plugin-package.integration.test.ts) · [缓存恢复](../../tests/plugin-runtime-loader.test.ts) · [升级](../../tests/published-upgrade.integration.test.ts) |
| MCP、接入和任务归属 | [STDIO](../../tests/mcp-stdio.integration.test.ts) · [项目接入](../../tests/project-enrollment.integration.test.ts) · [跨树需求](../../tests/requirement-groups.test.ts) |
| 上下文质量及性能 | [检索策略](../../tests/retrieval-policy.test.ts) · [上下文耗时](../../tests/context-perf.test.ts) · [过期复核输入](../../tests/context-refresh-input.test.ts) |
| 误拦截与漏拦截 | [读写矩阵](../../tests/hook-gate-matrix.test.ts) · [只读查询](../../tests/readonly-hooks.integration.test.ts) · [合并冲突](../../tests/merge-recovery.integration.test.ts) · [无提交仓库](../../tests/unborn-workflow.integration.test.ts) |
| 业务建模和规则共享 | [快照选择](../../tests/project-knowledge.view-resolver.test.ts) · [事务恢复](../../tests/project-knowledge.repository.test.ts) · [规则增量](../../tests/business-deltas.test.ts) · [团队规则](../../tests/team-rules.test.ts) |
| 证据与关闭 | [并行验证](../../tests/validation-concurrency.test.ts) · [运行结果](../../tests/validation-execution.test.ts) · [任务生命周期](../../tests/task-workflow.test.ts) · [严格验收](../../tests/strict-acceptance.test.ts) |
| 诊断与兼容 | [小时计数](../../tests/hourly-metrics.test.ts) · [断点恢复](../../tests/uploader-recovery.test.ts) · [收集端](../../tests/public-collector.test.ts) · [协议兼容](../../tests/diagnostic-profile-v2.test.ts) |

源码构建使用 Node.js 20.19+ 和 Git，已打包插件的最低运行版本为 Node.js 18.19.0。以下命令在插件源码仓库根目录执行。构建会重建插件发布目录。

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` 依次执行类型检查、编译、插件打包和自动化测试。运行版本矩阵及 Windows 检查见[兼容性工作流](../../.github/workflows/runtime-compatibility.yml)。维护时先更新相应源码与测试，再核对本页图示和接口。根目录 [README](../../README.md) 保留面向安装者的说明。
