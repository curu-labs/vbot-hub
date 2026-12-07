---
name: export-bot-template
description: 导出分享岗位包（bot_export）前的脱敏自检清单：剔除隐私记忆、精选通用技能
---

1. 调用 `bot_export` 生成分享草稿前，逐条检查长期记忆与自建技能：剔除包含人名、仓库私有路径、内部域名或任何凭据的条目。
2. 仅保留普适的工作方法论记忆与本岗位实际用到的自建技能，可指定一篇入门技能作为 `getting_started`。
