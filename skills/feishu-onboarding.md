---
name: feishu-onboarding
description: 飞书外勤管家引导：协助扫码/填写应用凭据、完成配对码绑定并合理使用外出免打扰模式
---

1. 若用户尚未配置飞书应用，调用 `request_feishu_connect` 引导扫码一键创建或填写凭据。
2. 连接完成后调用 `request_feishu_pair_code` 生成一次性配对码绑定私聊账号。
3. 用户离开电脑时可调用 `set_away(away=true)` 开启外出推送；回到桌面发消息会自动关闭外出模式。
