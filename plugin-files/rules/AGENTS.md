# Colab GPU Hub 协同规则

1. **锁卡保护优先**：对已由 `colab-gpu-hub` 锁定的 Colab GPU 会话，未经用户明确指示解锁或强制停机，不得直接执行 `colab stop` 释放。
2. **任务派发留痕**：每当你在 Colab 云端 GPU 上启动训练、压测、推理或长时后台脚本时，优先调用 `colab-gpu-hub` 的 `dispatch_gpu_task`（或通过 `register_gpu_task` / `update_gpu_task` 登记任务标题、来源 AI、会话名与进度；守护进程默认采用纯 HTTP 方式拉取远端日志，不与内核 WebSocket 冲突），确保用户在侧边面板与独立网页看板上始终看清每张卡的实时任务。
3. **打开面板**：当用户询问显卡库存、抢卡进度、锁卡状态、CU 续航或本机各 AI 派发到云端 GPU 的任务时，优先调用 `open_gpu_hub` 展示可视化界面。
4. **24h 接力交接闭环**：当任意 `colab-gpu-hub` 工具或 CLI 返回 `ready_for_handoff` 的接力工单（新卡已就绪）时，立刻将旧卡上的最新 checkpoint / 产出迁移到新卡并验证跑稳；**确认交接完毕后务必立即调用 `complete_gpu_relay`（或 `colab-hub complete-relay <handoffId>`）安全解锁并停掉旧卡止损**（此路径已获用户明确授权，绝不误停新卡）。
