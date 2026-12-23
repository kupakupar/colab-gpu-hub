import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadConfig } from "./config.mjs";
import { callDaemon, DAEMON_BASE, getExpectedBuildId, reloadDaemon } from "./daemon-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const APP_URI = "ui://colab-gpu-hub/app.html";

function parseSourceAiArg() {
  const idx = process.argv.indexOf("--source-ai");
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  if (process.env.COLAB_HUB_SOURCE_AI) return process.env.COLAB_HUB_SOURCE_AI;
  return loadConfig({ projectRoot: PROJECT_ROOT }).sourceAi || "Antigravity";
}

const DEFAULT_SOURCE_AI = parseSourceAiArg();

function loadAppHtml() {
  const candidates = [
    process.env.COLAB_HUB_APP_HTML,
    path.join(PROJECT_ROOT, "dist", "mcp-app.html"),
    path.join(PROJECT_ROOT, "mcp-app.html"),
    path.join(PROJECT_ROOT, "ui", "index.html"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return "<!doctype html><html><body><h3>Colab GPU Hub UI 尚未构建，请运行 npm run build。</h3></body></html>";
}

function fmtAgeMin(iso) {
  if (!iso) return null;
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  return Number.isFinite(min) && min >= 0 ? min : null;
}

function enrichBuildState(st) {
  const expectedBuildId = getExpectedBuildId();
  const daemonStale = Boolean(expectedBuildId && st?.buildId && st.buildId !== expectedBuildId);
  return {
    ...st,
    expectedBuildId,
    daemonStale,
  };
}

function formatPendingRelayBanner(handoffs = []) {
  const ready = (handoffs || []).filter((h) => h && h.status === "ready_for_handoff");
  if (!ready.length) return "";
  return ready.map((h) =>
    `🚨【24h 接力新卡已就绪 — 请立即执行交接并在交接完毕后停旧卡】\n` +
    `工单 ${h.id}：旧卡 '${h.sourceSession}' → 已就绪新卡 '${h.targetSession}'（已自动锁卡）。\n` +
    `请立即：① 将旧卡 '${h.sourceSession}' 最新权重/产物迁至新卡 '${h.targetSession}'；② 在新卡 '${h.targetSession}' 拉起续跑并确认稳态；③ 交接确认完毕后务必调用 complete_gpu_relay({ handoffId: "${h.id}", stopOldSession: true }) 自动解锁停掉旧卡 '${h.sourceSession}' 止损！`
  ).join("\n\n");
}

function summarizeStateText(st) {
  const bal = st.usage?.balance !== null && st.usage?.balance !== undefined ? `${st.usage.balance} CU` : "未知";
  const rate = st.usage?.ratePerHr !== null && st.usage?.ratePerHr !== undefined ? `${st.usage.ratePerHr}/hr` : "0.00/hr";
  const remH = st.usage?.remainingBalanceHours ? `（约可续航 ${st.usage.remainingBalanceHours}h）` : "";
  const activeSessions = (st.sessions || []).filter((s) => s.active);
  const lockedCount = activeSessions.filter((s) => s.locked).length;
  const runningTasks = (st.tasks || []).filter((t) => t.status === "running");
  const relayBanner = formatPendingRelayBanner(st.pendingRelayHandoffs || st.relayHandoffs);
  const lines = [];
  if (relayBanner) {
    lines.push(relayBanner, "");
  }
  lines.push(
    `Colab GPU Hub v${st.version || "1.1.0"} 状态（独立网页控制台：${st.webUrl || DAEMON_BASE}）`,
    `- 算力余额：${bal} | 实时消耗：${rate}${remH} | 在线实例：${activeSessions.length}（已锁卡：${lockedCount}）`,
    `- 抢卡队列：${st.sniper?.running ? `运行中 [第 ${st.sniper.round}/${st.sniper.maxRounds} 轮 · ${st.sniper.queue.join(" > ")} -> ${st.sniper.sessionName}]` : `空闲（建议下次会话名：${st.suggestedSessionName || "gpu-hub-1"}；上次结果：${st.sniper?.result || "无"}）`}`
  );
  if (st.daemonStale) {
    lines.push("- 提示：磁盘守护进程版本较新，可调用 reload_daemon 或 `colab-hub reload` 无损热重载（保留全部锁卡）。");
  }
  if (activeSessions.length) {
    lines.push("- 在线显卡实例：");
    for (const s of activeSessions) {
      const gpu = s.hardwareProbe?.gpuName || s.hardware;
      const util = s.hardwareProbe?.gpuUtilPct !== undefined ? ` GPU ${s.hardwareProbe.gpuUtilPct}%` : "";
      const vram = s.hardwareProbe?.vramUsedMb !== undefined
        ? ` VRAM ${Math.round(s.hardwareProbe.vramUsedMb / 1024 * 10) / 10}/${s.hardwareProbe.vramTotalGb || "?"}GB`
        : "";
      const cuNote = s.locked && s.lockInfo
        ? ` · 单卡已耗 ~${(s.lockInfo.estimatedCuSpent || 0).toFixed(1)}${s.lockInfo.maxCu > 0 ? `/${s.lockInfo.maxCu}` : ""} CU`
        : "";
      const vmNote = s.vmLifecycle
        ? ` · 距24h回收剩 ${s.vmLifecycle.remainingHours}h${s.lockInfo?.autoRelay ? ` (满${Math.round((24 - (s.lockInfo.relayLeadHours ?? 1.5)) * 10) / 10}h自动接力)` : ""}`
        : "";
      const lockLabel = s.locked ? "🔒已锁卡" : "未锁卡";
      lines.push(`  • ${s.name} (${gpu}${util}${vram}${cuNote}${vmNote}) [${lockLabel}]`);
    }
  }
  if (runningTasks.length) {
    lines.push("- 正在运行的 AI 任务：");
    for (const t of runningTasks.slice(0, 10)) {
      const ageMin = fmtAgeMin(t.updatedAt);
      const staleTag = ageMin !== null && ageMin >= 10 ? ` [静默 ${ageMin}m]` : "";
      lines.push(`  • [${t.sourceAi}] ${t.title} (id=${t.id}) @ ${t.sessionName || "GPU"} (PID=${t.remotePid || "外部"})${staleTag} · ${t.progressText || t.status}`);
    }
  }
  return lines.join("\n");
}

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Colab GPU 抢卡台" },
      { type: "global", title: "Colab GPU 抢卡台" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const server = new McpServer(
  { name: "colab-gpu-hub", version: "1.1.0" },
  { capabilities: { tools: {}, resources: {} } }
);

server.registerResource(
  "colab-gpu-hub-ui",
  APP_URI,
  {
    title: "Colab GPU 抢卡与跨 AI 调度台",
    description: "可视化多卡规格看板、优先级抢卡队列、保活锁卡保护与跨 AI 任务调度面板",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  })
);

server.registerTool(
  "open_gpu_hub",
  {
    title: "打开 Colab GPU 抢卡台",
    description:
      "打开 Colab GPU Hub 可视化面板（支持多卡规格对比、优先级自动抢卡、保活锁卡与在线改阀、纯 HTTP 任务日志追踪及一键复制跨 AI 接入文案）。",
    inputSchema: {
      refresh: z.boolean().optional().describe("是否在打开前立即刷新 Colab 会话与额度"),
      tab: z.enum(["snipe", "sessions", "tasks", "connect", "settings"]).optional().describe("默认聚焦的标签页"),
    },
    _meta: PANE_META,
  },
  async (args = {}) => {
    const res = await callDaemon(args.refresh ? "refresh" : "get_state", { probeNew: Boolean(args.refresh) });
    const st = enrichBuildState(res.state || {});
    return {
      content: [{ type: "text", text: summarizeStateText(st) }],
      structuredContent: {
        ...st,
        defaultTab: args.tab || "snipe",
        defaultSourceAi: DEFAULT_SOURCE_AI,
      },
    };
  }
);

server.registerTool(
  "app_action",
  {
    title: "UI 内部守护进程调用",
    description: "仅供 MCP App 界面内部调用本地共享守护进程动作。",
    inputSchema: {
      action: z.string(),
      params: z.record(z.any()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, params }) => {
    if (action === "reload_daemon") {
      const reloaded = await reloadDaemon();
      const stRes = reloaded.ok ? await callDaemon("get_state", {}) : null;
      const out = {
        ...reloaded,
        state: stRes?.state ? enrichBuildState(stRes.state) : undefined,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(out) }],
        structuredContent: out,
      };
    }
    const mergedParams = { sourceAi: DEFAULT_SOURCE_AI, ...(params || {}) };
    const result = await callDaemon(action, mergedParams, 65000);
    if (result?.state) {
      result.state = enrichBuildState(result.state);
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }
);

server.registerTool(
  "gpu_catalog_and_status",
  {
    title: "查询多卡规格、在线实例与 AI 任务状态",
    description:
      "查询 Colab 全部可选 GPU/TPU 规格、CU 余额与续航预估、在线会话及单卡消耗/锁卡状态、抢卡队列进度、以及所有本机 AI 派发的 GPU 任务（含 taskId）。",
    inputSchema: {
      refresh: z.boolean().optional().describe("是否向 Colab 实时刷新会话和余额"),
    },
  },
  async ({ refresh } = {}) => {
    const res = await callDaemon(refresh ? "refresh" : "get_state", { probeNew: Boolean(refresh) });
    const st = enrichBuildState(res.state || {});
    // Keep MCP structuredContent concise for LLM context
    const { catalog: _cat, ...compact } = st;
    return {
      content: [{ type: "text", text: summarizeStateText(st) }],
      structuredContent: {
        ...compact,
        catalogIds: (st.catalog || []).map((c) => `${c.id}(${c.vram}, ${c.cuRate})`),
      },
    };
  }
);

server.registerTool(
  "start_gpu_snipe",
  {
    title: "启动多卡优先级自动抢卡",
    description:
      "在共享后台守护进程中启动多卡优先级循环抢卡（可选 G4, H100, A100_HM, A100, L4, T4_HM, T4, V6E1, V5E1），支持自动建议空闲会话名、429 指数退避、抢到后自动保活锁卡与安全阀。",
    inputSchema: {
      queue: z.array(z.string()).min(1).describe("按优先级排序的卡种 ID 列表，例如 ['G4', 'H100', 'A100_HM']"),
      sessionName: z.string().optional().describe("Colab 会话名（不填则自动分配下一个空闲 gpu-hub-N）"),
      intervalSec: z.number().optional().describe("每轮失败重试间隔秒数（2–600），默认 8"),
      maxRounds: z.number().optional().describe("最大重试轮次（1–500），默认 40"),
      autoLock: z.boolean().optional().describe("抢到后是否自动锁卡保活，默认 true"),
      lockMaxHours: z.number().optional().describe("锁卡最长小时安全阀（0 表示不限），默认 8"),
      lockMaxCu: z.number().optional().describe("单卡最多消耗 CU 安全阀（0 表示不限），默认 120"),
      sourceAi: z.string().optional().describe("发起抢卡的 AI 名称"),
      taskHint: z.string().optional().describe("计划在该卡运行的任务简要说明"),
    },
  },
  async (params) => {
    const res = await callDaemon("start_snipe", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已启动后台抢卡队列 [${(res.sniper?.queue || []).join(" > ")}] -> 会话 '${res.sniper?.sessionName}'` : `启动失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "stop_gpu_snipe",
  {
    title: "停止正在进行的抢卡队列",
    description: "立即中断后台运行中的 Colab 多卡抢占队列。",
    inputSchema: {},
  },
  async () => {
    const res = await callDaemon("stop_snipe", { sourceAi: DEFAULT_SOURCE_AI });
    return {
      content: [{ type: "text", text: res.ok ? "已停止后台抢卡队列。" : `停止失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "probe_gpu_session",
  {
    title: "探测在线 GPU 实机硬件与显存/内存利用率",
    description: "对指定在线 Colab 会话执行实机探测（GPU 型号、显存、利用率、CPU、内存、PyTorch 版本），按会话串行执行不抢内核。",
    inputSchema: {
      sessionName: z.string().describe("在线 Colab 会话名"),
    },
  },
  async ({ sessionName }) => {
    const res = await callDaemon("probe_session", { sessionName });
    const p = res.probe;
    const msg = res.ok && p
      ? `实机探测 '${sessionName}'：${p.gpuName || "GPU"} · GPU ${p.gpuUtilPct ?? "--"}% · VRAM ${p.vramUsedMb ? (p.vramUsedMb / 1024).toFixed(1) : "--"}/${p.vramTotalGb || "--"}GB · RAM ${p.ramUsedGb ?? "--"}/${p.ramTotalGb ?? "--"}GiB · ${p.cpuCount || "?"} vCPU`
      : `探测失败：${res.error}`;
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "lock_gpu_session",
  {
    title: "锁住已分配的 GPU 实例（保活 + 防误停）",
    description:
      "对指定在线 Colab 会话开启锁卡保护（若已锁定则无缝热更新安全阀策略不断锁）：定时心跳防空闲回收、拦截普通停机，按单卡独立估算消耗执行 maxCu 安全阀。",
    inputSchema: {
      sessionName: z.string().describe("要锁定的 Colab 会话名"),
      reason: z.string().optional().describe("锁卡原因或用途备注"),
      heartbeatIntervalSec: z.number().optional().describe("保活心跳间隔秒数，默认 120"),
      maxHours: z.number().optional().describe("最长锁定时长（小时），0 为不限"),
      extendHours: z.number().optional().describe("在当前锁定时长基础上追加的小时数（如 4 或 8）"),
      maxCu: z.number().optional().describe("单卡最大估算消耗 CU 上限，0 为不限"),
      autoRegrab: z.boolean().optional().describe("若会话意外断开是否自动重抢，默认 false"),
      autoRelay: z.boolean().optional().describe("是否在接近 Google 24h 硬回收前自动提前抢占接力新卡，默认 false"),
      relayLeadHours: z.number().optional().describe("提前多少小时触发自动接力抢卡（默认 1.5，即满 22.5h 开抢）"),
      sourceAi: z.string().optional().describe("执行锁卡的 AI 名称"),
    },
  },
  async (params) => {
    const res = await callDaemon("lock_session", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已锁定/更新会话 '${params.sessionName}' 的保活策略。` : `锁卡失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "update_gpu_lock",
  {
    title: "在线调整已锁卡的安全阀或快捷续期",
    description: "在不解锁、不断心跳的前提下直接续期（extendHours）或修改已锁卡的 maxHours / maxCu / 心跳间隔 / 自动重抢配置。",
    inputSchema: {
      sessionName: z.string().describe("已锁定的 Colab 会话名"),
      extendHours: z.number().optional().describe("快捷追加锁定小时数（如 4、8）"),
      maxHours: z.number().optional().describe("新的最长锁定时长上限（小时，0=不限）"),
      maxCu: z.number().optional().describe("新的单卡 CU 预算上限（0=不限）"),
      heartbeatIntervalSec: z.number().optional().describe("新的保活心跳间隔秒数（>=30）"),
      autoRegrab: z.boolean().optional().describe("是否开启断线自动重抢"),
      autoRelay: z.boolean().optional().describe("是否开启 24h 到期前自动提前抢接力卡"),
      relayLeadHours: z.number().optional().describe("提前多少小时触发自动接力抢卡（0.5–6，默认 1.5）"),
      reason: z.string().optional().describe("更新备注"),
      sourceAi: z.string().optional(),
    },
  },
  async (params) => {
    const res = await callDaemon("update_lock", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    const li = res.session?.lockInfo;
    return {
      content: [
        {
          type: "text",
          text: res.ok
            ? `已在线更新 '${params.sessionName}' 锁卡策略：时长阀 ${li?.maxHours ? `${li.maxHours}h` : "不限"} · 单卡预算阀 ${li?.maxCu ? `${li.maxCu} CU` : "不限"} · 心跳 ${li?.heartbeatIntervalSec}s${li?.autoRelay ? ` · 满 ${(24 - (li.relayLeadHours ?? 1.5)).toFixed(1)}h 自动接力` : ""}。`
            : `更新失败：${res.error}`,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "relay_gpu_session",
  {
    title: "提前抢新卡接力（防 24h 强回收断档）",
    description: "在不中断当前旧卡的前提下，立即按同规格优先队列开抢一张新的接力显卡并自动锁卡，供长训任务在 24h 硬上限前无缝切换。",
    inputSchema: {
      sessionName: z.string().describe("需要接力的现有在线会话名（旧卡不会被停机）"),
      targetSessionName: z.string().optional().describe("新接力卡的会话名（留空自动分配下一个空闲 gpu-hub-N）"),
      queue: z.array(z.string()).optional().describe("可选覆盖卡种队列，默认优先旧卡同规格"),
      maxHours: z.number().optional().describe("新卡锁卡时长上限（默认 ≤23h）"),
      maxCu: z.number().optional().describe("新卡单卡 CU 预算上限"),
      sourceAi: z.string().optional(),
    },
  },
  async (params) => {
    const res = await callDaemon("relay_session", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [
        {
          type: "text",
          text: res.ok
            ? `已为 '${params.sessionName}' 启动 24h 接力抢卡 → '${res.targetSession}'（旧卡保持运行，抢到后将自动锁卡）。`
            : `启动接力失败：${res.error}`,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "complete_gpu_relay",
  {
    title: "确认 24h 接力交接完毕并自动停掉旧卡",
    description:
      "在原会话确认已将权重/任务迁移到新接力卡且新卡跑稳后调用：自动安全解锁并停机释放旧卡（绝不误停新卡），把 24h 接力工单标记为已完成以停止双卡计费。",
    inputSchema: {
      handoffId: z.string().optional().describe("接力工单 ID（如 relay-xxxx；留空自动匹配当前待交接工单）"),
      sourceSession: z.string().optional().describe("旧卡会话名（可选，辅助匹配）"),
      stopOldSession: z.boolean().optional().describe("是否在确认交接后自动解锁并停掉旧卡，默认 true"),
      forceWithoutTarget: z.boolean().optional().describe("即使新卡不在线也强制停旧卡（默认 false 安全拦截）"),
      sourceAi: z.string().optional(),
    },
  },
  async (params) => {
    const res = await callDaemon("complete_relay", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [
        {
          type: "text",
          text: res.ok
            ? (res.oldStopped
                ? `已完成接力工单 '${res.handoff?.id}'（${res.handoff?.sourceSession} → ${res.handoff?.targetSession}），旧卡已安全解锁停机止损。`
                : `已标记接力工单 '${res.handoff?.id}' 完成（旧卡 '${res.handoff?.sourceSession}' 已保留）。`)
            : `完成接力失败：${res.error}`,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "unlock_gpu_session",
  {
    title: "解锁 GPU 实例",
    description: "解除指定 Colab 会话的锁卡保护与心跳保活（解锁后才允许停机释放）。",
    inputSchema: {
      sessionName: z.string().describe("要解锁的 Colab 会话名"),
      sourceAi: z.string().optional().describe("执行解锁的 AI 名称"),
    },
  },
  async (params) => {
    const res = await callDaemon("unlock_session", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已解锁会话 '${params.sessionName}'。` : `解锁失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "stop_gpu_session",
  {
    title: "停止并释放 GPU 实例",
    description: "停止指定 Colab 会话以停止计费。若该会话已开启锁卡保护，默认会被拒绝，必须先解锁或显式传 force=true。",
    inputSchema: {
      sessionName: z.string().describe("要停止的 Colab 会话名"),
      force: z.boolean().optional().describe("是否强制解锁并停机（默认 false）"),
      sourceAi: z.string().optional().describe("操作来源 AI"),
    },
  },
  async (params) => {
    const res = await callDaemon("stop_session", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已停止并释放会话 '${params.sessionName}'。` : `停机被拒绝或失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "dispatch_gpu_task",
  {
    title: "派发任务到云端 GPU 并纯 HTTP 自动追踪日志",
    description:
      "向指定 Colab GPU 会话后台派发一条命令/训练/推理任务，默认通过纯 HTTP `colab download` 定期拉取日志与退出码（零 WebSocket 冲突），并在可视化看板实时展示。",
    inputSchema: {
      sessionName: z.string().describe("目标在线 Colab 会话名"),
      title: z.string().describe("任务简短标题"),
      description: z.string().optional().describe("任务详细说明"),
      command: z.string().describe("要在云端 GPU 上后台运行的 bash 命令"),
      workdir: z.string().optional().describe("远端工作目录，默认 /content"),
      pollMode: z.enum(["download", "exec", "push"]).optional().describe("日志轮询模式：默认 download（纯 HTTP 零侵入）"),
      sourceAi: z.string().optional().describe("派发该任务的 AI 名称"),
    },
  },
  async (params) => {
    const res = await callDaemon("dispatch_task", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [
        {
          type: "text",
          text: res.ok
            ? `已由 [${res.task.sourceAi}] 派发任务 '${res.task.title}' (id=${res.task.id}, PID=${res.task.remotePid}, poll=${res.task.pollMode}) 到 '${res.task.sessionName}'。`
            : `派发失败：${res.error}`,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "register_gpu_task",
  {
    title: "登记外部发起的 GPU 任务到可视化看板",
    description:
      "当本地 AI 或脚本已自行启动云端任务时，登记到共享看板；若提供 logPath/rcPath 默认用纯 HTTP `colab download` 自动拉取最新进度，也可设 pollMode='push' 自行推送。",
    inputSchema: {
      id: z.string().optional().describe("自定义任务 ID（同 ID 会覆盖更新）"),
      sessionName: z.string().describe("绑定的 Colab 会话名"),
      title: z.string().describe("任务标题"),
      description: z.string().optional().describe("任务详细描述"),
      command: z.string().optional().describe("对应命令摘要"),
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).optional(),
      remotePid: z.number().optional(),
      logPath: z.string().optional().describe("远端日志路径（默认纯 HTTP 下载拉取）"),
      rcPath: z.string().optional().describe("远端退出码文件路径"),
      pollMode: z.enum(["download", "exec", "push"]).optional().describe("日志轮询方式：download（默认）/ exec / push"),
      progressText: z.string().optional(),
      sourceAi: z.string().optional().describe("派发任务的 AI 名称"),
    },
  },
  async (params) => {
    const res = await callDaemon("register_task", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已登记任务 '${res.task.title}' (id=${res.task.id}, poll=${res.task.pollMode}) [${res.task.sourceAi}]。` : `登记失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "update_gpu_task",
  {
    title: "更新已登记的 GPU 任务状态或进度",
    description: "更新看板上已有任务的状态、进度文字、日志尾部或退出码。",
    inputSchema: {
      taskId: z.string().describe("任务 ID"),
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).optional(),
      progressText: z.string().optional(),
      logTail: z.string().optional(),
      exitCode: z.number().optional(),
    },
  },
  async (params) => {
    const res = await callDaemon("update_task", params);
    const relayAlert = formatPendingRelayBanner(res.pendingRelayHandoffs);
    const baseTxt = res.ok ? `已更新任务 ${params.taskId} -> ${res.task.status}` : `更新失败：${res.error}`;
    return {
      content: [{ type: "text", text: relayAlert ? `${relayAlert}\n\n${baseTxt}` : baseTxt }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "poll_gpu_task",
  {
    title: "立即拉取远端 GPU 任务最新日志与状态",
    description: "立即触发一次纯 HTTP（或已配置方式）日志与退出码拉取，刷新看板任务进度。",
    inputSchema: {
      taskId: z.string().describe("任务 ID"),
    },
  },
  async ({ taskId }) => {
    const res = await callDaemon("poll_task", { taskId });
    const relayAlert = formatPendingRelayBanner(res.pendingRelayHandoffs);
    const baseTxt = res.ok
      ? `已刷新任务 ${taskId} (${res.task.status})：${res.task.progressText || "暂无新输出"}`
      : `拉取失败：${res.error}`;
    return {
      content: [
        {
          type: "text",
          text: relayAlert ? `${relayAlert}\n\n${baseTxt}` : baseTxt,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "cancel_gpu_task",
  {
    title: "终止运行中的云端 GPU 任务",
    description: "向远端任务进程组发送 SIGTERM 并在看板中标记为已终止。",
    inputSchema: {
      taskId: z.string().describe("要终止的任务 ID"),
      sourceAi: z.string().optional(),
    },
  },
  async (params) => {
    const res = await callDaemon("cancel_task", {
      ...params,
      sourceAi: params.sourceAi || DEFAULT_SOURCE_AI,
    });
    return {
      content: [{ type: "text", text: res.ok ? `已终止任务 ${params.taskId}。` : `终止失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "delete_gpu_task",
  {
    title: "删除单条看板任务记录",
    description: "从看板历史中删除指定的任务记录（不停止远端进程；如需终止请用 cancel_gpu_task）。",
    inputSchema: {
      taskId: z.string().describe("要删除的任务 ID"),
    },
  },
  async ({ taskId }) => {
    const res = await callDaemon("delete_task", { taskId });
    return {
      content: [{ type: "text", text: res.ok ? `已删除任务记录 ${taskId}。` : `删除失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "clear_finished_tasks",
  {
    title: "一键清理已结束的历史任务",
    description: "批量清理看板中所有已成功、失败或已取消的历史任务记录，仅保留运行中与排队中任务。",
    inputSchema: {},
  },
  async () => {
    const res = await callDaemon("clear_finished_tasks", {});
    return {
      content: [{ type: "text", text: res.ok ? `已清理 ${res.removed} 条历史任务，剩余 ${res.remaining} 条活跃任务。` : `清理失败：${res.error}` }],
      structuredContent: res,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
