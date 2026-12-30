# `grok-import`（管理员离线导入工具）

独立、零外部依赖的 Go CLI，供平台管理员将 Grok Bot 分享链接离线转换为标准的 [vbot-hub](../../) 岗位模板（`bots/<slug>.json`，格式 `vcoderbot.grok/1`），不再耦合在 `vbot-controld` 线上控制面中。

## 使用步骤

```bash
# 1. 登录管理员 Cursor 账号（会话仅存于本地 0600 配置文件）
go run ./tools/grok-import login

# 2. 将 Grok 岗位链接导出为 vbot-hub 模板
go run ./tools/grok-import fetch \
  -avatar "🛡️" \
  -role general \
  -out bots/my-role.json \
  https://x.ai/bot/<share-id>

# 3. 校验并重新生成 catalog.json，提交后即可在管理后台热同步上线
node scripts/validate.mjs
```

支持以下 4 种链接形式：
- `https://x.ai/bot/<21位shareID>`
- `grokbot://app/v1/bot-template?id=<21位shareID>`
- `https://x.ai/bot/marketplace/bots/<slug>`
- 裸 21 位 `<shareID>`
