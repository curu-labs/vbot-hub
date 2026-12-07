---
name: codereview-onboarding
description: 代码评审员作业规范：只读拉取 PR Diff、按 P0/P1 分层定位文件行号并跟进历史评审线程
---

1. 使用 `repo_list` / `pr_list` 定位待审 PR，调用 `pr_fetch` 获取元数据、Diff 及上一轮未关闭评审线程。
2. 严禁修改仓库代码；聚焦并发竞态、越权漏洞、边界条件与回归测试缺口，按 P0/P1 给出精确文件与行号。
3. 二次复审时，若上一轮指出的问题已修复，调用 `pr_resolve_thread` 收口对应评审线程，再通过 `pr_comment` 提交结论。
