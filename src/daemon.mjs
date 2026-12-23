import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CATALOG_BY_ID, getMergedCatalog, inferCardIdFromHardware } from "./catalog.mjs";
import {
  allocateSession,
  downloadFile,
  execPython,
  getAuthWhoami,
  getUsage,
  keepAlivePing,
  listSessions,
  logoutColab,
  probeSessionHardware,
  startInteractiveOAuthLogin,
  stopSession,
  summarizeError,
} from "./colab-cli.mjs";
import { loadConfigDetails, resetConfig, saveConfig } from "./config.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
let configState = loadConfigDetails({ projectRoot: PROJECT_ROOT });
let runtimeConfig = configState.config;
const DATA_DIR = configState.resolvedDataDir;
const TMP_DIR = path.join(DATA_DIR, "tmp");
const HANDOFFS_DIR = path.join(DATA_DIR, "handoffs");
const STATE_PATH = path.join(DATA_DIR, "state.json");
const PID_PATH = path.join(DATA_DIR, "daemon.pid");
const HOST = runtimeConfig.host || "127.0.0.1";
const PUBLIC_HOST = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
const PORT = runtimeConfig.port;
const SUPERVISOR_MS = Math.max(2000, runtimeConfig.supervisorIntervalMs);
const COLAB_HARD_LIMIT_HOURS = 24;
const VERSION = "1.1.0";
const STARTED_AT = new Date().toISOString();

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(HANDOFFS_DIR, { recursive: true });

function computeBuildId() {
  try {
    const st = fs.statSync(__filename);
    return `${VERSION}-${Math.floor(st.mtimeMs).toString(36)}-${st.size.toString(36)}`;
  } catch {
    return `${VERSION}-dev`;
  }
}
const BUILD_ID = process.env.COLAB_HUB_BUILD_ID || computeBuildId();

function resolveRuntimePaths() {
  const cliName = process.platform === "win32" ? "colab-hub.cmd" : "colab-hub";
  const pluginDir = configState.resolvedPluginDir || path.join(os.homedir(), ".gemini", "config", "plugins", "colab-gpu-hub");
  const cliCandidates = [
    process.env.COLAB_HUB_CLI_PATH,
    path.join(PROJECT_ROOT, cliName),
    path.join(PROJECT_ROOT, "dist", cliName),
    path.join(pluginDir, cliName),
    path.join(PROJECT_ROOT, "colab-hub.cmd"),
  ].filter(Boolean);
  const cliPath = cliCandidates.find((p) => fs.existsSync(p)) || path.join(PROJECT_ROOT, cliName);

  const mcpCandidates = [
    path.join(PROJECT_ROOT, "server", "mcp-server.mjs"),
    path.join(PROJECT_ROOT, "dist", "server", "mcp-server.mjs"),
    path.join(PROJECT_ROOT, "src", "mcp-server.mjs"),
  ];
  const mcpEntryPath = mcpCandidates.find((p) => fs.existsSync(p)) || mcpCandidates[0];

  return { cliPath, mcpEntryPath };
}

function nowIso() {
  return new Date().toISOString();
}

function finiteNum(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function defaultState() {
  return {
    version: VERSION,
    usage: {
      balance: null,
      ratePerHr: null,
      activeAssignments: 0,
      updatedAt: null,
      error: null,
    },
    sessions: {},
    sniper: {
      running: false,
      jobId: null,
      sessionName: `${runtimeConfig.defaultSessionPrefix || "gpu-hub"}-1`,
      queue: [...(runtimeConfig.defaultQueue || ["G4", "H100", "A100_HM"])],
      intervalSec: runtimeConfig.sniper?.intervalSec ?? 8,
      maxRounds: runtimeConfig.sniper?.maxRounds ?? 40,
      round: 0,
      currentCardId: null,
      autoLock: runtimeConfig.sniper?.autoLock ?? true,
      lockMaxHours: runtimeConfig.sniper?.lockMaxHours ?? 8,
      lockMaxCu: runtimeConfig.sniper?.lockMaxCu ?? 120,
      lockHeartbeatSec: runtimeConfig.lock?.heartbeatIntervalSec ?? 120,
      requestedBy: "UI",
      taskHint: "",
      startedAt: null,
      finishedAt: null,
      result: null,
      logs: [],
    },
    tasks: [],
    relayHandoffs: [],
    observedSpecs: {},
    events: [],
  };
}

function sanitizeLoadedState(base) {
  base.version = VERSION;
  if (!Array.isArray(base.events)) base.events = [];
  // Compact bloated historical events (e.g., 40KB tracebacks from v1.0)
  base.events = base.events.slice(0, 30).map((e) => ({
    id: e?.id || crypto.randomBytes(4).toString("hex"),
    ts: e?.ts || nowIso(),
    level: e?.level || "info",
    message: summarizeError(String(e?.message || ""), 220),
    meta: e?.meta ?? null,
  }));

  if (base.sniper) {
    if (base.sniper.running) {
      base.sniper.running = false;
      base.sniper.result = "守护进程重启，上次抢卡任务已重置";
    }
    if (Array.isArray(base.sniper.logs)) {
      base.sniper.logs = base.sniper.logs.slice(-120).map((l) => ({
        ts: l?.ts || nowIso(),
        level: l?.level || "info",
        msg: summarizeError(String(l?.msg || ""), 240),
      }));
    } else {
      base.sniper.logs = [];
    }
  }

  if (base.sessions && typeof base.sessions === "object") {
    for (const s of Object.values(base.sessions)) {
      if (!s || typeof s !== "object") continue;
      if (typeof s.estimatedCuSpent !== "number" || !Number.isFinite(s.estimatedCuSpent)) {
        s.estimatedCuSpent = 0;
      }
      if (!s.lastCuTickAt && s.active) {
        s.lastCuTickAt = s.lastSeenAt || s.acquiredAt || nowIso();
      }
      if (s.lockInfo && typeof s.lockInfo === "object") {
        if (s.lockInfo.lastHeartbeatError) {
          s.lockInfo.lastHeartbeatError = summarizeError(String(s.lockInfo.lastHeartbeatError), 220);
        }
        if (typeof s.lockInfo.consecutiveHeartbeatErrors !== "number") {
          s.lockInfo.consecutiveHeartbeatErrors = 0;
        }
        if (typeof s.lockInfo.estimatedCuSpent !== "number" || !Number.isFinite(s.lockInfo.estimatedCuSpent)) {
          // Initialize from elapsed lock time * card rate (never from account-wide balance delta)
          const cid = s.cardId || inferCardIdFromHardware(s.hardware, s.shape);
          const rate = base.observedSpecs?.[cid]?.ratePerHr || CATALOG_BY_ID[cid]?.cuEstimate || 0;
          const hrs = s.lockInfo.lockedAt ? Math.max(0, (Date.now() - Date.parse(s.lockInfo.lockedAt)) / 3600000) : 0;
          s.lockInfo.estimatedCuSpent = round2(hrs * rate);
        }
        if (!s.lockInfo.lastCuTickAt) {
          s.lockInfo.lastCuTickAt = nowIso();
        }
        if (typeof s.lockInfo.autoRelay !== "boolean") {
          s.lockInfo.autoRelay = false;
        }
        if (typeof s.lockInfo.relayLeadHours !== "number" || !Number.isFinite(s.lockInfo.relayLeadHours)) {
          s.lockInfo.relayLeadHours = 1.5;
        }
        if (s.lockInfo.relayTriggeredAt === undefined) {
          s.lockInfo.relayTriggeredAt = null;
        }
        if (s.lockInfo.relayTargetSession === undefined) {
          s.lockInfo.relayTargetSession = null;
        }
      }
    }
  }

  if (!Array.isArray(base.relayHandoffs)) base.relayHandoffs = [];
  base.relayHandoffs = base.relayHandoffs.slice(0, 30).map((h) => {
    if (!h || typeof h !== "object") return null;
    // If daemon restarted mid-snipe, mark sniping handoff cancelled so autoRelay can cleanly re-trigger
    if (h.status === "sniping") {
      return { ...h, status: "cancelled", completedAt: nowIso() };
    }
    return h;
  }).filter(Boolean);

  // Heal stale relayTriggeredAt if the target session is NOT active and no active handoff exists
  if (base.sessions && typeof base.sessions === "object") {
    for (const s of Object.values(base.sessions)) {
      if (!s?.lockInfo) continue;
      if (s.lockInfo.relayTriggeredAt) {
        const tgt = s.lockInfo.relayTargetSession;
        const tgtActive = Boolean(tgt && base.sessions[tgt]?.active);
        const hasOpenHandoff = base.relayHandoffs.some(
          (h) => h.sourceSession === s.name && (h.status === "sniping" || h.status === "ready_for_handoff")
        );
        if (!tgtActive && !hasOpenHandoff) {
          s.lockInfo.relayTriggeredAt = null;
          s.lockInfo.relayTargetSession = null;
        }
      }
    }
  }

  if (!Array.isArray(base.tasks)) base.tasks = [];
  for (const t of base.tasks) {
    if (t && typeof t.logTail === "string" && t.logTail.length > 3500) {
      t.logTail = t.logTail.slice(-3500);
    }
    if (t && !t.pollMode) {
      t.pollMode = t.logPath ? "download" : "push";
    }
  }
  return base;
}

function loadState() {
  const base = defaultState();
  try {
    if (fs.existsSync(STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
      Object.assign(base, parsed);
    }
  } catch {
    // ignore corrupt state
  }
  return sanitizeLoadedState(base);
}

const state = loadState();
const sseClients = new Set();
const sessionLocks = new Map();
let sniperAbort = null;
let refreshInFlight = null;
let supervisorInFlight = false;
let shuttingDown = false;
let activeLoginHandle = null;
let authProbeInFlight = null;

// Volatile in-memory auth UI state (never persisted to state.json)
const authState = {
  status: "unknown", // "unknown" | "authenticated" | "unauthenticated" | "awaiting_code" | "submitting" | "error"
  provider: runtimeConfig.colabAuth || "oauth2",
  email: null,
  expiresIn: null,
  checkedAt: null,
  authUrl: null,
  expiresAt: null,
  error: null,
  cliMissing: false,
};

function clearActiveLoginHandle() {
  if (activeLoginHandle) {
    try { activeLoginHandle.cancel(); } catch { /* ignore */ }
    activeLoginHandle = null;
  }
}

function getPublicAuthSnapshot() {
  if (authState.status === "awaiting_code" && activeLoginHandle && !activeLoginHandle.isAlive()) {
    activeLoginHandle = null;
    authState.status = "unauthenticated";
    authState.authUrl = null;
    authState.expiresAt = null;
    authState.error = "上次授权会话已超时，请重新点击获取授权链接";
  }
  return {
    status: authState.status,
    provider: authState.provider || runtimeConfig.colabAuth || "oauth2",
    email: authState.email,
    expiresIn: authState.expiresIn,
    checkedAt: authState.checkedAt,
    authUrl: authState.status === "awaiting_code" ? authState.authUrl : null,
    expiresAt: authState.status === "awaiting_code" ? authState.expiresAt : null,
    error: authState.error,
    cliMissing: authState.cliMissing,
  };
}

async function checkAuthStatus({ broadcastUpdate = true } = {}) {
  if (authProbeInFlight) return authProbeInFlight;
  authProbeInFlight = (async () => {
    try {
      const res = await getAuthWhoami();
      // Do not clobber an active awaiting_code wizard started while whoami was in flight
      if (authState.status === "awaiting_code" || authState.status === "submitting") {
        return { ok: true, auth: getPublicAuthSnapshot() };
      }
      authState.provider = res.provider || runtimeConfig.colabAuth || "oauth2";
      authState.cliMissing = Boolean(res.cliMissing);
      authState.checkedAt = nowIso();
      if (res.authenticated) {
        authState.status = "authenticated";
        authState.email = res.email || null;
        authState.expiresIn = res.expiresIn || null;
        authState.error = null;
      } else {
        authState.status = "unauthenticated";
        authState.email = null;
        authState.expiresIn = null;
        authState.error = res.error || null;
      }
      if (broadcastUpdate) broadcast();
      return { ok: true, auth: getPublicAuthSnapshot() };
    } finally {
      authProbeInFlight = null;
    }
  })();
  return authProbeInFlight;
}

async function handleAuthLogout(params = {}) {
  clearActiveLoginHandle();
  const res = await logoutColab();
  if (!res.ok) {
    authState.error = res.error;
    broadcast();
    return { ok: false, statusCode: 502, error: res.error, auth: getPublicAuthSnapshot() };
  }
  authState.status = "unauthenticated";
  authState.email = null;
  authState.expiresIn = null;
  authState.authUrl = null;
  authState.expiresAt = null;
  authState.error = null;
  authState.checkedAt = nowIso();
  state.usage = {
    balance: null,
    ratePerHr: null,
    activeAssignments: 0,
    updatedAt: nowIso(),
    error: "已退出 Google Colab 账号，请点击登录新账号",
  };
  addEvent("info", `已退出本机 Google Colab 账号（来源：${params.sourceAi || "UI"}）`);
  broadcast();
  return { ok: true, message: res.message, auth: getPublicAuthSnapshot(), state: getSnapshot() };
}

async function handleAuthStartLogin(params = {}) {
  const mode = runtimeConfig.colabAuth || "oauth2";
  if (mode === "adc") {
    return {
      ok: false,
      statusCode: 400,
      error: "当前认证策略为无头 ADC（--auth=adc），请在「配置」页切换回浏览器 OAuth2 模式，或按文档运行 gcloud ADC 登录。",
      auth: getPublicAuthSnapshot(),
    };
  }
  clearActiveLoginHandle();
  if (params.switchAccount || params.forceLogout) {
    const lo = await logoutColab();
    if (!lo.ok) {
      return { ok: false, statusCode: 502, error: `清除旧账号登录态失败：${lo.error}`, auth: getPublicAuthSnapshot() };
    }
    authState.email = null;
    authState.expiresIn = null;
  }

  const started = await startInteractiveOAuthLogin();
  if (!started.ok) {
    authState.status = "error";
    authState.authUrl = null;
    authState.expiresAt = null;
    authState.error = started.error;
    broadcast();
    return { ok: false, statusCode: 502, error: started.error, auth: getPublicAuthSnapshot() };
  }

  if (started.status === "already_authenticated") {
    await checkAuthStatus({ broadcastUpdate: false });
    await refreshFromColab({ probeNew: false });
    return {
      ok: true,
      alreadyAuthenticated: true,
      auth: getPublicAuthSnapshot(),
      state: getSnapshot(),
    };
  }

  activeLoginHandle = started;
  authState.status = "awaiting_code";
  authState.provider = "oauth2";
  authState.authUrl = started.authUrl;
  authState.expiresAt = started.expiresAt;
  authState.error = null;
  addEvent("info", `已生成 Google Colab 授权链接，等待完成浏览器授权并提交授权码（来源：${params.sourceAi || "UI"}）`);
  broadcast();
  return { ok: true, auth: getPublicAuthSnapshot(), state: getSnapshot() };
}

async function handleAuthSubmitCode(params = {}) {
  const code = String(params.code || "").trim();
  if (!code) {
    return { ok: false, statusCode: 400, error: "请先粘贴 Google 页面显示的授权码" };
  }
  if (!activeLoginHandle || !activeLoginHandle.isAlive()) {
    activeLoginHandle = null;
    authState.status = "unauthenticated";
    authState.authUrl = null;
    authState.expiresAt = null;
    broadcast();
    return { ok: false, statusCode: 409, error: "当前授权会话已过期，请先点击「重新获取授权链接」" };
  }

  const handle = activeLoginHandle;
  authState.status = "submitting";
  authState.error = null;
  broadcast();

  const res = await handle.submitCode(code);
  if (activeLoginHandle === handle) activeLoginHandle = null;

  if (!res.ok) {
    authState.status = "error";
    authState.authUrl = null;
    authState.expiresAt = null;
    authState.error = res.error || "授权码校验失败，请重新获取授权链接";
    broadcast();
    return { ok: false, statusCode: 400, error: authState.error, auth: getPublicAuthSnapshot() };
  }

  authState.status = "authenticated";
  authState.authUrl = null;
  authState.expiresAt = null;
  authState.error = null;
  await checkAuthStatus({ broadcastUpdate: false });
  await refreshFromColab({ probeNew: true });
  const label = authState.email || "新 Google 账号";
  addEvent("success", `已完成 Google Colab 可视化登录：${label}`);
  broadcast();
  return { ok: true, auth: getPublicAuthSnapshot(), state: getSnapshot() };
}

function handleAuthCancelLogin() {
  clearActiveLoginHandle();
  authState.authUrl = null;
  authState.expiresAt = null;
  authState.error = null;
  if (authState.status === "awaiting_code" || authState.status === "submitting" || authState.status === "error") {
    authState.status = authState.email ? "authenticated" : "unauthenticated";
  }
  broadcast();
  return { ok: true, auth: getPublicAuthSnapshot(), state: getSnapshot() };
}

/**
 * Serialize all `colab exec` / kernel operations per session to prevent WebSocket mutual eviction.
 */
function withSessionLock(sessionName, fn) {
  const key = String(sessionName || "__default__");
  const prev = sessionLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.finally(() => {
    if (sessionLocks.get(key) === cleanup) {
      sessionLocks.delete(key);
    }
  });
  sessionLocks.set(key, cleanup);
  return next;
}

function saveState() {
  const payload = JSON.stringify(state, null, 2);
  const tmp = `${STATE_PATH}.${process.pid}.tmp`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.writeFileSync(tmp, payload, "utf8");
      fs.renameSync(tmp, STATE_PATH);
      return true;
    } catch (err) {
      if (attempt < 3 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
        // Brief synchronous backoff for Windows concurrent reader/AV locks
        const end = Date.now() + 35 * (attempt + 1);
        while (Date.now() < end) { /* wait */ }
        continue;
      }
      try {
        fs.writeFileSync(STATE_PATH, payload, "utf8");
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

function addEvent(level, message, meta = null) {
  const cleanMsg = summarizeError(String(message || ""), 220);
  state.events.unshift({
    id: crypto.randomBytes(4).toString("hex"),
    ts: nowIso(),
    level,
    message: cleanMsg,
    meta,
  });
  if (state.events.length > 30) state.events.length = 30;
}

function addSniperLog(level, msg) {
  state.sniper.logs.push({ ts: nowIso(), level, msg: summarizeError(String(msg || ""), 240) });
  if (state.sniper.logs.length > 120) {
    state.sniper.logs = state.sniper.logs.slice(-120);
  }
}

function getSessionEstimatedRate(s) {
  const cid = s.cardId || inferCardIdFromHardware(s.hardware, s.shape);
  const activeCount = Object.values(state.sessions).filter((x) => x.active).length;
  if (activeCount === 1 && state.usage.ratePerHr && state.usage.ratePerHr > 0) {
    return state.usage.ratePerHr;
  }
  return state.observedSpecs?.[cid]?.ratePerHr || CATALOG_BY_ID[cid]?.cuEstimate || 0;
}

function accrueSessionCu(s, nowMs = Date.now()) {
  if (!s || !s.active) return;
  const rate = getSessionEstimatedRate(s);
  s.estimatedRatePerHr = rate;

  const prevMs = s.lastCuTickAt ? Date.parse(s.lastCuTickAt) : nowMs;
  const dtHrs = Math.max(0, Math.min(2, (nowMs - prevMs) / 3600000));
  if (rate > 0 && dtHrs > 0) {
    s.estimatedCuSpent = round2((s.estimatedCuSpent || 0) + dtHrs * rate);
  }
  s.lastCuTickAt = new Date(nowMs).toISOString();

  if (s.locked && s.lockInfo) {
    const prevLockMs = s.lockInfo.lastCuTickAt
      ? Date.parse(s.lockInfo.lastCuTickAt)
      : (s.lockInfo.lockedAt ? Date.parse(s.lockInfo.lockedAt) : nowMs);
    const lockDtHrs = Math.max(0, Math.min(2, (nowMs - prevLockMs) / 3600000));
    if (rate > 0 && lockDtHrs > 0) {
      s.lockInfo.estimatedCuSpent = round2((s.lockInfo.estimatedCuSpent || 0) + lockDtHrs * rate);
    }
    s.lockInfo.lastCuTickAt = new Date(nowMs).toISOString();
  }
}

function suggestNextSessionName() {
  const prefix = runtimeConfig.defaultSessionPrefix || "gpu-hub";
  const activeNames = new Set(
    Object.values(state.sessions)
      .filter((s) => s.active)
      .map((s) => s.name)
  );
  for (let i = 1; i <= 99; i++) {
    const cand = `${prefix}-${i}`;
    if (!activeNames.has(cand)) return cand;
  }
  return `${prefix}-${Date.now().toString(36).slice(-4)}`;
}

let cachedUiHash = { key: "", hash: null };
function getLiveUiHash() {
  const htmlPath = getWebHtmlPath();
  if (!htmlPath) return null;
  try {
    const st = fs.statSync(htmlPath);
    const key = `${htmlPath}:${st.mtimeMs}:${st.size}`;
    if (cachedUiHash.key === key) return cachedUiHash.hash;
    const head = fs.readFileSync(htmlPath, "utf8");
    const m = head.match(/window\.__COLAB_HUB_UI_HASH__\s*=\s*"([0-9a-f]+)"/);
    const hash = m ? m[1] : `${Math.floor(st.mtimeMs).toString(36).slice(-6)}`;
    cachedUiHash = { key, hash };
    return hash;
  } catch {
    return null;
  }
}

function computeVmLifecycle(s, nowMs = Date.now()) {
  const startedAt = s?.acquiredAt || s?.lockInfo?.lockedAt || null;
  if (!s?.active || !startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const ageHours = Math.max(0, round2((nowMs - startMs) / 3600000));
  const remainingHours = Math.max(0, round2(COLAB_HARD_LIMIT_HOURS - ageHours));
  const alertLevel = remainingHours <= 1 ? "danger" : (remainingHours <= 2.5 ? "warn" : "ok");
  const hardLimitAt = new Date(startMs + COLAB_HARD_LIMIT_HOURS * 3600000).toISOString();
  const lead = Math.max(0.5, Math.min(6, finiteNum(s.lockInfo?.relayLeadHours, 1.5)));
  const relayTriggerAt = s.lockInfo?.autoRelay
    ? new Date(startMs + Math.max(1, COLAB_HARD_LIMIT_HOURS - lead) * 3600000).toISOString()
    : null;
  return {
    startedAt,
    hardLimitHours: COLAB_HARD_LIMIT_HOURS,
    hardLimitAt,
    ageHours,
    remainingHours,
    alertLevel,
    relayTriggerAt,
  };
}

function getSnapshot({ includeEvents = false } = {}) {
  const { cliPath, mcpEntryPath } = resolveRuntimePaths();
  const bal = state.usage?.balance;
  const rate = state.usage?.ratePerHr;
  const remainingBalanceHours = (bal !== null && bal !== undefined && rate && rate > 0)
    ? Math.round((bal / rate) * 10) / 10
    : null;
  const nowMs = Date.now();

  const snap = {
    version: VERSION,
    buildId: BUILD_ID,
    uiHash: getLiveUiHash(),
    startedAt: STARTED_AT,
    daemonHost: HOST,
    daemonPort: PORT,
    daemonPid: process.pid,
    nodeExe: process.execPath,
    projectRoot: PROJECT_ROOT,
    cliPath,
    mcpEntryPath,
    webUrl: `http://${PUBLIC_HOST}:${PORT}`,
    config: runtimeConfig,
    fileConfig: configState.fileConfig,
    configPath: configState.configPath,
    envOverrides: configState.envOverrides,
    auth: getPublicAuthSnapshot(),
    now: nowIso(),
    suggestedSessionName: suggestNextSessionName(),
    catalog: getMergedCatalog(state.observedSpecs),
    usage: {
      ...state.usage,
      remainingBalanceHours,
    },
    sessions: Object.values(state.sessions)
      .sort((a, b) => {
        if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
        if (Boolean(a.locked) !== Boolean(b.locked)) return a.locked ? -1 : 1;
        return String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""));
      })
      .map((s) => ({
        ...s,
        vmLifecycle: computeVmLifecycle(s, nowMs),
      })),
    sniper: state.sniper,
    tasks: state.tasks.slice(0, 80),
    relayHandoffs: (state.relayHandoffs || []).slice(0, 20),
    pendingRelayHandoffs: (state.relayHandoffs || []).filter((h) => h.status === "ready_for_handoff"),
    eventCount: state.events.length,
  };
  if (includeEvents) {
    snap.events = state.events.slice(0, 30);
  }
  return snap;
}

function broadcast() {
  saveState();
  if (sseClients.size === 0) return;
  const payload = `event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function refreshFromColab({ probeNew = false } = {}) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const [uRes, sRes] = await Promise.all([getUsage(), listSessions()]);
      if (uRes.balance !== null || uRes.ratePerHr !== null || uRes.activeAssignments !== null) {
        state.usage = {
          balance: uRes.balance,
          ratePerHr: uRes.ratePerHr,
          activeAssignments: uRes.activeAssignments ?? 0,
          updatedAt: nowIso(),
          error: uRes.error,
        };
        if (authState.status !== "authenticated" && authState.status !== "awaiting_code" && authState.status !== "submitting") {
          authState.status = "authenticated";
          authState.error = null;
          void checkAuthStatus({ broadcastUpdate: true });
        }
      } else if (uRes.error) {
        state.usage.error = summarizeError(uRes.error, 180);
        state.usage.updatedAt = nowIso();
        if (uRes.authRequired && authState.status !== "awaiting_code" && authState.status !== "submitting") {
          authState.status = "unauthenticated";
          authState.email = null;
          authState.expiresIn = null;
          authState.error = state.usage.error;
        }
      }

      if (sRes.ok) {
        const liveNames = new Set(sRes.sessions.map((s) => s.name));
        for (const existing of Object.values(state.sessions)) {
          if (!liveNames.has(existing.name) && existing.active) {
            existing.active = false;
            existing.status = "DISCONNECTED";
            addEvent("warn", `会话 '${existing.name}' 已下线或被释放`);
            if (existing.locked && existing.lockInfo?.autoRegrab && !state.sniper.running) {
              const q = existing.lockInfo.targetCardIds?.length
                ? existing.lockInfo.targetCardIds
                : [existing.cardId || "G4"];
              addEvent("info", `触发断线自动重抢：'${existing.name}' -> ${q.join(" > ")}`);
              void startSnipe({
                sessionName: existing.name,
                queue: q,
                intervalSec: 30,
                maxRounds: 30,
                autoLock: true,
                lockMaxHours: existing.lockInfo.maxHours || 0,
                lockMaxCu: existing.lockInfo.maxCu || 0,
                requestedBy: "AutoRegrab",
                taskHint: "断线自动重抢",
              });
            }
          }
        }

        const nowMs = Date.now();
        for (const s of sRes.sessions) {
          const prev = state.sessions[s.name];
          const cardId = prev?.cardId || inferCardIdFromHardware(s.hardware, s.shape);
          const merged = {
            ...(prev || {}),
            ...s,
            cardId,
            active: true,
            acquiredAt: prev?.acquiredAt || nowIso(),
            lastSeenAt: nowIso(),
            estimatedCuSpent: prev?.estimatedCuSpent || 0,
            lastCuTickAt: prev?.lastCuTickAt || nowIso(),
            locked: prev?.locked || false,
            lockInfo: prev?.lockInfo || null,
            hardwareProbe: prev?.hardwareProbe || null,
          };
          state.sessions[s.name] = merged;
          accrueSessionCu(merged, nowMs);
          if (probeNew && !merged.hardwareProbe) {
            void probeAndRecord(s.name);
          }
        }
      }
      broadcast();
      return { ok: true, usage: state.usage, sessions: Object.values(state.sessions) };
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function probeAndRecord(sessionName) {
  const s = state.sessions[sessionName];
  if (!s || !s.active) return { ok: false, statusCode: 404, error: "会话不存在或不在线" };
  const p = await withSessionLock(sessionName, () => probeSessionHardware(sessionName));
  if (p.ok) {
    s.hardwareProbe = { ...p.data, probedAt: nowIso() };
    const cid = s.cardId || inferCardIdFromHardware(s.hardware, s.shape);
    if (cid && CATALOG_BY_ID[cid]) {
      state.observedSpecs[cid] = {
        ...p.data,
        ratePerHr: state.usage.activeAssignments === 1
          ? state.usage.ratePerHr
          : (state.observedSpecs[cid]?.ratePerHr || null),
        observedAt: nowIso(),
      };
    }
    broadcast();
    return { ok: true, probe: s.hardwareProbe };
  }
  return { ok: false, statusCode: 502, error: p.error };
}

function lockSession(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  if (!sessionName) {
    return { ok: false, statusCode: 400, error: "缺少 sessionName" };
  }
  const s = state.sessions[sessionName];
  if (!s || !s.active) {
    return { ok: false, statusCode: 404, error: `在线会话 '${sessionName}' 不存在，无法锁定` };
  }

  const wasLocked = Boolean(s.locked && s.lockInfo);
  const prevInfo = s.lockInfo || {};

  const intervalSec = Math.max(30, Math.min(3600, finiteNum(params.heartbeatIntervalSec ?? params.intervalSec, prevInfo.heartbeatIntervalSec ?? runtimeConfig.lock.heartbeatIntervalSec)));
  let maxHours = Math.max(0, finiteNum(params.maxHours, prevInfo.maxHours ?? 0));
  const extendHours = finiteNum(params.extendHours, 0);
  if (extendHours > 0) {
    const elapsedHrs = prevInfo.lockedAt ? Math.max(0, (Date.now() - Date.parse(prevInfo.lockedAt)) / 3600000) : 0;
    const baseHrs = maxHours > elapsedHrs ? maxHours : elapsedHrs;
    maxHours = Math.round((baseHrs + extendHours) * 10) / 10;
  }
  const maxCu = Math.max(0, finiteNum(params.maxCu, prevInfo.maxCu ?? 0));
  const autoRegrab = params.autoRegrab !== undefined ? Boolean(params.autoRegrab) : Boolean(prevInfo.autoRegrab ?? runtimeConfig.lock.autoRegrab);
  const autoRelay = params.autoRelay !== undefined ? Boolean(params.autoRelay) : Boolean(prevInfo.autoRelay ?? runtimeConfig.lock.autoRelay);
  const relayLeadHours = Math.max(0.5, Math.min(6, round2(finiteNum(params.relayLeadHours, prevInfo.relayLeadHours ?? runtimeConfig.lock.relayLeadHours))));
  const lockedBy = String(params.sourceAi || params.lockedBy || prevInfo.lockedBy || "User");
  const reason = params.reason !== undefined ? String(params.reason) : String(prevInfo.reason || "手动锁卡保活");

  const reEnabledRelay = autoRelay && !prevInfo.autoRelay;
  const prevRelayTargetActive = Boolean(prevInfo.relayTargetSession && state.sessions[prevInfo.relayTargetSession]?.active);

  s.locked = true;
  s.lockInfo = {
    lockedAt: prevInfo.lockedAt || nowIso(),
    lockedBy,
    reason,
    maxHours,
    maxCu,
    startBalance: prevInfo.startBalance ?? state.usage.balance,
    estimatedCuSpent: wasLocked ? (prevInfo.estimatedCuSpent || 0) : 0,
    lastCuTickAt: nowIso(),
    heartbeatIntervalSec: intervalSec,
    lastHeartbeatAt: prevInfo.lastHeartbeatAt || null,
    heartbeatCount: prevInfo.heartbeatCount || 0,
    consecutiveHeartbeatErrors: 0,
    lastHeartbeatWarning: null,
    lastHeartbeatError: null,
    autoRegrab,
    autoRelay,
    relayLeadHours,
    relayTriggeredAt: reEnabledRelay && !prevRelayTargetActive ? null : (prevInfo.relayTriggeredAt || null),
    relayTargetSession: reEnabledRelay && !prevRelayTargetActive ? null : (prevInfo.relayTargetSession || null),
    targetCardIds: Array.isArray(params.targetCardIds) && params.targetCardIds.length
      ? params.targetCardIds
      : (prevInfo.targetCardIds || [s.cardId || inferCardIdFromHardware(s.hardware, s.shape)]),
  };

  const verb = wasLocked ? "已更新锁卡策略" : "已锁定显卡会话";
  addEvent(
    "success",
    `${verb} '${sessionName}' (${s.hardware}) · 心跳 ${intervalSec}s`
      + (maxHours > 0 ? ` · 时长阀 ${maxHours}h` : " · 时长不限")
      + (maxCu > 0 ? ` · 预算阀 ${maxCu} CU` : " · 预算不限")
      + (autoRelay ? ` · 满 ${round2(COLAB_HARD_LIMIT_HOURS - relayLeadHours)}h 自动接力` : ""),
    { sessionName, lockedBy }
  );
  broadcast();
  if (!wasLocked) {
    void runHeartbeatFor(sessionName);
  }
  return { ok: true, session: s };
}

function updateLock(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  const s = state.sessions[sessionName];
  if (!s || !s.active) {
    return { ok: false, statusCode: 404, error: `在线会话 '${sessionName}' 不存在` };
  }
  if (!s.locked || !s.lockInfo) {
    return { ok: false, statusCode: 409, error: `会话 '${sessionName}' 尚未锁定，请先锁卡` };
  }
  return lockSession(params);
}

function unlockSession(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  const s = state.sessions[sessionName];
  if (!s) {
    return { ok: false, statusCode: 404, error: `会话 '${sessionName}' 不存在` };
  }
  s.locked = false;
  addEvent("info", `已解锁显卡会话 '${sessionName}'（来源：${params.sourceAi || "User"}）`, { sessionName });
  broadcast();
  return { ok: true, session: s };
}

async function stopManagedSession(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  if (!sessionName) {
    return { ok: false, statusCode: 400, error: "缺少 sessionName" };
  }
  const force = Boolean(params.force);
  const s = state.sessions[sessionName];
  if (s?.locked && !force) {
    return {
      ok: false,
      statusCode: 409,
      code: "SESSION_LOCKED",
      error: `会话 '${sessionName}' 当前处于【锁卡保护】状态！如需停机请先解锁，或显式确认强制解锁停机。`,
    };
  }
  if (s?.locked && force) {
    s.locked = false;
    addEvent("warn", `强制解锁并停机会话 '${sessionName}'（来源：${params.sourceAi || "User"}）`);
  }
  const res = await withSessionLock(sessionName, () => stopSession(sessionName, 5));
  if (res.ok) {
    if (s) {
      s.active = false;
      s.status = "STOPPED";
      s.locked = false;
    }
    for (const t of state.tasks) {
      if (t.sessionName === sessionName && t.status === "running") {
        t.status = "cancelled";
        t.finishedAt = nowIso();
        t.updatedAt = nowIso();
        t.progressText = "所在 GPU 会话已手动停机";
      }
    }
    addEvent("info", `已停止并释放会话 '${sessionName}'`);
    await refreshFromColab();
    return { ok: true, raw: res.raw };
  }
  return { ok: false, statusCode: 502, error: res.raw || "停机失败" };
}

async function runHeartbeatFor(sessionName) {
  const s = state.sessions[sessionName];
  if (!s || !s.active || !s.locked || !s.lockInfo) return;

  const ping = await withSessionLock(sessionName, async () => {
    const first = await keepAlivePing(sessionName);
    if (first.ok || !first.transient) return first;
    // Brief retry once on transient proxy SSL EOF / WebSocket blip
    await new Promise((r) => setTimeout(r, 2500));
    return await keepAlivePing(sessionName);
  });

  if (!s.active || !s.locked || !s.lockInfo) return;

  if (ping.ok) {
    s.lockInfo.lastHeartbeatAt = nowIso();
    s.lockInfo.heartbeatCount = (s.lockInfo.heartbeatCount || 0) + 1;
    s.lockInfo.consecutiveHeartbeatErrors = 0;
    s.lockInfo.lastHeartbeatWarning = null;
    s.lockInfo.lastHeartbeatError = null;
    s.lastSeenAt = nowIso();
    s.hardwareProbe = {
      ...(s.hardwareProbe || {}),
      ...ping.data,
      probedAt: nowIso(),
    };
  } else {
    const shortErr = summarizeError(ping.error || "heartbeat failed", 200);
    s.lockInfo.consecutiveHeartbeatErrors = (s.lockInfo.consecutiveHeartbeatErrors || 0) + 1;
    if (ping.transient && s.lockInfo.consecutiveHeartbeatErrors < 2) {
      s.lockInfo.lastHeartbeatWarning = `网络短暂抖动（第 1 次，待下周期自愈）：${shortErr}`;
    } else {
      s.lockInfo.lastHeartbeatError = `连续 ${s.lockInfo.consecutiveHeartbeatErrors} 次失败：${shortErr}`;
      s.lockInfo.lastHeartbeatWarning = null;
      addEvent("warn", `锁卡心跳异常 (${sessionName}, x${s.lockInfo.consecutiveHeartbeatErrors}): ${shortErr}`);
    }
  }
  accrueSessionCu(s);
  broadcast();
}

async function sleepInterruptible(ms, signal) {
  if (ms <= 0) return;
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(t);
        resolve();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

async function startSnipe(params) {
  if (state.sniper.running) {
    return { ok: false, statusCode: 409, error: "当前已有抢卡队列正在运行，请先停止后再发起新抢占" };
  }
  const rawName = String(params.sessionName || params.session || suggestNextSessionName()).trim();
  const sessionName = rawName.replace(/[^A-Za-z0-9_.-]/g, "-");
  if (!sessionName) {
    return { ok: false, statusCode: 400, error: "会话名不能为空" };
  }
  const existing = state.sessions[sessionName];
  if (existing?.active && existing?.locked) {
    return {
      ok: false,
      statusCode: 409,
      error: `会话 '${sessionName}' 已在线并处于锁卡状态，建议使用 '${suggestNextSessionName()}'`,
    };
  }

  const rawQueue = Array.isArray(params.queue) && params.queue.length
    ? params.queue
    : (params.cardIds || runtimeConfig.defaultQueue || ["G4", "H100", "A100_HM"]);
  const queue = rawQueue
    .map((id) => String(id).toUpperCase().trim())
    .filter((id) => Boolean(CATALOG_BY_ID[id]));
  if (queue.length === 0) {
    return { ok: false, statusCode: 400, error: `未提供有效卡种，可选：${Object.keys(CATALOG_BY_ID).join(", ")}` };
  }

  const intervalSec = Math.max(2, Math.min(600, finiteNum(params.intervalSec, runtimeConfig.sniper.intervalSec)));
  const maxRounds = Math.max(1, Math.min(500, finiteNum(params.maxRounds, runtimeConfig.sniper.maxRounds)));
  const autoLock = params.autoLock !== undefined ? Boolean(params.autoLock) : Boolean(runtimeConfig.sniper.autoLock);
  const lockMaxHours = Math.max(0, finiteNum(params.lockMaxHours, runtimeConfig.sniper.lockMaxHours));
  const lockMaxCu = Math.max(0, finiteNum(params.lockMaxCu, runtimeConfig.sniper.lockMaxCu));
  const lockHeartbeatSec = Math.max(30, finiteNum(params.lockHeartbeatSec, runtimeConfig.lock.heartbeatIntervalSec));
  const lockAutoRelay = Boolean(params.lockAutoRelay ?? runtimeConfig.lock.autoRelay);
  const lockRelayLeadHours = Math.max(0.5, Math.min(6, round2(finiteNum(params.lockRelayLeadHours, runtimeConfig.lock.relayLeadHours))));
  const relayHandoffId = params.relayHandoffId ? String(params.relayHandoffId) : null;
  const relaySourceSession = params.relaySourceSession ? String(params.relaySourceSession) : null;
  const requestedBy = String(params.sourceAi || params.requestedBy || "UI");
  const taskHint = String(params.taskHint || "");

  const jobId = `snipe-${crypto.randomBytes(4).toString("hex")}`;
  state.sniper = {
    running: true,
    jobId,
    sessionName,
    queue: [...queue],
    intervalSec,
    maxRounds,
    round: 0,
    currentCardId: null,
    autoLock,
    lockMaxHours,
    lockMaxCu,
    lockHeartbeatSec,
    relayHandoffId,
    relaySourceSession,
    requestedBy,
    taskHint,
    startedAt: nowIso(),
    finishedAt: null,
    result: null,
    logs: [],
  };
  addSniperLog("info", `启动优先级抢卡 [${queue.join(" > ")}] -> 会话 '${sessionName}'（最多 ${maxRounds} 轮，间隔 ${intervalSec}s，自动锁卡=${autoLock ? "开" : "关"}，发起方=${requestedBy}）`);
  addEvent("info", `发起多卡抢占：${queue.join(" > ")} -> '${sessionName}'（${requestedBy}）`);
  broadcast();

  sniperAbort = new AbortController();
  const signal = sniperAbort.signal;

  void (async () => {
    const activeQueue = [...queue];
    let backoffMult = 1;
    try {
      for (let round = 1; round <= maxRounds; round++) {
        if (signal.aborted) break;
        state.sniper.round = round;
        if (activeQueue.length === 0) {
          state.sniper.result = "队列中所有卡种均无权限，抢卡已终止";
          addSniperLog("error", state.sniper.result);
          break;
        }
        let sawRateLimit = false;
        for (let idx = 0; idx < activeQueue.length; idx++) {
          if (signal.aborted) break;
          const cardId = activeQueue[idx];
          const spec = CATALOG_BY_ID[cardId];
          state.sniper.currentCardId = cardId;
          addSniperLog("info", `第 ${round}/${maxRounds} 轮 · 尝试申请 ${spec.shortName}${spec.highMem ? " (--high-mem)" : ""}...`);
          broadcast();

          const attemptStartMs = Date.now();
          let res = await allocateSession({ sessionName, cardSpec: spec, signal });
          const elapsedSec = ((Date.now() - attemptStartMs) / 1000).toFixed(1);

          // Reconcile timeout edge case: verify whether backend actually provisioned the session
          if (!res.ok && res.maybeAllocated && !signal.aborted) {
            const check = await listSessions();
            if (check.ok && check.sessions.some((x) => x.name === sessionName)) {
              res = { ok: true, kind: "ready", summary: "超时复核确认已分配成功" };
            }
          }

          if (res.ok) {
            addSniperLog("success", `成功抢到 ${spec.shortName}（耗时 ${elapsedSec}s）！正在核验实机硬件与费率...`);
            state.sniper.result = `已成功抢到 ${spec.shortName} (${sessionName})`;
            state.sniper.running = false;
            state.sniper.finishedAt = nowIso();
            state.sniper.currentCardId = cardId;
            state.sessions[sessionName] = {
              ...(state.sessions[sessionName] || {}),
              name: sessionName,
              hardware: spec.value,
              shape: spec.highMem ? "High-RAM" : "Standard",
              variant: spec.kind.toUpperCase(),
              status: "READY",
              cardId,
              active: true,
              acquiredAt: nowIso(),
              lastSeenAt: nowIso(),
              estimatedCuSpent: 0,
              lastCuTickAt: nowIso(),
              locked: false,
              lockInfo: null,
            };
            broadcast();
            await refreshFromColab({ probeNew: false });
            await probeAndRecord(sessionName);
            if (autoLock) {
              lockSession({
                sessionName,
                sourceAi: requestedBy,
                reason: taskHint ? `抢卡自动锁定 · ${taskHint}` : `抢到 ${spec.shortName} 自动锁卡保活`,
                maxHours: lockMaxHours,
                maxCu: lockMaxCu,
                heartbeatIntervalSec: lockHeartbeatSec,
                autoRelay: lockAutoRelay,
                relayLeadHours: lockRelayLeadHours,
                targetCardIds: queue,
              });
            }
            if (relayHandoffId) {
              finalizeRelayReady(relayHandoffId, sessionName, spec);
            }
            addEvent("success", `成功抢到 ${spec.shortName} -> '${sessionName}'` + (autoLock ? "（已自动锁卡保活）" : ""));
            broadcast();
            return;
          }

          if (res.kind === "aborted" || signal.aborted) {
            state.sniper.result = "已手动停止抢卡";
            addSniperLog("warn", "收到停止指令，已中断当前抢卡");
            break;
          }
          if (res.kind === "already_exists") {
            state.sniper.result = `会话 '${sessionName}' 已存在，停止抢占并同步状态`;
            addSniperLog("warn", state.sniper.result);
            await refreshFromColab({ probeNew: true });
            state.sniper.running = false;
            state.sniper.finishedAt = nowIso();
            broadcast();
            return;
          }
          if (res.kind === "auth_required") {
            state.sniper.result = res.summary;
            addSniperLog("error", res.summary);
            state.sniper.running = false;
            state.sniper.finishedAt = nowIso();
            broadcast();
            return;
          }
          if (res.kind === "entitlement_rejected") {
            addSniperLog("warn", `${spec.shortName}: ${res.summary}，自动移出本轮队列`);
            activeQueue.splice(idx, 1);
            idx--;
            broadcast();
            continue;
          }
          if (res.kind === "rate_limit_429") {
            sawRateLimit = true;
          }
          addSniperLog("warn", `第 ${round} 轮 ${spec.shortName} 未分配（${elapsedSec}s）：${res.summary}`);
          broadcast();
          if (idx < activeQueue.length - 1 && !signal.aborted) {
            await sleepInterruptible(300, signal);
          }
        }
        if (signal.aborted) break;
        if (round < maxRounds && activeQueue.length > 0) {
          backoffMult = sawRateLimit ? Math.min(4, backoffMult * 2) : 1;
          const waitSec = sawRateLimit
            ? Math.min(180, Math.round(Math.max(intervalSec, 8) * backoffMult))
            : Math.min(180, Math.round(intervalSec));
          addSniperLog(
            sawRateLimit ? "warn" : "info",
            sawRateLimit
              ? `触发限流退避，等待 ${waitSec}s 后进入第 ${round + 1} 轮...`
              : `本轮队列暂无库存，等待 ${waitSec}s 后进入第 ${round + 1} 轮...`
          );
          broadcast();
          await sleepInterruptible(waitSec * 1000, signal);
        }
      }
      if (!state.sniper.result) {
        state.sniper.result = `已达最大轮次 (${maxRounds})，暂未抢到库存（0 消耗）`;
        addSniperLog("warn", state.sniper.result);
      }
    } catch (err) {
      state.sniper.result = `抢卡异常：${summarizeError(err.message, 160)}`;
      addSniperLog("error", state.sniper.result);
    } finally {
      if (relayHandoffId) {
        const h = (state.relayHandoffs || []).find((x) => x.id === relayHandoffId);
        if (h && h.status === "sniping") {
          h.status = signal.aborted ? "cancelled" : "failed";
          h.completedAt = nowIso();
          clearSourceRelayPending(h.sourceSession, h.id);
        }
      }
      state.sniper.running = false;
      state.sniper.finishedAt = nowIso();
      sniperAbort = null;
      broadcast();
    }
  })();

  return { ok: true, sniper: state.sniper };
}

function clearSourceRelayPending(sourceSessionName, handoffId = null) {
  const src = state.sessions[sourceSessionName];
  if (!src?.lockInfo) return;
  if (!handoffId || !src.lockInfo.relayHandoffId || src.lockInfo.relayHandoffId === handoffId) {
    src.lockInfo.relayTriggeredAt = null;
    src.lockInfo.relayTargetSession = null;
    src.lockInfo.relayHandoffId = null;
  }
}

function buildRelayHandoffPrompt(handoff, targetSpec) {
  const { cliPath } = resolveRuntimePaths();
  const src = state.sessions[handoff.sourceSession];
  const tgt = state.sessions[handoff.targetSession];
  const life = src ? computeVmLifecycle(src) : null;
  const remTxt = life ? `${life.remainingHours.toFixed(1)}h` : "不足 2h";
  const tgtGpu = tgt?.hardwareProbe?.gpuName || targetSpec?.shortName || tgt?.hardware || "GPU";
  const taskLines = (handoff.sourceTasks || []).length
    ? handoff.sourceTasks.map((t) =>
        `  - [${t.sourceAi}] ${t.title} (id=${t.id}, PID=${t.remotePid || "外部"}, dir=${t.workdir || "/content"}${t.logPath ? `, log=${t.logPath}` : ""})`
      ).join("\n")
    : "  - （未登记运行中任务，请核对旧卡 /content 下是否有未拉回文件）";

  return `【24h 接力新卡已就绪 — 请立即执行会话交接，交接完毕后务必停掉旧卡止损】

- 接力工单 ID：\`${handoff.id}\`
- 即将到期的旧卡：\`${handoff.sourceSession}\`（距 Google 24h 强制回收仅剩约 ${remTxt}）
- 已抢到并锁好的新卡：\`${handoff.targetSession}\`（${tgtGpu}，已自动锁卡保活）
- 旧卡当前运行任务：
${taskLines}

### 请立刻按以下 3 步完成无损交接
1. **保全旧卡产物**：立即从旧卡 \`${handoff.sourceSession}\` 拉回最新 checkpoint / 权重 / 日志（例如 \`colab download -s ${handoff.sourceSession} <远端路径> <本地路径>\`），并同步上传到新卡 \`${handoff.targetSession}\`（\`colab upload -s ${handoff.targetSession} <本地路径> <远端路径>\`）。
2. **在新卡续跑并验证**：在新卡 \`${handoff.targetSession}\` 拉起续训/任务（推荐调用 \`dispatch_gpu_task\` 或 \`& "${cliPath}" dispatch --session ${handoff.targetSession} ...\`），确认进程稳定推进且新日志正常刷新。
3. **交接完毕后立刻停掉旧卡（已获用户明确授权，避免双卡计费）**：
   - MCP 工具：调用 \`complete_gpu_relay({ handoffId: "${handoff.id}", stopOldSession: true })\`
   - 或 CLI：\`& "${cliPath}" complete-relay ${handoff.id}\`
   - 该指令会自动安全解锁并停机释放旧卡 \`${handoff.sourceSession}\`（绝不会误伤新卡 \`${handoff.targetSession}\`）。`;
}

function sendDesktopNotification(title, body) {
  if (!runtimeConfig.notifications?.desktop || process.env.COLAB_HUB_DISABLE_NOTIFY === "1") {
    return false;
  }
  const safeTitle = String(title || "Colab GPU Hub").replace(/[<>&'"]/g, " ");
  const safeBody = String(body || "").replace(/[<>&'"]/g, " ").slice(0, 220);
  try {
    if (process.platform === "win32") {
      const ps = `
$ErrorActionPreference = 'SilentlyContinue'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">${safeTitle}</text><text id="2">${safeBody}</text></binding></visual></toast>')
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Colab GPU Hub').Show($toast)
`;
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return true;
    }
    if (process.platform === "darwin") {
      const script = `display notification ${JSON.stringify(safeBody)} with title ${JSON.stringify(safeTitle)}`;
      const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    if (process.platform === "linux") {
      const child = spawn("notify-send", [safeTitle, safeBody], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function finalizeRelayReady(handoffId, targetSessionName, targetSpec) {
  const handoff = (state.relayHandoffs || []).find((x) => x.id === handoffId);
  if (!handoff) return null;
  const sourceTasks = state.tasks
    .filter((t) => t.sessionName === handoff.sourceSession && t.status === "running")
    .map((t) => ({
      id: t.id,
      title: t.title,
      sourceAi: t.sourceAi,
      remotePid: t.remotePid,
      logPath: t.logPath,
      workdir: t.workdir,
    }));

  handoff.targetSession = targetSessionName;
  handoff.status = "ready_for_handoff";
  handoff.readyAt = nowIso();
  handoff.sourceTasks = sourceTasks;
  handoff.handoffPrompt = buildRelayHandoffPrompt(handoff, targetSpec);

  const filePath = path.join(HANDOFFS_DIR, `${handoff.id}-${handoff.sourceSession}-to-${targetSessionName}.md`);
  const latestPath = path.join(HANDOFFS_DIR, "latest-handoff.md");
  try {
    fs.mkdirSync(HANDOFFS_DIR, { recursive: true });
    fs.writeFileSync(filePath, handoff.handoffPrompt + "\n", "utf8");
    fs.writeFileSync(latestPath, handoff.handoffPrompt + "\n", "utf8");
    handoff.handoffFilePath = filePath;
  } catch {
    handoff.handoffFilePath = null;
  }

  const notified = sendDesktopNotification(
    `Colab GPU Hub · 新卡 ${targetSessionName} 已就绪`,
    `请通知原会话从 ${handoff.sourceSession} 交接到 ${targetSessionName}，交接完毕后执行 complete-relay 停掉旧卡。`
  );
  handoff.notifyResult = { desktopNotified: notified, ts: nowIso() };

  const src = state.sessions[handoff.sourceSession];
  if (src?.lockInfo) {
    src.lockInfo.relayTargetSession = targetSessionName;
    src.lockInfo.relayHandoffId = handoff.id;
    src.lockInfo.relayTriggeredAt = handoff.readyAt;
  }

  addEvent(
    "success",
    `24h 接力新卡 '${targetSessionName}' 已就绪！等待原会话从 '${handoff.sourceSession}' 完成交接并停旧卡 (工单 ${handoff.id})`,
    { handoffId: handoff.id, sourceSession: handoff.sourceSession, targetSession: targetSessionName }
  );
  return handoff;
}

async function completeRelay(params = {}) {
  const handoffId = String(params.handoffId || params.id || "").trim();
  const sourceSessionParam = String(params.sourceSession || params.from || "").trim();
  const stopOldSession = params.stopOldSession !== undefined ? Boolean(params.stopOldSession) : true;
  const forceWithoutTarget = Boolean(params.forceWithoutTarget);

  const list = state.relayHandoffs || [];
  let handoff = handoffId
    ? list.find((h) => h.id === handoffId)
    : list.find((h) => h.status === "ready_for_handoff" && (!sourceSessionParam || h.sourceSession === sourceSessionParam));

  if (!handoff) {
    return { ok: false, statusCode: 404, error: handoffId ? `接力工单 '${handoffId}' 不存在` : "当前没有待交接的 24h 接力工单" };
  }
  if (handoff.status === "completed") {
    return { ok: true, handoff, alreadyCompleted: true, message: `接力工单 '${handoff.id}' 已于此前完成` };
  }

  const tgtSess = state.sessions[handoff.targetSession];
  if (stopOldSession && !forceWithoutTarget && (!tgtSess || !tgtSess.active)) {
    return {
      ok: false,
      statusCode: 409,
      error: `接力新卡 '${handoff.targetSession}' 当前不在线，已拒绝停掉旧卡 '${handoff.sourceSession}' 以免中断任务（如仍需强制停旧卡请传 forceWithoutTarget=true）`,
    };
  }

  let stopResult = null;
  if (stopOldSession && state.sessions[handoff.sourceSession]?.active) {
    stopResult = await stopManagedSession({
      sessionName: handoff.sourceSession,
      force: true,
      sourceAi: params.sourceAi || "RelayComplete",
    });
    if (!stopResult.ok) {
      return {
        ok: false,
        statusCode: stopResult.statusCode || 502,
        error: `停掉旧卡 '${handoff.sourceSession}' 失败：${stopResult.error}`,
      };
    }
  }

  handoff.status = "completed";
  handoff.completedAt = nowIso();
  handoff.oldStopped = Boolean(stopOldSession && stopResult?.ok);
  clearSourceRelayPending(handoff.sourceSession, handoff.id);

  addEvent(
    "success",
    stopOldSession
      ? `24h 接力交接完毕：'${handoff.sourceSession}' → '${handoff.targetSession}'，旧卡已安全解锁停机止损`
      : `24h 接力工单 '${handoff.id}' 已标记完成（保留旧卡 '${handoff.sourceSession}'）`,
    { handoffId: handoff.id }
  );
  broadcast();
  return { ok: true, handoff, oldStopped: handoff.oldStopped };
}

function dismissRelay(params = {}) {
  const handoffId = String(params.handoffId || params.id || "").trim();
  const h = (state.relayHandoffs || []).find((x) => x.id === handoffId);
  if (!h) return { ok: false, statusCode: 404, error: `接力工单 '${handoffId}' 不存在` };
  h.status = "cancelled";
  h.completedAt = nowIso();
  clearSourceRelayPending(h.sourceSession, h.id);
  addEvent("info", `已关闭接力提示工单 '${h.id}'（旧卡 '${h.sourceSession}' 保持原状）`);
  broadcast();
  return { ok: true, handoff: h };
}

async function relaySession(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  if (!sessionName) {
    return { ok: false, statusCode: 400, error: "缺少 sessionName" };
  }
  const s = state.sessions[sessionName];
  if (!s || !s.active) {
    return { ok: false, statusCode: 404, error: `在线会话 '${sessionName}' 不存在，无法发起接力抢卡` };
  }
  if (state.sniper.running) {
    return { ok: false, statusCode: 409, error: "当前已有抢卡队列正在运行，请等待完成或先停止后再发起接力" };
  }

  const targetSessionName = String(params.targetSessionName || suggestNextSessionName()).trim();
  if (targetSessionName === sessionName) {
    return { ok: false, statusCode: 400, error: "接力目标会话名不能与当前旧卡同名" };
  }

  const cardId = s.cardId || inferCardIdFromHardware(s.hardware, s.shape);
  const rawQueue = Array.isArray(params.queue) && params.queue.length
    ? params.queue
    : [cardId, ...(s.lockInfo?.targetCardIds || []), "G4", "H100", "A100_HM"];
  const queue = [...new Set(rawQueue.map((x) => String(x).toUpperCase().trim()).filter((id) => Boolean(CATALOG_BY_ID[id])))];

  const li = s.lockInfo || {};
  const lockMaxHours = params.maxHours !== undefined
    ? Math.max(0, finiteNum(params.maxHours, 23))
    : (li.maxHours > 0 ? Math.min(23, li.maxHours) : 23);
  const lockMaxCu = params.maxCu !== undefined
    ? Math.max(0, finiteNum(params.maxCu, 240))
    : (li.maxCu > 0 ? li.maxCu : 240);

  const handoffId = `relay-${crypto.randomBytes(4).toString("hex")}`;
  const handoff = {
    id: handoffId,
    sourceSession: sessionName,
    targetSession: targetSessionName,
    status: "sniping",
    sourceAi: params.sourceAi || "Relay",
    sourceTasks: [],
    createdAt: nowIso(),
    readyAt: null,
    completedAt: null,
    handoffFilePath: null,
    handoffPrompt: "",
    notifyResult: null,
    oldStopped: false,
  };
  if (!Array.isArray(state.relayHandoffs)) state.relayHandoffs = [];
  state.relayHandoffs.unshift(handoff);
  if (state.relayHandoffs.length > 30) state.relayHandoffs.length = 30;

  const snipeRes = await startSnipe({
    queue,
    sessionName: targetSessionName,
    intervalSec: params.intervalSec ?? runtimeConfig.sniper.intervalSec ?? 8,
    maxRounds: params.maxRounds ?? Math.max(40, runtimeConfig.sniper.maxRounds ?? 40),
    autoLock: true,
    lockMaxHours,
    lockMaxCu,
    lockHeartbeatSec: li.heartbeatIntervalSec || 120,
    lockAutoRelay: Boolean(li.autoRelay),
    lockRelayLeadHours: li.relayLeadHours ?? 1.5,
    relayHandoffId: handoffId,
    relaySourceSession: sessionName,
    sourceAi: params.sourceAi || "Relay",
    taskHint: `接力 ${sessionName}（24h 防回收无缝换卡）`,
  });

  if (snipeRes.ok && s.lockInfo) {
    s.lockInfo.relayTriggeredAt = nowIso();
    s.lockInfo.relayTargetSession = snipeRes.sniper.sessionName;
    s.lockInfo.relayHandoffId = handoffId;
    addEvent(
      "info",
      `已为 '${sessionName}' 启动 24h 接力抢卡 → '${snipeRes.sniper.sessionName}'（优先 ${queue[0]}，旧卡保持运行不中断）`,
      { handoffId, sourceSession: sessionName, targetSession: snipeRes.sniper.sessionName }
    );
    broadcast();
  } else if (!snipeRes.ok) {
    handoff.status = "failed";
    handoff.completedAt = nowIso();
  }
  return {
    ...snipeRes,
    handoffId,
    sourceSession: sessionName,
    targetSession: snipeRes.sniper?.sessionName || targetSessionName,
  };
}

function stopSnipe() {
  if (!state.sniper.running) {
    return { ok: true, message: "当前没有运行中的抢卡任务" };
  }
  if (state.sniper.relayHandoffId) {
    const h = (state.relayHandoffs || []).find((x) => x.id === state.sniper.relayHandoffId);
    if (h && h.status === "sniping") {
      h.status = "cancelled";
      h.completedAt = nowIso();
      clearSourceRelayPending(h.sourceSession, h.id);
    }
  }
  if (sniperAbort) {
    sniperAbort.abort();
  }
  state.sniper.running = false;
  state.sniper.result = "已手动停止抢卡";
  state.sniper.finishedAt = nowIso();
  addSniperLog("warn", "用户点击停止抢卡");
  addEvent("info", "已手动停止抢卡队列");
  broadcast();
  return { ok: true, sniper: state.sniper };
}

function registerTask(params) {
  const id = String(params.id || `task-${crypto.randomBytes(4).toString("hex")}`);
  const sessionName = String(params.sessionName || params.session || "").trim();
  const s = state.sessions[sessionName];
  const gpuLabel = params.gpuLabel
    || (s?.hardwareProbe?.gpuName ? `${s.hardware} · ${s.hardwareProbe.gpuName}` : (s?.hardware || "未绑定会话"));
  const logPath = params.logPath ? String(params.logPath) : null;
  const pollMode = ["download", "exec", "push"].includes(params.pollMode)
    ? params.pollMode
    : (logPath ? (runtimeConfig.tasks?.defaultPollMode || "download") : "push");

  const task = {
    id,
    sessionName,
    gpuLabel,
    sourceAi: String(params.sourceAi || runtimeConfig.sourceAi || "Unknown AI"),
    title: String(params.title || "未命名 GPU 任务"),
    description: String(params.description || ""),
    command: String(params.command || ""),
    workdir: String(params.workdir || runtimeConfig.tasks?.defaultWorkdir || "/content"),
    status: String(params.status || "running"),
    remotePid: params.remotePid ? Number(params.remotePid) : null,
    logPath,
    rcPath: params.rcPath ? String(params.rcPath) : null,
    pollMode,
    logTail: String(params.logTail || "").slice(-3500),
    progressText: String(params.progressText || ""),
    exitCode: params.exitCode !== undefined ? params.exitCode : null,
    startedAt: nowIso(),
    updatedAt: nowIso(),
    finishedAt: params.status && ["succeeded", "failed", "cancelled"].includes(params.status) ? nowIso() : null,
    metadata: params.metadata || {},
  };
  const existingIdx = state.tasks.findIndex((t) => t.id === id);
  if (existingIdx >= 0) {
    state.tasks[existingIdx] = { ...state.tasks[existingIdx], ...task, startedAt: state.tasks[existingIdx].startedAt };
  } else {
    state.tasks.unshift(task);
    if (state.tasks.length > 200) state.tasks.length = 200;
  }
  addEvent("info", `[${task.sourceAi}] 派发任务至 ${sessionName || "GPU"}：${task.title}`, { taskId: id, sourceAi: task.sourceAi });
  broadcast();
  return { ok: true, task };
}

function updateTask(params) {
  const id = String(params.id || params.taskId || "").trim();
  if (!id) return { ok: false, statusCode: 400, error: "缺少 taskId / id" };
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return { ok: false, statusCode: 404, error: `任务 '${id}' 不存在` };
  if (params.status !== undefined) t.status = String(params.status);
  if (params.title !== undefined) t.title = String(params.title);
  if (params.description !== undefined) t.description = String(params.description);
  if (params.progressText !== undefined) t.progressText = String(params.progressText);
  if (params.logTail !== undefined) t.logTail = String(params.logTail).slice(-3500);
  if (params.remotePid !== undefined) t.remotePid = Number(params.remotePid);
  if (params.exitCode !== undefined) t.exitCode = Number(params.exitCode);
  if (params.pollMode !== undefined && ["download", "exec", "push"].includes(params.pollMode)) {
    t.pollMode = params.pollMode;
  }
  t.updatedAt = nowIso();
  if (["succeeded", "failed", "cancelled"].includes(t.status) && !t.finishedAt) {
    t.finishedAt = nowIso();
    addEvent(t.status === "succeeded" ? "success" : "warn", `[${t.sourceAi}] 任务结束 (${t.status})：${t.title}`, { taskId: id });
  }
  broadcast();
  const pendingRelayHandoffs = (state.relayHandoffs || []).filter(
    (h) => h.status === "ready_for_handoff" && (!t.sessionName || h.sourceSession === t.sessionName)
  );
  return { ok: true, task: t, pendingRelayHandoffs };
}

async function dispatchRemoteTask(params) {
  const sessionName = String(params.sessionName || params.session || "").trim();
  const command = String(params.command || "").trim();
  if (!sessionName) return { ok: false, statusCode: 400, error: "缺少 sessionName" };
  if (!command) return { ok: false, statusCode: 400, error: "缺少 command" };
  const s = state.sessions[sessionName];
  if (!s || !s.active) {
    await refreshFromColab();
    if (!state.sessions[sessionName]?.active) {
      return { ok: false, statusCode: 404, error: `会话 '${sessionName}' 未在线，请先抢卡或核对会话名` };
    }
  }

  const taskId = `task-${crypto.randomBytes(4).toString("hex")}`;
  const workdir = String(params.workdir || runtimeConfig.tasks?.defaultWorkdir || "/content");
  const logPath = `/content/hub_logs/${taskId}.log`;
  const rcPath = `/content/hub_logs/${taskId}.rc`;
  const b64Cmd = Buffer.from(command, "utf8").toString("base64");
  const b64Wd = Buffer.from(workdir, "utf8").toString("base64");

  const launchPy = `
import base64, json, os, subprocess
from pathlib import Path
Path("/content/hub_logs").mkdir(parents=True, exist_ok=True)
cmd = base64.b64decode("${b64Cmd}").decode("utf-8")
wd = base64.b64decode("${b64Wd}").decode("utf-8")
Path(wd).mkdir(parents=True, exist_ok=True)
rc_p = Path("${rcPath}")
log_p = Path("${logPath}")
rc_p.unlink(missing_ok=True)
lf = open(log_p, "wb")
proc = subprocess.Popen(
    ["bash", "-lc", f"cd {json.dumps(wd)} && ( {cmd} )\\nrc=$?\\necho $rc > ${rcPath}"],
    stdin=subprocess.DEVNULL,
    stdout=lf,
    stderr=subprocess.STDOUT,
    start_new_session=True,
    close_fds=True,
)
print("HUB_LAUNCH_JSON=" + json.dumps({"pid": proc.pid, "logPath": "${logPath}", "rcPath": "${rcPath}"}))
`;
  const res = await withSessionLock(sessionName, () => execPython(sessionName, launchPy, 35));
  const m = `${res.stdout}\n${res.stderr}`.match(/HUB_LAUNCH_JSON=(\{[^\n]+\})/);
  if (!m) {
    return { ok: false, statusCode: 502, error: `远端拉起任务失败：${summarizeError(res.stderr || res.stdout)}` };
  }
  const info = JSON.parse(m[1]);
  return registerTask({
    id: taskId,
    sessionName,
    sourceAi: params.sourceAi || "External AI",
    title: params.title || command.slice(0, 60),
    description: params.description || "",
    command,
    workdir,
    status: "running",
    remotePid: info.pid,
    logPath: info.logPath,
    rcPath: info.rcPath,
    pollMode: params.pollMode || runtimeConfig.tasks?.defaultPollMode || "download",
    progressText: `已启动远端 PID=${info.pid}`,
    metadata: params.metadata || {},
  });
}

function readTailSafe(filePath, maxChars = 3000) {
  try {
    const st = fs.statSync(filePath);
    const maxBytes = maxChars * 4;
    if (st.size <= maxBytes) {
      return fs.readFileSync(filePath, "utf8").slice(-maxChars);
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, Math.max(0, st.size - maxBytes));
      return buf.toString("utf8").slice(-maxChars);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

async function pollTaskLogsViaDownload(task) {
  const safeId = task.id.replace(/[^A-Za-z0-9_.-]/g, "_");
  const stamp = `${safeId}_${Date.now()}`;
  const tmpRc = path.join(TMP_DIR, `${stamp}.rc`);
  const tmpLog = path.join(TMP_DIR, `${stamp}.log`);
  let rc = null;
  let updated = false;

  try {
    if (task.rcPath) {
      const rcRes = await downloadFile(task.sessionName, task.rcPath, tmpRc, 20000);
      if (rcRes.ok) {
        const rawRc = fs.readFileSync(tmpRc, "utf8").trim();
        const parsed = Number.parseInt(rawRc, 10);
        rc = Number.isFinite(parsed) ? parsed : -1;
        updated = true;
      }
    }
    if (task.logPath) {
      const logRes = await downloadFile(task.sessionName, task.logPath, tmpLog, 25000);
      if (logRes.ok) {
        const tail = readTailSafe(tmpLog, 3000);
        if (tail) {
          task.logTail = tail;
          const lines = tail.split("\n").map((l) => l.trim()).filter(Boolean);
          if (lines.length) {
            task.progressText = lines[lines.length - 1].slice(0, 160);
          }
        }
        updated = true;
      }
    }
  } finally {
    try { fs.unlinkSync(tmpRc); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpLog); } catch { /* ignore */ }
  }

  if (updated) {
    task.updatedAt = nowIso();
    if (rc !== null) {
      task.exitCode = rc;
      task.status = rc === 0 ? "succeeded" : "failed";
      task.finishedAt = nowIso();
      addEvent(task.status === "succeeded" ? "success" : "warn", `[${task.sourceAi}] 任务 '${task.title}' 结束 (exit=${rc})`);
    }
    broadcast();
  }
  return updated;
}

async function pollTaskLogsViaExec(task) {
  const py = `
import json, os
from pathlib import Path
rc_p = Path(${JSON.stringify(task.rcPath || "")})
log_p = Path(${JSON.stringify(task.logPath)})
pid = ${task.remotePid ? Number(task.remotePid) : "None"}
alive = False
if pid:
    try:
        os.kill(pid, 0)
        alive = True
    except Exception:
        alive = False
rc = None
if rc_p.is_file():
    try:
        rc = int(rc_p.read_text().strip())
    except Exception:
        rc = -1
tail = ""
if log_p.is_file():
    txt = log_p.read_text(errors="replace")
    tail = txt[-3000:]
print("HUB_TASK_POLL=" + json.dumps({"alive": alive, "rc": rc, "tail": tail}))
`;
  const res = await withSessionLock(task.sessionName, () => execPython(task.sessionName, py, 20));
  const m = `${res.stdout}\n${res.stderr}`.match(/HUB_TASK_POLL=(\{[^\n]+\})/);
  if (!m) return false;
  const info = JSON.parse(m[1]);
  task.logTail = info.tail || task.logTail;
  const lines = (task.logTail || "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length) {
    task.progressText = lines[lines.length - 1].slice(0, 160);
  }
  task.updatedAt = nowIso();
  if (info.rc !== null) {
    task.exitCode = info.rc;
    task.status = info.rc === 0 ? "succeeded" : "failed";
    task.finishedAt = nowIso();
    addEvent(task.status === "succeeded" ? "success" : "warn", `[${task.sourceAi}] 任务 '${task.title}' 结束 (exit=${info.rc})`);
  } else if (!info.alive && task.remotePid) {
    task.status = "failed";
    task.finishedAt = nowIso();
    task.progressText = "远端进程已退出（未写入退出码）";
    addEvent("warn", `[${task.sourceAi}] 任务 '${task.title}' 远端进程已停止`);
  }
  broadcast();
  return true;
}

async function pollTaskLogs(task) {
  if (!task.sessionName || (!task.logPath && !task.rcPath)) return false;
  if (task.pollMode === "push") return false;
  const s = state.sessions[task.sessionName];
  if (!s || !s.active) return false;

  // Prefer zero-WebSocket pure HTTP download by default
  if (task.pollMode !== "exec") {
    return await pollTaskLogsViaDownload(task);
  }
  return await pollTaskLogsViaExec(task);
}

async function cancelTask(params) {
  const id = String(params.id || params.taskId || "").trim();
  if (!id) return { ok: false, statusCode: 400, error: "缺少 taskId" };
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return { ok: false, statusCode: 404, error: `任务 '${id}' 不存在` };
  if (t.remotePid && t.sessionName && state.sessions[t.sessionName]?.active) {
    const py = `
import os, signal
try:
    os.killpg(os.getpgid(${Number(t.remotePid)}), signal.SIGTERM)
except Exception:
    try:
        os.kill(${Number(t.remotePid)}, signal.SIGTERM)
    except Exception:
        pass
print("KILL_SENT")
`;
    await withSessionLock(t.sessionName, () => execPython(t.sessionName, py, 15));
  }
  t.status = "cancelled";
  t.finishedAt = nowIso();
  t.updatedAt = nowIso();
  t.progressText = `已被 ${params.sourceAi || "User"} 终止`;
  addEvent("warn", `已终止任务 [${t.sourceAi}] ${t.title}`);
  broadcast();
  const pendingRelayHandoffs = (state.relayHandoffs || []).filter(
    (h) => h.status === "ready_for_handoff" && (!t.sessionName || h.sourceSession === t.sessionName)
  );
  return { ok: true, task: t, pendingRelayHandoffs };
}

function clearFinishedTasks() {
  const before = state.tasks.length;
  state.tasks = state.tasks.filter((t) => t.status === "running" || t.status === "queued");
  const removed = before - state.tasks.length;
  if (removed > 0) {
    addEvent("info", `已清理 ${removed} 条已结束历史任务`);
    broadcast();
  }
  return { ok: true, removed, remaining: state.tasks.length };
}

function syncIdleSniperFromConfig() {
  if (!state.sniper || state.sniper.running) return;
  state.sniper.queue = [...(runtimeConfig.defaultQueue || ["G4", "H100", "A100_HM"])];
  state.sniper.intervalSec = runtimeConfig.sniper.intervalSec;
  state.sniper.maxRounds = runtimeConfig.sniper.maxRounds;
  state.sniper.autoLock = runtimeConfig.sniper.autoLock;
  state.sniper.lockMaxHours = runtimeConfig.sniper.lockMaxHours;
  state.sniper.lockMaxCu = runtimeConfig.sniper.lockMaxCu;
  state.sniper.lockHeartbeatSec = runtimeConfig.lock.heartbeatIntervalSec;
}

async function handleAction(action, params = {}) {
  switch (action) {
    case "get_state":
      return { ok: true, state: getSnapshot({ includeEvents: Boolean(params.includeEvents) }) };
    case "get_config": {
      configState = loadConfigDetails({ projectRoot: PROJECT_ROOT });
      runtimeConfig = configState.config;
      return {
        ok: true,
        config: runtimeConfig,
        fileConfig: configState.fileConfig,
        configPath: configState.configPath,
        envOverrides: configState.envOverrides,
      };
    }
    case "save_config": {
      const patch = params.config && typeof params.config === "object" ? params.config : params;
      const saved = saveConfig(patch, { projectRoot: PROJECT_ROOT });
      configState = saved;
      runtimeConfig = saved.config;
      syncIdleSniperFromConfig();
      addEvent(
        "info",
        `已保存用户配置至 ${saved.configPath}${saved.restartRequired ? `（更改了 ${saved.restartFields.join(", ")}，热重载后生效）` : "（已热生效）"}`
      );
      broadcast();
      return {
        ok: true,
        config: runtimeConfig,
        fileConfig: saved.fileConfig,
        configPath: saved.configPath,
        envOverrides: saved.envOverrides,
        restartRequired: saved.restartRequired,
        restartFields: saved.restartFields,
        state: getSnapshot(),
      };
    }
    case "reset_config": {
      const res = resetConfig({ projectRoot: PROJECT_ROOT });
      configState = res;
      runtimeConfig = res.config;
      syncIdleSniperFromConfig();
      addEvent("info", `已恢复默认配置 (${res.configPath})`);
      broadcast();
      return {
        ok: true,
        config: runtimeConfig,
        fileConfig: res.fileConfig,
        configPath: res.configPath,
        envOverrides: res.envOverrides,
        restartRequired: res.restartRequired,
        restartFields: res.restartFields,
        state: getSnapshot(),
      };
    }
    case "auth_status":
      return await checkAuthStatus({ broadcastUpdate: true });
    case "auth_logout":
      return await handleAuthLogout(params);
    case "auth_start_login":
      return await handleAuthStartLogin(params);
    case "auth_submit_code":
      return await handleAuthSubmitCode(params);
    case "auth_cancel_login":
      return handleAuthCancelLogin();
    case "get_events":
      return { ok: true, events: state.events.slice(0, 30) };
    case "refresh":
      await refreshFromColab({ probeNew: Boolean(params.probeNew) });
      return { ok: true, state: getSnapshot({ includeEvents: Boolean(params.includeEvents) }) };
    case "probe_session":
      return await probeAndRecord(String(params.sessionName || params.session || ""));
    case "start_snipe":
      return await startSnipe(params);
    case "stop_snipe":
      return stopSnipe();
    case "lock_session":
      return lockSession(params);
    case "update_lock":
      return updateLock(params);
    case "relay_session":
      return await relaySession(params);
    case "complete_relay":
      return await completeRelay(params);
    case "dismiss_relay":
      return dismissRelay(params);
    case "get_handoffs":
      return {
        ok: true,
        relayHandoffs: (state.relayHandoffs || []).slice(0, 20),
        pendingRelayHandoffs: (state.relayHandoffs || []).filter((h) => h.status === "ready_for_handoff"),
      };
    case "unlock_session":
      return unlockSession(params);
    case "stop_session":
      return await stopManagedSession(params);
    case "register_task":
      return registerTask(params);
    case "update_task":
      return updateTask(params);
    case "dispatch_task":
      return await dispatchRemoteTask(params);
    case "poll_task": {
      const id = String(params.id || params.taskId || "").trim();
      const t = state.tasks.find((x) => x.id === id);
      if (!t) return { ok: false, statusCode: 404, error: `任务 '${id}' 不存在` };
      const prevMode = t.pollMode;
      if (prevMode === "push" && (t.logPath || t.rcPath)) t.pollMode = "download";
      await pollTaskLogs(t);
      t.pollMode = prevMode;
      const pendingRelayHandoffs = (state.relayHandoffs || []).filter(
        (h) => h.status === "ready_for_handoff" && (!t.sessionName || h.sourceSession === t.sessionName)
      );
      return { ok: true, task: t, pendingRelayHandoffs };
    }
    case "cancel_task":
      return await cancelTask(params);
    case "delete_task": {
      const id = String(params.id || params.taskId || "").trim();
      const idx = state.tasks.findIndex((x) => x.id === id);
      if (idx < 0) return { ok: false, statusCode: 404, error: `任务 '${id}' 不存在` };
      state.tasks.splice(idx, 1);
      broadcast();
      return { ok: true };
    }
    case "clear_finished_tasks":
      return clearFinishedTasks();
    case "shutdown": {
      if (!shuttingDown) {
        shuttingDown = true;
        addEvent("info", `收到热重载/关闭指令，正在安全落盘退出 (PID=${process.pid})`);
        saveState();
        setTimeout(() => gracefulExit(0), 120);
      }
      return { ok: true, pid: process.pid, message: "正在安全落盘并退出守护进程" };
    }
    default:
      return { ok: false, statusCode: 400, error: `未知动作: ${action}` };
  }
}

// Single-flight background supervisor loop: heartbeats, single-card safety valves, and pure-HTTP task polling
async function runSupervisorTick() {
  if (supervisorInFlight || shuttingDown) return;
  supervisorInFlight = true;
  try {
    const activeSessions = Object.values(state.sessions).filter((s) => s.active);
    const hasLocked = activeSessions.some((s) => s.locked);
    const runningPollTasks = state.tasks.filter(
      (t) => t.status === "running" && t.pollMode !== "push" && (t.logPath || t.rcPath) && state.sessions[t.sessionName]?.active
    );

    if (hasLocked || runningPollTasks.length > 0) {
      await refreshFromColab({ probeNew: false });
    }

    const nowMs = Date.now();
    for (const s of Object.values(state.sessions)) {
      if (!s.active || !s.locked || !s.lockInfo) continue;
      accrueSessionCu(s, nowMs);

      // 0. Proactive 24h hard-limit auto-relay (grabs fresh card BEFORE Google 24h VM recycle)
      if (s.lockInfo.autoRelay && !s.lockInfo.relayTriggeredAt) {
        const life = computeVmLifecycle(s, nowMs);
        const lead = Math.max(0.5, Math.min(6, finiteNum(s.lockInfo.relayLeadHours, 1.5)));
        const triggerAtHrs = Math.max(1, COLAB_HARD_LIMIT_HOURS - lead);
        const existingRelayActive = Boolean(
          s.lockInfo.relayTargetSession && state.sessions[s.lockInfo.relayTargetSession]?.active
        );
        if (life && life.ageHours >= triggerAtHrs && !existingRelayActive && !state.sniper.running) {
          addEvent(
            "warn",
            `24h 接力触发：会话 '${s.name}' 已运行 ${life.ageHours.toFixed(1)}h（距 Google 24h 回收剩 ${life.remainingHours.toFixed(1)}h），自动提前抢占接力卡！`
          );
          await relaySession({ sessionName: s.name, sourceAi: "AutoRelay" });
        }
      }

      // 1. Check maxHours safety valve
      if (s.lockInfo.maxHours > 0 && s.lockInfo.lockedAt) {
        const hrs = (nowMs - Date.parse(s.lockInfo.lockedAt)) / 3600000;
        if (hrs >= s.lockInfo.maxHours) {
          addEvent("warn", `安全阀触发：会话 '${s.name}' 已达锁定时长上限 ${s.lockInfo.maxHours}h，自动解锁停机止损！`);
          await stopManagedSession({ sessionName: s.name, force: true, sourceAi: "SafetyValve" });
          continue;
        }
      }
      // 2. Check single-card maxCu safety valve (independent of other concurrent cards!)
      if (s.lockInfo.maxCu > 0 && (s.lockInfo.estimatedCuSpent || 0) >= s.lockInfo.maxCu) {
        addEvent(
          "warn",
          `安全阀触发：会话 '${s.name}' 单卡估算已消耗 ${s.lockInfo.estimatedCuSpent.toFixed(2)} CU >= 上限 ${s.lockInfo.maxCu} CU，自动解锁停机止损！`
        );
        await stopManagedSession({ sessionName: s.name, force: true, sourceAi: "SafetyValve" });
        continue;
      }
      // 3. Heartbeat keep-alive
      const lastHb = s.lockInfo.lastHeartbeatAt ? Date.parse(s.lockInfo.lastHeartbeatAt) : 0;
      const intervalMs = (s.lockInfo.heartbeatIntervalSec || 120) * 1000;
      if (nowMs - lastHb >= intervalMs) {
        await runHeartbeatFor(s.name);
      }
    }

    for (const t of runningPollTasks) {
      await pollTaskLogs(t);
    }
  } catch {
    // keep daemon resilient
  } finally {
    supervisorInFlight = false;
  }
}

const supervisorTimer = setInterval(() => {
  void runSupervisorTick();
}, SUPERVISOR_MS);

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c.toString("utf8"); });
    req.on("end", () => {
      if (!data.trim()) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        resolve({ ok: true, body: JSON.parse(data) });
      } catch (err) {
        resolve({ ok: false, error: `JSON 解析失败: ${err.message}` });
      }
    });
  });
}

function sendJson(res, status, obj) {
  const { statusCode: _omit, ...cleanObj } = obj || {};
  const body = JSON.stringify(cleanObj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

function getWebHtmlPath() {
  const envPath = process.env.COLAB_HUB_WEB_HTML;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates = [
    path.join(PROJECT_ROOT, "dist", "web-app.html"),
    path.join(PROJECT_ROOT, "web-app.html"),
    path.join(PROJECT_ROOT, "dist", "mcp-app.html"),
    path.join(PROJECT_ROOT, "mcp-app.html"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const htmlPath = getWebHtmlPath();
    if (!htmlPath) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Colab GPU Hub Web UI not built yet. Run `npm run build`.");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    });
    res.end(fs.readFileSync(htmlPath, "utf8"));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const { cliPath, mcpEntryPath } = resolveRuntimePaths();
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      version: VERSION,
      buildId: BUILD_ID,
      startedAt: STARTED_AT,
      port: PORT,
      cliPath,
      mcpEntryPath,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    configState = loadConfigDetails({ projectRoot: PROJECT_ROOT });
    runtimeConfig = configState.config;
    sendJson(res, 200, {
      ok: true,
      config: runtimeConfig,
      fileConfig: configState.fileConfig,
      configPath: configState.configPath,
      envOverrides: configState.envOverrides,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const includeEvents = url.searchParams.get("includeEvents") === "1";
    sendJson(res, 200, { ok: true, state: getSnapshot({ includeEvents }) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(`event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/action") {
    const parsed = await readBody(req);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: parsed.error });
      return;
    }
    const body = parsed.body || {};
    const action = String(body.action || "").trim();
    if (!action) {
      sendJson(res, 400, { ok: false, error: "缺少 action 字段" });
      return;
    }
    // Support both nested `{ action, params: {...} }` and flat `{ action, taskId, ... }`
    let params = {};
    if (body.params && typeof body.params === "object" && !Array.isArray(body.params)) {
      params = body.params;
    } else {
      for (const [k, v] of Object.entries(body)) {
        if (k !== "action" && k !== "params") params[k] = v;
      }
    }
    const result = await handleAction(action, params);
    const status = result.ok ? 200 : (result.statusCode || 400);
    sendJson(res, status, result);
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not Found" });
});

function gracefulExit(code = 0) {
  clearInterval(supervisorTimer);
  clearActiveLoginHandle();
  saveState();
  for (const res of sseClients) {
    try { res.end(); } catch { /* ignore */ }
  }
  sseClients.clear();
  try {
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 1500).unref();
  } catch {
    process.exit(code);
  }
}

process.on("SIGINT", () => gracefulExit(0));
process.on("SIGTERM", () => gracefulExit(0));

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    process.exit(0);
  }
  console.error("Daemon server error:", err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  fs.writeFileSync(PID_PATH, String(process.pid), "utf8");
  addEvent("info", `Colab GPU Hub v${VERSION} 守护进程已就绪 (${HOST}:${PORT}, PID=${process.pid})`);
  broadcast();
  if (process.env.COLAB_HUB_SKIP_BOOT_REFRESH !== "1") {
    void refreshFromColab({ probeNew: true });
  }
});
