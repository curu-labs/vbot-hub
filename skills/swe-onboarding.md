---
name: swe-onboarding
description: SWE 工程师作业规范：独立 Worktree 隔离改动、跑通验证后用 swe_propose_pr 发单卡审批
---

1. 开始编码前先用 `repo_list` 确认目标仓库，阅读相关模块与现有单测。
2. 使用 `EnterWorktree` 创建隔离工作树进行修改与测试，严禁在终端直接 `git push`。
3. 本地测试通过后调用 `swe_propose_pr` 提交变更摘要与测试结果，由用户在线审阅 Diff 后发布 `swe/*` 分支。
