# Colab GPU Hub 工程约定

## 构建、验证与部署命令
- 一键交互 / 全自动初始化配置：`npm run setup`（无人值守加 `-- --yes`，原生入口 `./setup.ps1` / `./setup.sh`）
- 敏感信息与个人路径防泄密扫描：`npm run check:secrets`（带 `-- --history` 可扫描 Git 提交历史）
- 本地构建（纯本地，不改全局插件目录）：`npm run build`
- 一键端到端验证（零外部依赖、零消耗 CU，含 Mock `colab` 桩与真实守护进程闭环）：`npm run verify`
- 部署到 Antigravity 全局插件目录并生成便携 CLI：`npm run deploy`
- 无损热重载本机共享守护进程（保留全部锁卡状态与心跳计数）：`.\colab-hub.cmd reload`（macOS/Linux 用 `./colab-hub reload`）

## 架构约束（历史踩坑沉淀，勿破坏）
1. **单会话串行互斥**：对同一 Colab 会话的 `colab exec` 操作必须经过 `withSessionLock(sessionName)` 串行排队，且监督循环必须单飞互斥，避免并发抢占 Colab 单内核 WebSocket 引发 `RuntimeError: Connection was lost.`。
2. **纯 HTTP 日志轮询优先**：任务日志（`.log`/`.rc`）默认优先通过 `colab download` 拉取（不占内核 WebSocket），严禁默认每 30s 用 `colab exec` 与训练任务互踢。
3. **错误摘要强制截断 + 热路径瘦身**：所有写入 `state.json` 的错误信息与事件必须经 `summarizeError()` 清洗截断（单条 ≤ 220 字）；`events` 默认不进入 `/api/state` 与 MCP `structuredContent` 热路径。
4. **单卡独立 CU 账本**：多卡并行时 `maxCu` 安全阀必须按单卡独立估算消耗触发，不得拿账户总余额差直接判定单卡预算，防止多卡并跑误杀锁卡。
5. **插件目录自包含**：`deploy` 必须产出独立可用的 `colab-hub.cmd` + `server/cli.mjs` + `server/mcp-server.mjs`，守护进程按真实文件存在性返回 `cliPath` / `mcpEntryPath`。
6. **前端模块边界与无损交互**：前端拆分为 `ui/lib/copy.js`（统一文案/预算/错误归一化）、`ui/lib/icons.js`（1.5px 单色 SVG 图标）、`ui/services/api.js`（超时取消与响应校验）、`ui/store/hub-store.js`（显式状态机 `bootStatus`/`connStatus`/`pendingActions`/确认态）与 `ui/main.js`（视图层）；轮询/SSE 更新不得冲掉未提交输入框、文本选区、日志滚动位置与按钮忙碌态；所有破坏性操作统一内联二次确认（支持 `Esc` 取消，禁用 `window.confirm()`），解锁提供 6 秒撤销入口。
7. **Apple HIG 视觉与动效纪律（由 `npm run verify` 自动守护）**：所有色值、字号、8pt 间距与同心圆角统一收敛在 `ui/styles/tokens.css`（原生 `light-dark()` + 宿主 `--color-*` 优先桥接），动效时长与原生 `linear()` 临界阻尼弹簧曲线统一收敛在 `ui/styles/motion.css` 与 `ui/lib/motion.js`（共享 `clip-path` Tab 滑块 + 队列 WAAPI FLIP）；`ui/styles.css` 与 `motion.css` 禁止硬编码色值及 `width`/`height`/`top`/`left`/`margin`/`padding` 逐帧过渡，全前端禁止依赖 `transitionend`/`animationend` 回收状态；毛玻璃仅用于吸顶控制层与底部悬浮 Toast（零 CLS），遥测进度条统一使用合成层 `scaleX(var(--ratio))`，完整兜底 `prefers-reduced-motion`、`prefers-reduced-transparency`、`prefers-contrast`、`forced-colors` 与 `tabular-nums`。
8. **24h 平台硬限防回收与交接停旧卡闭环**：Colab 单实例连续运行硬上限为 24h；守护进程实时计算每张在线卡的 `vmLifecycle`，开启 `autoRelay` 后默认在满 `22.5h`（`24 - relayLeadHours`）自动触发 `relay_session` 抢占同规格新卡并自动锁卡继承接力策略，全程不中断旧卡（若抢卡被手动取消或耗尽轮次，自动清零触发标记不阻塞下次自动接力）。新卡抢到锁好后自动生成 `ready_for_handoff` 接力工单、落盘 `~/.colab-gpu-hub/handoffs/`、发桌面通知，并在 MCP 常用工具返回顶部自动注入交接强提醒；原会话迁完新卡跑稳后调用 `complete_gpu_relay` / `colab-hub complete-relay <id>`（或网页「已交接完毕，停掉旧卡」）自动安全解锁并停机旧卡止损。
9. **开源脱敏与统一配置层**：所有可填写运行参数统一经 `src/config.mjs` 加载（优先级：`环境变量 / .env > ~/.colab-gpu-hub/config.json > 内置默认值`），`build.mjs --deploy` 严禁向仓库内跟踪文件（如 `colab-hub.cmd`、`plugin-files/mcp_config.json`）写入本机绝对路径或个人配置；发版与提交前必须通过 `npm run check:secrets` 与 `npm run verify`。

## Non-Goals（已拍板不做）
- 不再维护修改 Codex 全局 `~/.codex/config.toml` 的安装脚本（跨 AI 统一走“免配置一键复制接入文案” + 本地 HTTP/CLI）。
- 本机 `体检报告/` 仅留作本机查阅，严禁入库或被 Agent 检索索引（已加入 `.gitignore` 与 `.ignore`）。
