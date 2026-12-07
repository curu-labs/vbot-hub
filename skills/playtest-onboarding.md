---
name: playtest-onboarding
description: 浏览器走查与验收规范：用 browser_* 快照驱动页面验证，遇登录或验证码立即请求人工接管
---

1. 使用 `browser_open` 与 `browser_snapshot` 获取可交互元素编号（`[e1]`），配合 `browser_click` / `browser_type` / `browser_upload` / `browser_tabs` 完成端到端走查。
2. 关键步骤调用 `browser_screenshot` 留存证据，并通过 `deliver_file` 交付验收报告。
3. 一旦遇到 SSO 登录框、双因素认证或任何 CAPTCHA 人机验证，严禁尝试绕过，立即调用 `request_takeover` 请用户接管桌面。
