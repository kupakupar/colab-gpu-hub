# Colab GPU Hub

> Google Colab 多卡可视化抢占、保活锁卡、24 小时自动接力与跨 AI 任务调度台  
> *Visual Multi-GPU Colab Sniper, Keep-Alive Card Locker, 24h Auto-Relay & Cross-AI Task Dispatch Hub*

[![CI](https://img.shields.io/badge/CI-Node%2020%2B%20%7C%20Zero--CU%20E2E-blue)](#测试与质量保障)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

`Colab GPU Hub` 在本机运行一个轻量共享守护进程（默认监听 `127.0.0.1:47920`），同时提供 **独立浏览器控制台**、**Antigravity MCP App 侧边面板**、**跨平台 CLI** 与 **本地 HTTP/SSE API**，让 Antigravity、Codex、Claude Code、Cursor 及本地脚本共享同一套云端算力视图与锁卡保护机制。

---

## 核心特性

- **多卡规格看板与优先级队列抢卡**：支持 `G4`（RTX PRO 6000 Blackwell 96GB）、`H100`、`A100`（标准/高内存）、`L4`、`T4`（标准/高内存）及 TPU `v6e-1` / `v5e-1`；支持点击排序、429 限流指数退避、无权限卡种自动跳过，抢到后自动探测实机硬件与费率。
- **三层保活锁卡与单卡独立 CU 安全阀**：
  - 定时发送轻量保活心跳防空闲回收，单会话串行互斥（`withSessionLock`）避免 WebSocket 互踢；
  - 锁卡态自动拦截普通 `stop` 误操作，支持不断锁在线续期（`+4h` / `+8h`）与实时调整安全阀；
  - 多卡并行时按 **单卡独立估算消耗** 触发 `maxCu` / `maxHours` 自动止损，不误杀同账号其它卡。
- **24 小时平台硬限倒计时与自动接力闭环**：
  - 实时计算每张在线卡距 Google Colab 24h 硬回收的剩余时间；
  - 开启 `autoRelay` 后默认满 `22.5h`（可配置提前缓冲）自动按同规格开抢新卡并锁卡，全程不中断旧卡；
  - 新卡就绪后自动生成 `ready_for_handoff` 交接工单、落盘 `~/.colab-gpu-hub/handoffs/`、发桌面通知，并在 MCP 工具返回中自动提醒原会话；交接完成后一键调用 `complete_gpu_relay` / `complete-relay` 自动安全停掉旧卡止损。
- **跨 AI 统一任务看板（零 WebSocket 冲突）**：
  - 统一汇聚 Antigravity、Codex、Claude Code 与本地脚本派发的云端任务；
  - 默认通过纯 HTTP `colab download` 轮询远端 `.log` / `.rc`，绝不与训练进程争抢 Jupyter 内核；
  - 内置「一键复制 AI 接入文案」，无需修改其它 AI 的全局配置文件即可即插即用。
- **全自动化安装、可视化切号与多途径可填写配置**：支持一键脚本、交互式向导、`--yes` 无人值守模式、`config.json`、`.env`、CLI `config` 子命令与网页端可视化「配置」面板；内置 **免命令行 Google Colab 账号登录与一键切号向导**（点击直达浏览器授权页 + 粘贴授权码即自动同步新号余额）。

---

## 环境前提

1. **Node.js `>= 20.0.0`**
2. **Google Colab 官方 CLI**（`google-colab-cli >= 0.8.1`，可由一键脚本自动安装）：
   ```bash
   # 推荐通过 uv 安装（或 pip install --user google-colab-cli）
   uv tool install google-colab-cli
   ```
   - **推荐（免命令行可视化登录 / 切号）**：启动控制台 `http://127.0.0.1:47920`（或打开 Antigravity 侧边面板），点击右上角 **「Google 账号」** → **「获取授权链接并登录」**（或 **「一键切换 Google 账号」**）→ 点开浏览器完成授权 → 粘贴网页显示的授权码提交即可自动同步余额，全程零终端操作。
   - **命令行方式（可选，`oauth2` 默认模式）**：新版本无独立 `colab login` 子命令，直接运行 `colab usage` 或 `colab sessions` 即可触发授权；`colab whoami` 查当前账号与有效期，`colab logout` 清除本机缓存凭证。

   > **无头服务器 / 纯终端 Agent（ADC 模式）**：若无法弹出浏览器，可用 `gcloud` 签发 Application Default Credentials，并在配置里将 `colabAuth`（或环境变量 `COLAB_HUB_COLAB_AUTH`）设为 `adc`：
   > ```bash
   > gcloud auth application-default login \
   >   --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
   > colab --auth=adc whoami
   > ```
   > ⚠️ 注意：不要把 `colab auth` 当作本机登录命令——`colab auth` 是用来给**已启动云端 VM** 注入 GCP 凭证（BigQuery/GCS）的，与本机 CLI 登录无关。

---

## 一键全自动安装与配置

克隆仓库后，按操作系统任选一种方式即可自动完成环境检测、配置生成、依赖安装、构建与零算力端到端自检：

### Windows（PowerShell）

```powershell
# 交互式引导配置（一路回车即使用推荐默认值）
.\setup.ps1

# 全自动无人值守配置（支持自定义端口、队列、安全阀、24h 接力等参数）
.\setup.ps1 --yes --port 47920 --queue G4,H100,A100_HM --max-hours 8 --max-cu 120 --auto-relay
```

### macOS / Linux

```bash
chmod +x ./setup.sh ./colab-hub

# 交互式引导配置
./setup.sh

# 全自动无人值守配置
./setup.sh --yes --port 47920 --queue G4,H100,A100_HM --max-hours 8 --max-cu 120 --auto-relay
```

### 通用 npm 命令（全平台）

```bash
npm run setup
# 或全自动无人值守 + 同步写出 .env + 自动安装 colab CLI + 部署插件并启动：
npm run setup -- --yes --write-env --install-colab --deploy --start
# 查看全部可用自动化参数：
npm run setup -- --help
```

---

## 可填写配置说明

所有运行参数均解耦为可填写配置，支持 **4 种编辑方式**，优先级从高到低为：

> **环境变量（含 `.env`） > 用户配置文件 `~/.colab-gpu-hub/config.json`（或项目根目录 `config.json`） > 内置安全默认值**

1. **网页端可视化配置（推荐）**：打开控制台 `http://127.0.0.1:47920` → 顶部切换到 **「配置」** 标签页，直接可视化修改并保存，常规参数立即热生效。
2. **JSON 配置文件**：参考 [`config.example.json`](config.example.json) 编辑 `~/.colab-gpu-hub/config.json`（或在仓库根目录复制为 `config.json`，已加入 `.gitignore`）。
3. **环境变量 / `.env` 文件**：参考 [`.env.example`](.env.example) 复制为 `.env` 并取消注释所需条目（已加入 `.gitignore`）。
4. **CLI 命令修改**：
   ```bash
   ./colab-hub config show                          # 查看当前生效配置与环境变量覆盖项
   ./colab-hub config path                          # 查看配置文件绝对路径
   ./colab-hub config set sniper.lockMaxHours 12    # 修改默认锁卡上限（立即热同步守护进程）
   ./colab-hub config set defaultQueue G4,H100,L4   # 修改默认优先卡种队列
   ./colab-hub config reset                         # 恢复出厂默认配置
   ```

### 完整配置项一览

| JSON 路径 | 对应环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `host` | `COLAB_HUB_HOST` | `127.0.0.1` | 本地守护进程监听地址（默认仅本机回环） |
| `port` | `COLAB_HUB_PORT` | `47920` | 守护进程 HTTP/SSE 端口（修改后需热重载） |
| `dataDir` | `COLAB_HUB_DATA_DIR` | `~/.colab-gpu-hub` | 运行态 `state.json`、`config.json` 与 `handoffs/` 目录 |
| `colabBin` | `COLAB_BIN` | 自动探测 | 自定义 `colab` / `colab.exe` 绝对路径 |
| `colabAuth` | `COLAB_HUB_COLAB_AUTH` | `oauth2` | `colab` 认证策略：`oauth2`（浏览器授权）/ `adc`（无头 `gcloud` ADC） |
| `pluginDir` | `COLAB_HUB_PLUGIN_DIR` | `~/.gemini/config/plugins/colab-gpu-hub` | Antigravity 插件部署目录 |
| `sourceAi` | `COLAB_HUB_SOURCE_AI` | `Antigravity` | 默认来源 AI 标识 |
| `theme` | `COLAB_HUB_THEME` | `auto` | 界面主题：`auto`（跟随系统）/ `light` / `dark` |
| `supervisorIntervalMs` | `COLAB_HUB_SUPERVISOR_MS` | `30000` | 守护进程后台巡检间隔（毫秒，最小 `2000`） |
| `defaultQueue` | `COLAB_HUB_DEFAULT_QUEUE` | `["G4","H100","A100_HM"]` | 默认抢卡优先级队列 |
| `defaultSessionPrefix` | `COLAB_HUB_SESSION_PREFIX` | `gpu-hub` | 自动分配新会话名的前缀（如 `gpu-hub-1`） |
| `sniper.intervalSec` | `COLAB_HUB_SNIPE_INTERVAL_SEC` | `8` | 默认抢卡失败重试间隔（秒，2–600；已自动禁用底层 70s 盲等重试） |
| `sniper.maxRounds` | `COLAB_HUB_SNIPE_MAX_ROUNDS` | `40` | 默认最大抢卡轮次（1–500） |
| `sniper.autoLock` | `COLAB_HUB_AUTO_LOCK` | `true` | 抢到显卡后是否默认自动开启锁卡保活 |
| `sniper.lockMaxHours` | `COLAB_HUB_DEFAULT_MAX_HOURS` | `8` | 默认最长锁卡时长安全阀（小时，`0` = 不限） |
| `sniper.lockMaxCu` | `COLAB_HUB_DEFAULT_MAX_CU` | `120` | 默认单卡 CU 预算安全阀（`0` = 不限） |
| `lock.heartbeatIntervalSec` | `COLAB_HUB_HEARTBEAT_SEC` | `120` | 默认保活心跳周期（秒，30–3600） |
| `lock.autoRegrab` | `COLAB_HUB_AUTO_REGRAB` | `false` | 意外断线后是否默认自动重抢 |
| `lock.autoRelay` | `COLAB_HUB_AUTO_RELAY` | `false` | 是否默认开启 24h 硬回收前自动抢接力新卡 |
| `lock.relayLeadHours` | `COLAB_HUB_RELAY_LEAD_HOURS` | `1.5` | 自动接力提前小时数（0.5–6，默认满 22.5h 开抢） |
| `tasks.defaultWorkdir` | `COLAB_HUB_DEFAULT_WORKDIR` | `/content` | 派发任务时的默认远端工作目录 |
| `tasks.defaultPollMode` | `COLAB_HUB_DEFAULT_POLL_MODE` | `download` | 默认日志拉取模式：`download`（纯 HTTP）/ `exec` / `push` |
| `notifications.desktop` | `COLAB_HUB_DESKTOP_NOTIFY` | `true` | 24h 接力新卡就绪时发送系统桌面通知（`COLAB_HUB_DISABLE_NOTIFY=1` 可强关） |

---

## 日常使用指南

### 1. 独立网页控制台

```bash
npm start
# 输出 http://127.0.0.1:47920，浏览器直接打开即可使用
```

### 2. Antigravity 插件接入（MCP App 侧边面板）

```bash
npm run build
npm run deploy
# 若守护进程已在运行，可无损热重载（保留所有在线锁卡与心跳）：
npm run reload
```

部署后在 Antigravity 中直接说「打开 Colab GPU 抢卡台」即可唤起内置可视化面板。

### 3. 接入 Codex / Claude Code / Cursor（免改配置）

打开网页控制台或侧边面板，点击右上角 **「复制 AI 接入文案」**，直接粘贴给 Codex、Claude Code 或任意支持终端命令的本机 AI，即可自动共享当前在线显卡、锁卡保护规则与任务看板，无需修改对方配置文件。

### 4. 常用 CLI 速查

Windows 用 `.\colab-hub.cmd`，macOS / Linux 用 `./colab-hub`：

```bash
# 查看实况（余额、在线卡、锁卡与运行中任务）
./colab-hub status --refresh

# 按优先级抢卡并自动锁卡
./colab-hub snipe --queue G4,H100,A100_HM --max-hours 8 --max-cu 120 --source-ai Codex

# 在线续期 / 开启 24h 自动接力（不断锁）
./colab-hub update-lock gpu-hub-1 --extend-hours 4 --auto-relay --relay-lead 1.5

# 派发后台训练任务并自动纯 HTTP 追踪日志
./colab-hub dispatch --session gpu-hub-1 --title "LoRA 微调" --cmd "python3 -u train.py" --source-ai Codex

# 24h 接力交接完毕后安全停掉旧卡止损
./colab-hub handoffs
./colab-hub complete-relay <handoffId>

# 无损热重载本机守护进程（保留全部锁卡状态）
./colab-hub reload
```

---

## 隐私与安全设计

- **纯本地回环**：默认仅监听 `127.0.0.1`，不向任何第三方服务器上报遥测、日志或账号信息。
- **凭证零入库**：Colab OAuth 认证完全复用本机官方 `colab` CLI 凭证；所有用户配置与运行态均默认存于 `~/.colab-gpu-hub/`（仓库外），`.env`、`config.json`、`state.json` 均已加入 `.gitignore`。
- **内置防泄密扫描**：随时可运行 `npm run check:secrets` 校验源码不含个人路径、用户名、Token 或私钥。

---

## 测试与质量保障

所有测试均基于内置零算力 Mock `colab` 桩运行，**不消耗任何真实 CU，无需外网或登录凭证**：

```bash
npm run check:secrets   # 防敏感信息/个人路径泄露扫描
npm run build           # 构建单文件前端与便携服务端产物
npm run verify          # 全量单元 + 真实守护进程闭环 + 24h 接力 + 配置系统 + HIG 静态守护验证
```

---

## 目录结构

```text
colab-gpu-hub/
├── assets/                 # 品牌图标
├── plugin-files/           # Antigravity 插件元信息、Skill 与协作规则模板
├── scripts/
│   ├── setup.mjs           # 跨平台全自动化安装与配置向导
│   ├── check-secrets.mjs   # 仓库敏感信息与个人路径防泄密扫描
│   └── verify.mjs          # 零算力端到端自动化验证套件
├── src/
│   ├── catalog.mjs         # Colab 多卡规格目录与实测合并
│   ├── config.mjs          # 统一配置加载、校验、.env 解析与原子落盘
│   ├── colab-cli.mjs       # colab CLI 探测、解析与错误压缩
│   ├── daemon.mjs          # 本地共享守护进程（抢卡/保活/安全阀/24h接力/HTTP+SSE）
│   ├── daemon-client.mjs   # 守护进程自动拉起与无损热重载客户端
│   ├── mcp-server.mjs      # MCP App & 工具服务端
│   └── cli.mjs             # 跨平台统一 CLI 入口
├── ui/                     # Apple HIG 风格零框架原生前端（Tokens / Motion / Store / API）
├── build.mjs               # esbuild 打包与便携插件部署脚本
├── config.example.json     # 可填写 JSON 配置模板
├── .env.example            # 可填写环境变量模板
├── colab-hub / colab-hub.cmd  # 跨平台 CLI 启动入口
└── setup.sh / setup.ps1    # 跨平台一键初始化入口
```

---

## License

本项目采用 [MIT License](LICENSE) 开源。
