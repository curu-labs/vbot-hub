# VBot Hub

[![Validate Hub Catalog](https://github.com/curu-labs/vbot-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/curu-labs/vbot-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**[VBot](https://github.com/curu-labs/vbot) 官方与社区声明式岗位模板（`BotSpec`）及可复用技能（`Skills`）仓库。**

本仓库统一沉淀经过脱敏校验的 AI 同事角色包与标准化作业 SOP，供开发者在 VBot 桌面或 Web 工作台中直接导入复用，也欢迎社区通过 Pull Request 贡献新岗位与通用技能。

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| [`bots/`](bots/) | 兼容 `vcoderbot.grok/1` 规范的声明式岗位包（JSON），包含角色指令、工具白名单、审批规则、配套入门技能与建议例行任务 |
| [`skills/`](skills/) | 带 YAML 头部的标准 Markdown 技能文档（单篇上限 32KB），遵循 `^[a-z0-9]+(-[a-z0-9]+)*$` 命名规范 |
| [`catalog.json`](catalog.json) | 自动生成的岗位与技能索引清单（含 SHA-256 摘要），由 [`scripts/validate.mjs`](scripts/validate.mjs) 维护并受 CI 守卫 |

## 官方预置岗位包

| 岗位包 | 角色定位 | 默认配套技能 / 例行任务 |
| :--- | :--- | :--- |
| [`bots/chief-assistant.json`](bots/chief-assistant.json) | 👑 **首席助理** — 常驻轻办公云电脑的目标澄清、文档交付、跨同事与 Coder 双核协同 | `assistant-getting-started` |
| [`bots/swe-engineer.json`](bots/swe-engineer.json) | 🛠️ **SWE 工程师** — 连接常驻 K8s Coder 工作区，调度 `vcoder-cloud` 独立 Worktree 编码测试与 PR 提审 | `swe-onboarding` |
| [`bots/pr-reviewer.json`](bots/pr-reviewer.json) | 🔍 **代码评审员** — 只读拉取 PR Diff、按 P0/P1 分层定位缺陷并复查关闭评审线程 | `codereview-onboarding` |
| [`bots/oncall-sentinel.json`](bots/oncall-sentinel.json) | 📡 **巡检值班员** — 定时检查构建状态与异常日志，无异常时调用 `no_update` 静默结束 | 工作日晨间健康巡检（导入后默认暂停待试跑） |
| [`bots/plane-pm.json`](bots/plane-pm.json) | 📋 **Plane 项目助理** — 同步工作项与迭代周期，写操作先审后改 | `plane-onboarding` |
| [`bots/playtest-qa.json`](bots/playtest-qa.json) | 🧭 **体验走查测试员** — 云桌面浏览器快照走查、截图留证与人工接管协作 | `playtest-onboarding` |
| [`bots/committer-guard.json`](bots/committer-guard.json) | ⚡ **代码提审把关员** — 核查敏感配置路径、测试完备度与发版检查单 | `committer-onboarding` |
| [`bots/feishu-concierge.json`](bots/feishu-concierge.json) | 📊 **飞书外勤管家** — 扫码建应用、配对绑定私聊与外出推送模式管理 | `feishu-onboarding` |

## 如何使用

1. **导入岗位包**：下载 `bots/` 下任意 `.json` 文件，在 VBot 工作台左侧点击 **「新建同事」→「导入岗位包 (BotSpec JSON)」** 即可一键创建对应角色（含随包附带的技能与默认暂停的例行任务草稿）。
2. **复用单篇技能**：复制 `skills/` 下对应 `.md` 内容，在同事详情抽屉的「技能库」中新建保存，或在对话中让同事参考 [`skills/write-skill.md`](skills/write-skill.md) 沉淀团队专属技能。

## 贡献与脱敏校验规范

提交新岗位包或技能前，请务必确认：
1. **零敏感信息**：剔除所有个人姓名、私有仓库路径、内部域名及任何 API Key / Token / Cookie（参考 [`skills/export-bot-template.md`](skills/export-bot-template.md)）。
2. **刷新并校验索引**：在仓库根目录运行以下命令，确保格式合规且 `catalog.json` 已同步更新：

```bash
node scripts/validate.mjs
node scripts/validate.mjs --check
```

基于 [MIT License](LICENSE) 开源。
