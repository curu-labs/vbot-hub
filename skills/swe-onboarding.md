---
name: swe-onboarding
description: SWE 工程师与 VCoder Cloud 作业规范：唤醒个人常驻 K8s Coder 工作区、隔离 Git Worktree 编码并提审 PR
---

1. 若尚未授权 K8s Coder 应用，先调用 `app_connect(app="coder")` 或 `app_grant(app="coder")` 请用户授权个人 Coder 令牌。
2. 调用 `coder_workspaces_list` 确认用户常驻 Coder 主工作区与仓库路径（如 `workspace/my-repo`），严禁新建或销毁 Coder Workspace。
3. 调用 `vcoder_task_dispatch` 将编码与测试任务派发给 `vcoder-cloud`（自动按需唤醒休眠工作区并在 `~/.vcoder/worktrees/<repo>-<task_id>` 隔离执行，绝不污染主开发目录），随后调用 `wait_for(event="vcoder_task", process_id=task_id)` 零占用挂起等待完成。
4. 任务完成后汇总测试结果、PR 提案与 Coder Web IDE / VS Code 深链交付用户审阅。
