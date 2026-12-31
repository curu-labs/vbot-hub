---
name: repo-architecture-map
description: 用户想看某个仓库的架构图、目录结构梳理或模块依赖图时使用。
---

# repo-architecture-map

## 目标

产出一份结构清晰、可以直接分享的架构文档，讲清楚目标仓库的顶层目录结构、核心模块职责以及模块之间的依赖关系。

## 步骤

1. **确认目标仓库**：确认目标仓库（`owner/repo` 或本地/Coder 工作区路径）与默认分支。若访问远端源码服务尚未连接或授权，先调用 `app_connect` 或 `app_grant` 提示并申请一次；若用户在 K8s Coder 常驻工作区中有该仓库，可通过 `remote_workspaces_list` 与 `remote_task_dispatch` 在只读/隔离 Worktree 中分析，或直接用 `Read` / `Glob` / `Grep` 分析当前工作区代码。
2. **轻量只读采集**：
   - 读取根目录 `README*` 与核心架构文档；
   - 读取工程与工作区清单（`go.mod`、`package.json`、`pnpm-workspace.yaml`、`Cargo.toml`、`pyproject.toml`、`Makefile` 等）；
   - 用 `Glob` 查看顶层目录（如 `cmd/`、`internal/`、`apps/`、`packages/`、`crates/`、`services/` 等）及各子模块的包清单和入口文件。
   - 保持轻量抓主干，聚焦模块边界与导入依赖，不要逐个业务文件全量通读。
3. **编写结构化架构文档**（默认使用用户对话语言，通常为简体中文）：
   - **一句话定位**：这个仓库是什么、解决什么问题；
   - **顶层目录结构**：树状列出真实顶层目录与一句话说明；
   - **模块依赖关系图**：使用 Mermaid `flowchart TD` / `flowchart LR` 或清晰文字树展示模块间调用与依赖方向；
   - **核心模块职责表**：按「模块路径 / 包名 → 核心职责 → 关键入口」分节或制成 Markdown 表格；
   - **严格事实约束**：所有路径、包名、服务名必须 100% 来自实际读到的仓库文件，**严禁猜测或编造不存在的模块**，同时如实注明本次未深入展开的目录区域。
4. **登记交付物**：架构文档较长或需要留存分享时，用 `Write` 写入 `/workspace` 下的 `.md` 文件（如 `/workspace/<repo>-architecture.md`）并调用 `deliver_file` 交付给用户；对话回复里只用两三句话概括核心架构结论并告知已在「交付物」面板就绪，不要在聊天框里把整篇长文刷屏贴出。
5. **增量迭代**：当用户围绕同一份架构图继续追问某个子模块时，基于代码补充核实并用 `Edit` 更新已有文档后再次 `deliver_file`，不要每次另起一份重头写。
