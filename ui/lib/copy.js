export const SNIPE_PRESETS = [
  { id: "quick", label: "短期压测", desc: "2h · 30 CU", maxHours: 2, maxCu: 30 },
  { id: "standard", label: "常规训练", desc: "8h · 120 CU", maxHours: 8, maxCu: 120 },
  { id: "overnight", label: "通宵长训", desc: "23h · 300 CU", maxHours: 23, maxCu: 300 },
  { id: "unlimited", label: "不设上限", desc: "手动停机", maxHours: 0, maxCu: 0 },
];

export const SNIPE_PACES = [
  { id: "turbo", label: "极速抢卡", desc: "3s · 秒切备选", intervalSec: 3, maxRounds: 60 },
  { id: "balanced", label: "均衡推荐", desc: "8s · 快速降级", intervalSec: 8, maxRounds: 40 },
  { id: "gentle", label: "温和守候", desc: "20s · 低频轮询", intervalSec: 20, maxRounds: 30 },
];

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function fmtRelTime(iso, nowMs = Date.now()) {
  if (!iso) return "--";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "--";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分${sec % 60}秒前`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}小时${m}分前`;
}

export function fmtDuration(startIso, endIso = null, nowMs = Date.now()) {
  if (!startIso) return "--";
  const startMs = Date.parse(startIso);
  const endMs = endIso ? Date.parse(endIso) : nowMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "--";
  const sec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
  return `${Math.floor(sec / 3600)}小时${Math.floor((sec % 3600) / 60)}分`;
}

export function fmtClockTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function aiClass(sourceAi = "") {
  const s = String(sourceAi).toLowerCase();
  if (s.includes("antigravity")) return "ai-antigravity";
  if (s.includes("codex")) return "ai-codex";
  if (s.includes("claude")) return "ai-claude";
  return "ai-other";
}

export function statusMeta(st) {
  switch (st) {
    case "running": return { text: "运行中", cls: "running" };
    case "succeeded": return { text: "正常结束", cls: "locked" };
    case "failed": return { text: "异常退出", cls: "danger" };
    case "cancelled": return { text: "已终止", cls: "warn" };
    default: return { text: "排队中", cls: "idle" };
  }
}

export function pollModeLabel(mode) {
  if (mode === "download") return "自动拉取日志";
  if (mode === "exec") return "兼容轮询";
  return "外部上报";
}

export function formatExitCode(exitCode) {
  if (exitCode === null || exitCode === undefined) return "";
  return Number(exitCode) === 0 ? "正常退出" : `异常退出（退出码 ${exitCode}）`;
}

export function normalizeErrorMessage(errOrText, fallback = "操作未能完成，请稍后重试") {
  if (errOrText && typeof errOrText === "object" && errOrText.name === "AbortError") {
    return "请求超时，请检查本地后台服务是否正常后重试";
  }
  const raw = typeof errOrText === "string"
    ? errOrText
    : (errOrText?.message || errOrText?.error || "");
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  if (/AbortError|aborted|timed?\s*out|timeout/i.test(clean)) {
    return "请求超时，请检查本地后台服务是否正常后重试";
  }
  if (/Failed to fetch|NetworkError|ECONNREFUSED|Load failed|fetch failed/i.test(clean)) {
    return "无法连接本地后台服务，请确认服务正在运行后重试";
  }
  if (/Unexpected token|JSON\.parse|is not valid JSON/i.test(clean)) {
    return "后台返回了无法识别的响应，请刷新重试";
  }
  return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
}

export function actionSuccessMessage(act, sessionName) {
  switch (act) {
    case "lock":
      return `已锁定显卡 ${sessionName}，保活保护已开启`;
    case "save_lock":
      return `已更新 ${sessionName} 的安全阀策略`;
    case "extend_4h":
      return `已为 ${sessionName} 续期 4 小时（锁卡未中断）`;
    case "extend_8h":
      return `已为 ${sessionName} 续期 8 小时（锁卡未中断）`;
    case "unlock":
      return `已解锁 ${sessionName}，现允许停机释放`;
    case "probe":
      return `已完成 ${sessionName} 的实机硬件探测`;
    case "relay":
      return `已为 ${sessionName} 启动 24h 接力抢卡（旧卡保持运行）`;
    case "stop":
      return `已停机并释放 ${sessionName}`;
    case "confirm_force_stop":
      return `已强制解锁并停机 ${sessionName}`;
    default:
      return `已完成对 ${sessionName} 的操作`;
  }
}

export function deriveDefaultTaskTitle(command = "") {
  const cleaned = String(command || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  const pyScript = cleaned.match(/([A-Za-z0-9_.-]+\.(?:py|sh))/);
  if (pyScript) return `运行 ${pyScript[1]}`;
  return cleaned.length > 32 ? `${cleaned.slice(0, 32)}...` : cleaned;
}

export function estimateSnipeBudget(catalog = [], queue = [], { autoLock = true, maxHours = 8, maxCu = 120 } = {}) {
  if (!queue.length) {
    return {
      level: "warn",
      text: "请先在上方点击选择至少一种目标显卡",
    };
  }
  const primaryId = queue[0];
  const spec = catalog.find((c) => c.id === primaryId);
  const name = spec?.shortName || primaryId;
  const rate = Number(spec?.cuEstimate || 0);
  const rateTxt = rate > 0 ? `约 ${rate.toFixed(2)} CU/hr` : (spec?.cuRate || "按实时费率计费");

  if (!autoLock) {
    return {
      level: "warn",
      text: `首选 ${name}（${rateTxt}）· 未开启自动锁卡，抢到后空闲过久可能被自动回收`,
    };
  }

  const h = Number(maxHours || 0);
  const cu = Number(maxCu || 0);
  const valveParts = [];
  valveParts.push(h > 0 ? `最长 ${h}h` : "时长不限");
  valveParts.push(cu > 0 ? `单卡上限 ${cu} CU` : "预算不限");

  let estCapTxt = "";
  if (rate > 0) {
    const byHours = h > 0 ? h * rate : Infinity;
    const byCu = cu > 0 ? cu : Infinity;
    const cap = Math.min(byHours, byCu);
    if (Number.isFinite(cap)) {
      estCapTxt = `（预计单卡最高消耗约 ${cap.toFixed(1)} CU）`;
    }
  }

  return {
    level: "ok",
    text: `首选 ${name}（${rateTxt}）· 抢到后自动锁卡：${valveParts.join(" / ")}${estCapTxt}`,
  };
}

export function buildAiHandoffPrompt(state, { targetAi = "Codex", includeLive = true } = {}) {
  const url = state?.webUrl || "http://127.0.0.1:47920";
  const cliPath = state?.cliPath || "colab-hub.cmd";
  const aiName = targetAi || "Codex";
  const activeSessions = (state?.sessions || []).filter((s) => s.active);
  const runningTasks = (state?.tasks || []).filter((t) => t.status === "running");
  const demoSess = activeSessions[0]?.name || "gpu-hub-1";
  const nextSess = state?.suggestedSessionName || "gpu-hub-2";
  const safeSlug = aiName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "ai";

  let liveBlock = "";
  if (includeLive) {
    const bal = state?.usage?.balance !== null && state?.usage?.balance !== undefined
      ? `${Number(state.usage.balance).toFixed(2)} CU`
      : "未知";
    const rate = state?.usage?.ratePerHr !== null && state?.usage?.ratePerHr !== undefined
      ? `${Number(state.usage.ratePerHr).toFixed(2)} CU/hr`
      : "0.00 CU/hr";
    const remTxt = state?.usage?.remainingBalanceHours ? `（预计可续航 ~${state.usage.remainingBalanceHours}h）` : "";
    const sessLines = activeSessions.length
      ? activeSessions.map((s) => {
          const gpu = s.hardwareProbe?.gpuName || s.hardware;
          const lockTxt = s.locked ? "已锁卡，禁止擅自停机" : "未锁卡";
          return `  - 会话 \`${s.name}\`：${gpu}（${lockTxt}）`;
        }).join("\n")
      : "  - 当前暂无在线显卡，如需使用请先用下方 `snipe` 命令抢卡";
    const taskLines = runningTasks.length
      ? "\n- 当前运行中任务（请勿干扰或覆盖其目录）：\n" + runningTasks.slice(0, 6).map((t) =>
          `  - [${t.sourceAi}] ${t.title} (id=${t.id}) @ \`${t.sessionName || "GPU"}\`（${t.progressText || "运行中"}）`
        ).join("\n")
      : "";
    liveBlock = `\n### 当前实时状态快照\n- 算力余额：${bal}（实时费率 ${rate}${remTxt}）\n- 在线显卡：\n${sessLines}${taskLines}\n`;
  }

  return `本机已经部署好 Colab 云端 GPU 调度中枢（Colab GPU Hub v${state?.version || "1.1.0"}）与已登录 OAuth 的 \`colab\` CLI，无需安装额外插件或修改你的配置文件，按下面方式即可直接连接云端显卡并在看板同步进度：
${liveBlock}
### 1. 服务入口与实时查询
- 本地 HTTP API & 实时看板：\`${url}\`
- 统一 CLI 包装脚本（已校验存在）：\`${cliPath}\`
- 查看最新在线显卡、锁卡状态、CU 余额与当前各 AI 任务：
  - CLI：\`"${cliPath}" status --refresh\`
  - HTTP：\`GET ${url}/api/state\`

### 2. 派发任务到云端 GPU（推荐：默认纯 HTTP 下载拉日志，零 WebSocket 冲突）
- 直接在云端后台跑 Bash 命令（自动记录 PID、每 30 秒通过纯 HTTP 拉取日志尾部与退出码）：
  \`\`\`powershell
  & "${cliPath}" dispatch --session ${demoSess} --title "任务名称" --workdir /content/${safeSlug}_work --cmd "你的 bash 命令" --source-ai "${aiName}"
  \`\`\`
- 或调用本地 HTTP API \`POST ${url}/api/action\`（支持嵌套 \`params\` 或扁平 JSON）：
  \`{"action":"dispatch_task","sessionName":"${demoSess}","title":"任务名称","workdir":"/content/${safeSlug}_work","command":"你的 bash 命令","sourceAi":"${aiName}"}\`
- 若你自行拉起脚本，用 \`register-task\` / \`update-task\` 上报看板（传 \`--log-path\` 与 \`--rc-path\` 即自动纯 HTTP 托管）：
  \`& "${cliPath}" register-task --session ${demoSess} --title "任务名称" --log-path "/content/xxx.log" --rc-path "/content/xxx.rc" --progress "已启动" --source-ai "${aiName}"\`
  \`& "${cliPath}" update-task <taskId> --status running|succeeded|failed --progress "最新进度"\`

### 3. 传文件、直连执行与抢卡/调安全阀
- 上传/下载文件：\`colab upload -s ${demoSess} <本地文件> <远端路径>\` / \`colab download -s ${demoSess} <远端路径> <本地文件>\`（大文件建议按 35 MB 分片上传再合并）
- 直连执行：\`colab exec -s ${demoSess} --timeout 60\`（注意：标准输入默认执行 **Python** 代码而非 Bash；长任务优先用上面的 \`dispatch\`）
- 需要新开卡/按优先级抢卡并自动锁卡保活（推荐空闲会话名 \`${nextSess}\`）：
  \`& "${cliPath}" snipe --queue G4,H100,A100_HM --session ${nextSess} --max-hours 8 --max-cu 120 --source-ai "${aiName}"\`
- 在线续期/调整已锁卡安全阀（不断锁）：
  \`& "${cliPath}" update-lock ${demoSess} --extend-hours 4 --max-cu 240\`

### 4. 协同安全规则（务必遵守）
1. **先查后用**：操作前先执行 \`status --refresh\` 查看各卡显存/内存占用，把你的文件放在独立目录 \`/content/<你的任务名>/\` 下，不要覆盖其它任务的目录。
2. **严禁误停锁卡**：凡是 \`locked: true\` 的会话，未经用户明确同意，严禁执行 \`colab stop\` 或 \`stop --force\`。
3. **带来源标识**：派发/登记任务时始终带上 \`--source-ai "${aiName}"\`，方便用户在 \`${url}\` 实时查看每张卡跑的是哪个 AI 的任务。`;
}
