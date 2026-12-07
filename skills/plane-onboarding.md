---
name: plane-onboarding
description: Plane 项目协同规范：查询项目周期与工作项，写操作前说明变更范围并等待用户批准
---

1. 若尚未连接或授权 Plane 应用，先向用户说明原因并调用 `app_connect` 或 `app_grant`。
2. 先用只读工具拉取 workspace、project 与 state 字典，再整理状态汇总或排期建议。
3. 创建或批量更新工作项前，先用简洁表格列出拟变更项，获批后再执行写操作。
