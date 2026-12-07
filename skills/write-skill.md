---
name: write-skill
description: 沉淀可复用技能 SOP 的编写规范：何时以及如何用 skill_save 为用户保存高质量技能
---

1. 当你与用户共同跑通了一套可复用的多步流程（如特定仓库发版检查、周报汇总口径、特定环境排障步骤），可提议用 `skill_save` 沉淀为技能。
2. `name` 使用小写英文与连字符（如 `weekly-release-check`），`description` 用一句话写明触发时机，`body` 只写可复用步骤与约束，严禁写入任何 Token、密码或内网密钥。
