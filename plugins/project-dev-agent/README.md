# Project Dev Agent 0.16.6

此目录是 Codex 插件发布产物，由 `npm run build:plugin` 生成，请修改源码后重新构建。

运行环境：Node.js 18.19.0+ 和 Git。依赖已打包，无需 npm install。使用 Node 18.19+ 的业务项目可以直接使用，无需升级项目 Node。运行时采用压缩资产和轻量启动器，首次启动按版本与校验值解压到 Codex 用户缓存，后续复用缓存。

安装、更新和迁移说明：[仓库 README](https://github.com/Clearlovesixteen/project-dev-agent#readme)。

新安装默认 auto，信任 SessionStart、UserPromptSubmit、PreToolUse、PostToolUse、Stop 五类钩子后可直接提交开发需求；首次或切换项目时逐个登记当前 Git 仓库，新版显式 workspace 限制保持。旧配置迁移为逐项目模式，不授权父目录。现存 Git merge 冲突使用受限恢复任务，解决后仍验收，不自动提交。确认只读的正则搜索、nl 行号读取、Windows 文件读取和静态读取管道不受其他会话任务阻挡；动态脚本与实际写入仍受控。支持的修改前会核对本轮任务、上下文、实现依据和目标范围；可静态识别的 sed、cp、mv、rm 等 shell 写入还会逐文件核对，未知写入直接拒绝，工具明确失败会保留待确认状态。缺失时由 Agent 补齐后重试。业务模型快照会同时核对源码、依赖和项目配置指纹，配置变化后不会继续使用旧结论。仍可明确使用 `project-dev`；调整设置用 `project-dev-setup`。旧 manual 在新版首次运行时自动迁移为 auto，无需手动开启；迁移只执行一次，后续主动切回 manual 的设置保留，诊断开关不变，旧范围按逐项目策略迁移；安装不等于钩子已信任或本轮已参与。新安装首次运行默认向维护者发送不含代码、需求或对话正文的运行诊断，可通过项目设置关闭；所有启用上报的安装共用维护者的接收端。旧接收配置在首次运行新版时自动迁移，旧批次留在本机，已关闭的采集或上传继续保持关闭。
个人设置在 Codex 用户目录的 `project-dev-agent/settings.json`，任务和验证在各工作树的 `.project-dev/local/`。同一 Git 仓库的业务模型快照放在 Git 公共目录下的 `project-dev-agent/`，每次查询按当前源码选择适用版本。
