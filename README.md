# VBot Hub

[![Validate Hub Catalog](https://github.com/curu-labs/vbot-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/curu-labs/vbot-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**VBot（[`vbot-app`](https://github.com/curu-labs/vbot-app) / [`vbot-controld`](https://github.com/curu-labs/vbot-controld)）官方与社区声明式岗位模板（`BotSpec`）、可复用技能（`Skills`）及外部 MCP / 应用目录（`MCP Catalog`）仓库。**

本仓库将角色定义、作业 SOP 与外部连接器元数据完全声明式化（JSON / Markdown），无需重新编译控制面即可扩展岗位与外部应用目录。

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| [`bots/`](bots/) | 兼容 `vcoderbot.grok/1` 规范的声明式岗位包（JSON），包含角色指令、工具白名单、审批规则、配套入门技能与建议例行任务 |
| [`skills/`](skills/) | 带 YAML 头部的标准 Markdown 技能文档（单篇上限 32KB），遵循 `^[a-z0-9]+(-[a-z0-9]+)*$` 命名规范 |
| [`mcp/`](mcp/) | 预置外部服务与 Streamable HTTP MCP 应用目录定义（JSON），可直接由 `vbot-controld` 启动加载或由管理员导入 |
| [`plugins/`](plugins/) | 声明式插件包（`vbot.plugin/1`）：用数据描述平台工具的 HTTP 调用与响应映射，由控制面插件引擎解释执行 |
| [`schema/`](schema/) | `botspec` / `mcp` / `plugin` / `removed` / `catalog` 正式 JSON Schema（Draft 2020-12），由校验脚本强制检查字段边界 |
| [`removed.json`](removed.json) | 显式下架墓碑清单（`bots` / `skills` / `mcp` / `plugins`）；`vbot-controld` 热同步时据此清理 `source='hub:*'` 旧记录且保留管理员覆盖项（`source='admin'`） |
| [`catalog.json`](catalog.json) | 自动生成的岗位、技能、MCP 应用、插件索引与下架墓碑清单（含 SHA-256 摘要），由 [`scripts/validate.mjs`](scripts/validate.mjs) 维护并受 CI 守卫 |

## 官方预置岗位包

| 岗位包 | 角色定位 | 默认配套技能 / 例行任务 |
| :--- | :--- | :--- |
| [`bots/chief-assistant.json`](bots/chief-assistant.json) | 👑 **首席助理** — 常驻轻办公云电脑的目标澄清、文档交付、跨同事与 Coder 双核协同 | `assistant-getting-started` |
| [`bots/swe-engineer.json`](bots/swe-engineer.json) | 🛠️ **SWE 工程师** — 连接常驻 K8s Coder 工作区，调度 `vcoder-cloud` 独立 Worktree 编码测试与 PR 提审 | `swe-onboarding` |
| [`bots/pr-reviewer.json`](bots/pr-reviewer.json) | 🔍 **代码评审员** — 只读拉取 PR Diff、按 P0/P1 分层定位缺陷并复查关闭评审线程 | `codereview-onboarding` |
| [`bots/oncall-sentinel.json`](bots/oncall-sentinel.json) | 📡 **巡检值班员** — 定时检查构建状态与异常日志，无异常时直接静默结束 | 工作日晨间健康巡检（导入后默认暂停待试跑） |
| [`bots/plane-pm.json`](bots/plane-pm.json) | 📋 **Plane 项目助理** — 同步工作项与迭代周期，写操作先审后改 | `plane-onboarding` |
| [`bots/playtest-qa.json`](bots/playtest-qa.json) | 🧭 **体验走查测试员** — 云桌面浏览器快照走查、截图留证与人工接管协作 | `playtest-onboarding` |
| [`bots/committer-guard.json`](bots/committer-guard.json) | ⚡ **代码提审把关员** — 核查敏感配置路径、测试完备度与发版检查单 | `committer-onboarding` |
| [`bots/feishu-concierge.json`](bots/feishu-concierge.json) | 📊 **飞书外勤管家** — 扫码建应用、配对绑定私聊与外出推送模式管理 | `feishu-onboarding` |

## 声明式插件（`plugins/`）

`plugins/<slug>.json` 是**声明式插件包**：用数据描述某平台的一组工具各调哪个 HTTP 接口、怎么填参数、怎么解读响应，由 `vbot-controld` 的插件引擎（`control/plugins`）解释执行。插件作者写数据、不写代码；接新平台只需往此目录加一个 JSON，git-sync 同步即生效，无需发布控制面。

- 格式为 `vbot.plugin/1`（见 [`schema/plugin.schema.json`](schema/plugin.schema.json)）；新增原语时升版本号，旧声明永远可执行
- **一平台一包**：`slug` 即连接标识，与 `mcp/` 条目并列；同族包用 `family` 标签标注，`validate.mjs` 强制同族包暴露相同的工具名集合、`input_schema` 与策略元数据
- 工具名保持声明原名（`repo_list`、`pr_fetch` …），Bot 提示词、skill 正文与 `tools_allowlist` 引用无需改动
- 写操作用 `write: true` + `always_confirm: true` 声明强制确认，用户无法通过连接或权限设置绕过
- 声明只承载"REST 调用 + JSON 变换"：不支持条件分支、通用循环（仅 `body_list` 受限特例）、本地文件输入与非 HTTP 协议——这类需求请写独立 MCP 服务并以 `mcp/` 条目接入

当前预置：`github.json`、`gitea.json`（`family: code-review`，评审五件套）。

### 选型规则：新能力放哪里

| 需求形态 | 接入方式 | 是否需要发布控制面 |
| :--- | :--- | :--- |
| 对方已提供 MCP 服务 | `mcp/` 加 `kind=mcp_http` 条目 | 否 |
| 对方只有 REST API，逻辑是"调接口 + 处理 JSON" | `plugins/` 加声明包 | 否 |
| 需要复杂逻辑、多服务共用工具、或非 HTTP 协议 | 写独立 MCP 服务，再按第一行接入 | 否（服务独立发布） |
| 需要平台深集成（审批交互、Agent 运行时） | 控制面原生实现 | 是 |

拿不准时先试声明式，表达不了再升级。



| 配置文件 | 类型 (`kind`) | 鉴权模式 | 说明 |
| :--- | :---: | :---: | :--- |
| [`mcp/github.json`](mcp/github.json) | `github` | `token` (+ Device Flow) | GitHub 仓库、PR Diff 拉取与零密钥分支提审 |
| [`mcp/gitea.json`](mcp/gitea.json) | `gitea` | `token` | Gitea 仓库、行内评审线程收口与受控分支推送 |
| [`mcp/coder.json`](mcp/coder.json) | `coder` | `token` | 连接个人常驻 K8s Coder 工作区，协同 `vcoder-cloud` 派单编码 |
| [`mcp/feishu.json`](mcp/feishu.json) | `mcp_http` | `oauth` | 飞书云文档与知识库 Streamable HTTP MCP |
| [`mcp/plane.json`](mcp/plane.json) | `mcp_http` | `token` | Plane 项目、工作项与迭代周期 MCP |
| [`mcp/jira.json`](mcp/jira.json) | `mcp_http` | `token` | Jira 项目与工作项看板 MCP |
| [`mcp/confluence.json`](mcp/confluence.json) | `mcp_http` | `token` | Confluence 企业知识库文档 MCP |
| [`mcp/rancher.json`](mcp/rancher.json) | `mcp_http` | `token` | Rancher Kubernetes 集群与负载 MCP |
| [`mcp/postman.json`](mcp/postman.json) | `mcp_http` | `token` | Postman API 集合与规范 MCP |

### MCP 应用 Logo（`mcp/icons/`）

`mcp/*.json` 可选声明 `"icon": "icons/<slug>.svg"`，指向 [`mcp/icons/`](mcp/icons/) 下的 SVG 文件。未声明（如 `coder`）时由客户端回退到首字母头像。约定如下（由 `scripts/validate.mjs` 强制校验）：

- 路径必须形如 `icons/<小写-kebab>.svg`，且只能位于 `mcp/icons/` 内；推荐文件名与 `slug` 一致。
- 单文件不超过 12KB；必须以 `<svg>` 开头（允许前置 XML 注释，用于保留上游版权声明）并声明 `viewBox`；不要写固定 `width` / `height`，以便客户端自适应缩放。
- 禁止 `<script>`、`on*=` 事件属性、`<foreignObject>`、`DOCTYPE` / `ENTITY`、外部 `href` / `url()` 以及内嵌 `data:image`。
- 图标内容的 SHA-256 会写入 `catalog.json`（`icon_sha256`），更换 logo 后需重新执行 `node scripts/validate.mjs`。
- 纯黑或深色 logo（如 `github`、`plane`）在深色主题下需要由客户端加浅色底衬，hub 不处理主题适配。
- 使用第三方品牌 logo 前，请确认其品牌使用规范。

> 说明：`icon` 字段目前只由 hub 声明；`vbot-controld` 与 `vbot-app` 读取并展示它之前，界面行为不变。

## 下架墓碑与版本发布约定

- **显式下架（`removed.json`）**：下架官方岗位、技能或 MCP 目录项时，除删除对应文件外，需将其 slug 按字典序登记到 [`removed.json`](removed.json) 的对应数组，并重新运行 `node scripts/validate.mjs` 写入 `catalog.json` 的 `removed` 字段。`vbot-controld` 热同步时只清理来源为 `hub:*` / `seed:*` 的记录，绝不删除管理员在线覆盖项（`source='admin'`）。
- **SemVer 标签钉死**：生产 K8s `git-sync`（`vbot-deploy/k8s/vbot-stack.yaml`）按不可变 SemVer tag（如 `v0.2.0`）拉取本仓库，避免跟踪漂移分支。

## 贡献与脱敏校验规范

提交新岗位包、技能或 MCP 目录项前，请确认零敏感凭据并在根目录执行：

```bash
node scripts/validate.mjs
node scripts/validate.mjs --check
```

基于 [MIT License](LICENSE) 开源。
