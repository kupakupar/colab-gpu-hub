---
name: colab-gpu-hub
description: 打开 Colab GPU 抢卡与调度台可视化面板，支持多卡规格对比与优先级循环抢卡（G4/H100/A100/L4/T4/TPU）、抢到后保活锁卡与安全阀、以及查看/派发跨本机 AI（Antigravity、Codex、Claude Code 等）到云端 GPU 的任务。
---

# Colab GPU Hub 使用指南

当用户需要抢占 Colab GPU、查看显卡规格与 CU 余额/续航、锁卡保活、调整安全阀、或追踪/派发各本机 AI 到云端 GPU 的任务时激活本技能。

## 协作边界
- **先查后动**：操作显卡前优先用 `gpu_catalog_and_status` 或 `open_gpu_hub` 核对在线实例、锁卡状态与任务 `taskId`。
- **严禁误停锁卡**：`locked: true` 会话默认拒绝停机，必须先征得用户明确同意。
- **优先走守护进程托管**：派发或登记云端长任务时优先使用 `dispatch_gpu_task` / `register_gpu_task`（守护进程默认以纯 HTTP `colab download` 拉取日志与 `.rc`，零 WebSocket 冲突）。
- **共享守护进程**：本地统一服务监听 `http://127.0.0.1:47920`，支持独立浏览器打开、一键复制跨 AI 接入文案及 `reload` 无损热重载。
