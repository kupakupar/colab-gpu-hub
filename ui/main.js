import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

import {
  actionSuccessMessage,
  aiClass,
  buildAiHandoffPrompt,
  deriveDefaultTaskTitle,
  esc,
  estimateSnipeBudget,
  fmtClockTime,
  fmtDuration,
  fmtRelTime,
  formatExitCode,
  pollModeLabel,
  statusMeta,
} from "./lib/copy.js";
import { ICONS } from "./lib/icons.js";
import {
  captureChipRects,
  playFlipChips,
  prefersReducedMotion,
  smoothScrollIntoView,
  syncSegmentedIndicator,
} from "./lib/motion.js";
import { createApiClient } from "./services/api.js";
import {
  clampSnipeInput,
  createHubStore,
  getTaskSourceFilters,
  VALID_TABS,
} from "./store/hub-store.js";

const MODE = window.__COLAB_HUB_MODE__ || "web";
const UI_HASH = window.__COLAB_HUB_UI_HASH__ || "";
const IS_MCP = MODE === "mcp" && window.self !== window.top;

let mcpApp = null;
let toastTimer = null;
let toastExitTimer = null;
let highlightTimer = null;
let eventSource = null;
let urlThemeLocked = false;

const hashTab = (!IS_MCP && window.location.hash)
  ? window.location.hash.replace(/^#/, "").trim()
  : null;
const hub = createHubStore({ initialHashTab: hashTab });
const api = createApiClient({ isMcp: IS_MCP, getMcpApp: () => mcpApp });

function $(id) {
  return document.getElementById(id);
}

function isUserTypingInside(container) {
  if (!container) return false;
  const active = document.activeElement;
  if (!active || !container.contains(active)) return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function hasActiveSelectionInside(container) {
  if (!container || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !String(sel).trim()) return false;
  try {
    return container.contains(sel.anchorNode) || container.contains(sel.focusNode);
  } catch {
    return false;
  }
}

function showToast(msg, type = "ok", opts = {}) {
  const { actionLabel = null, onAction = null, durationMs = null } = opts;
  const el = $("toast-bar");
  const msgEl = $("toast-msg");
  const actBtn = $("toast-act-btn");
  if (!el || !msgEl) return;

  hub.state.toast = { message: msg, type, actionLabel, onAction };
  clearTimeout(toastExitTimer);
  msgEl.textContent = msg;
  el.className = `toast ${type}`;

  if (actionLabel && typeof onAction === "function") {
    actBtn.textContent = actionLabel;
    actBtn.classList.remove("hidden");
    actBtn.onclick = async () => {
      hideToast();
      await onAction();
    };
  } else {
    actBtn.classList.add("hidden");
    actBtn.onclick = null;
  }

  clearTimeout(toastTimer);
  const ttl = durationMs ?? (actionLabel ? 6500 : (type === "err" ? 6000 : 4200));
  if (ttl > 0) {
    toastTimer = setTimeout(() => hideToast(), ttl);
  }
}

function hideToast() {
  clearTimeout(toastTimer);
  clearTimeout(toastExitTimer);
  hub.state.toast = null;
  const el = $("toast-bar");
  if (!el || el.classList.contains("hidden")) return;
  if (prefersReducedMotion()) {
    el.classList.remove("is-leaving");
    el.classList.add("hidden");
    return;
  }
  el.classList.add("is-leaving");
  toastExitTimer = setTimeout(() => {
    el.classList.add("hidden");
    el.classList.remove("is-leaving");
  }, 160);
}

function syncTabDom({ animate = true } = {}) {
  const tab = hub.state.activeTab;
  let activeBtn = null;
  document.querySelectorAll(".tab").forEach((b) => {
    const isAct = b.dataset.tab === tab;
    b.classList.toggle("active", isAct);
    b.setAttribute("aria-selected", isAct ? "true" : "false");
    b.tabIndex = isAct ? 0 : -1;
    if (isAct) activeBtn = b;
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${tab}`);
  });
  const tabsEl = $("main-tabs");
  if (tabsEl && activeBtn) {
    requestAnimationFrame(() => syncSegmentedIndicator(tabsEl, activeBtn, { animate }));
  }
}

function setTab(tab, { manual = true } = {}) {
  if (!hub.setTab(tab, { manual })) return;
  syncTabDom({ animate: true });
  if (!IS_MCP && manual) {
    try {
      window.history.replaceState(null, "", `#${tab}`);
    } catch {
      // ignore sandbox history errors
    }
  }
}

function updateChromeStatus() {
  const s = hub.state;
  const data = s.data;
  const badge = $("conn-badge");
  const connBanner = $("conn-banner");
  const connBannerText = $("conn-banner-text");
  const bootPanel = $("boot-panel");
  const bootLoading = $("boot-loading");
  const bootError = $("boot-error");
  const mainBody = $("main-body");

  if (s.bootStatus === "loading") {
    bootPanel?.classList.remove("hidden");
    bootLoading?.classList.remove("hidden");
    bootError?.classList.add("hidden");
    mainBody?.classList.add("hidden");
  } else if (s.bootStatus === "error") {
    bootPanel?.classList.remove("hidden");
    bootLoading?.classList.add("hidden");
    bootError?.classList.remove("hidden");
    if ($("boot-error-desc")) {
      $("boot-error-desc").textContent = s.bootError || "请确认本机 Colab GPU Hub 服务正常运行后再试。";
    }
    mainBody?.classList.add("hidden");
  } else {
    bootPanel?.classList.add("hidden");
    mainBody?.classList.remove("hidden");
  }

  if (badge) {
    if (s.reloadStatus === "reloading") {
      badge.textContent = "正在安全重启后台服务并重新握手...";
      badge.classList.add("conn-warn");
    } else if (s.connStatus === "reconnecting" || s.connStatus === "offline") {
      badge.textContent = "本地后台连接中断，正在尝试恢复...";
      badge.classList.add("conn-warn");
    } else if (!data) {
      badge.textContent = "正在连接本地后台服务...";
      badge.classList.remove("conn-warn");
    } else if (IS_MCP) {
      badge.textContent = `Antigravity 控制台 · v${data.version || "1.1.0"}${UI_HASH ? ` · #${UI_HASH}` : ""} (:${data.daemonPort})`;
      badge.classList.remove("conn-warn");
    } else {
      badge.textContent = `独立网页控制台 · 实时推送已连接 (v${data.version || "1.1.0"}${UI_HASH ? ` · #${UI_HASH}` : ""})`;
      badge.classList.remove("conn-warn");
    }
  }

  const uiUpdateEl = $("ui-update-banner");
  if (uiUpdateEl && data) {
    const hasNewUi = Boolean(UI_HASH && data.uiHash && data.uiHash !== UI_HASH);
    uiUpdateEl.classList.toggle("hidden", !hasNewUi);
  }

  if (connBanner) {
    const showConnWarn = s.bootStatus === "ready" && (s.connStatus === "reconnecting" || s.connStatus === "offline");
    connBanner.classList.toggle("hidden", !showConnWarn);
    if (showConnWarn && connBannerText) {
      connBannerText.textContent = s.reloadStatus === "reloading"
        ? "后台服务正在无损热重载，全部锁卡保持运行，正在等待重新连接..."
        : "本地后台推送暂时中断，当前展示为上次缓存状态，正在自动重连...";
    }
  }

  const staleEl = $("stale-banner");
  const reloadBtn = $("btn-reload-daemon");
  if (staleEl && data) {
    staleEl.classList.toggle("hidden", !data.daemonStale);
    if (reloadBtn) {
      const busy = s.reloadStatus === "reloading" || hub.isPending("reload_daemon");
      reloadBtn.disabled = busy;
      reloadBtn.textContent = api.canHotReloadDaemon()
        ? (busy ? "热重载中..." : "无损热重载")
        : "复制热重载命令";
    }
  }
}

function updateSnipeFormSummary() {
  const s = hub.state;
  const data = s.data;
  const autoLock = Boolean($("inp-autolock")?.checked);
  s.snipeAutoLock = autoLock;

  const hField = $("field-max-hours");
  const cField = $("field-max-cu");
  const presetsEl = $("snipe-presets");
  const offNote = $("autolock-off-note");
  hField?.classList.toggle("field-disabled", !autoLock);
  cField?.classList.toggle("field-disabled", !autoLock);
  if ($("inp-max-hours")) $("inp-max-hours").disabled = !autoLock;
  if ($("inp-max-cu")) $("inp-max-cu").disabled = !autoLock;
  presetsEl?.classList.toggle("is-muted", !autoLock);
  offNote?.classList.toggle("hidden", autoLock);

  const maxH = Number($("inp-max-hours")?.value || 0);
  const maxCu = Number($("inp-max-cu")?.value || 0);
  s.snipeMaxHours = maxH;
  s.snipeMaxCu = maxCu;

  const activePreset = hub.detectMatchingPreset(maxH, maxCu);
  document.querySelectorAll("#snipe-presets .chip").forEach((chip) => {
    chip.classList.toggle("active", autoLock && chip.dataset.preset === activePreset);
    chip.disabled = !autoLock;
  });

  const intervalVal = Number($("inp-interval")?.value || 8);
  const roundsVal = Number($("inp-rounds")?.value || 40);
  s.snipeIntervalSec = intervalVal;
  s.snipeMaxRounds = roundsVal;
  const activePace = hub.detectMatchingPace(intervalVal);
  document.querySelectorAll("#snipe-paces .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.pace === activePace);
  });

  const advSum = $("snipe-advanced-summary");
  if (advSum) {
    const sessName = $("inp-session")?.value.trim() || data?.suggestedSessionName || "gpu-hub-1";
    advSum.textContent = `高级抢卡参数（会话名：${sessName} · 间隔 ${intervalVal} 秒 · 最多 ${roundsVal} 轮）`;
  }

  const budgetEl = $("snipe-budget-preview");
  if (budgetEl) {
    const est = estimateSnipeBudget(data?.catalog || [], s.selectedQueue, { autoLock, maxHours: maxH, maxCu });
    budgetEl.textContent = est.text;
    budgetEl.className = `budget-preview num ${est.level === "warn" ? "is-warn" : ""}`;
  }

  const startBtn = $("btn-start-snipe");
  if (startBtn) {
    const busy = hub.isPending("snipe:start");
    startBtn.disabled = busy || s.selectedQueue.length === 0;
    if (busy) {
      startBtn.textContent = "启动中...";
    } else if (s.selectedQueue.length) {
      const firstSpec = (data?.catalog || []).find((c) => c.id === s.selectedQueue[0]);
      const label = firstSpec?.id || s.selectedQueue[0];
      startBtn.innerHTML = `${ICONS.bolt}<span>启动抢卡（${esc(label)} 优先）</span>`;
    } else {
      startBtn.textContent = "请先选择目标显卡";
    }
  }

  const stopBtn = $("btn-stop-snipe");
  if (stopBtn) {
    const stopBusy = hub.isPending("snipe:stop");
    stopBtn.disabled = stopBusy;
    stopBtn.innerHTML = stopBusy ? "停止中..." : `${ICONS.stop}<span>停止抢卡</span>`;
  }
}

function applyThemePreference(theme) {
  if (IS_MCP || urlThemeLocked) return;
  if (theme === "light" || theme === "dark") {
    document.documentElement.setAttribute("data-theme", theme);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
}

function applyConfigDefaultsToForms(cfg, { force = false } = {}) {
  if (!cfg) return;
  if (!force && hub.state.snipeDefaultsApplied) return;
  hub.state.snipeDefaultsApplied = true;

  if ($("inp-interval") && (force || document.activeElement !== $("inp-interval"))) {
    $("inp-interval").value = String(cfg.sniper?.intervalSec ?? 8);
  }
  if ($("inp-rounds") && (force || document.activeElement !== $("inp-rounds"))) {
    $("inp-rounds").value = String(cfg.sniper?.maxRounds ?? 40);
  }
  if ($("inp-max-hours") && (force || document.activeElement !== $("inp-max-hours"))) {
    $("inp-max-hours").value = String(cfg.sniper?.lockMaxHours ?? 8);
  }
  if ($("inp-max-cu") && (force || document.activeElement !== $("inp-max-cu"))) {
    $("inp-max-cu").value = String(cfg.sniper?.lockMaxCu ?? 120);
  }
  if ($("inp-autolock")) {
    $("inp-autolock").checked = cfg.sniper?.autoLock !== false;
  }
  if ($("inp-autorelay")) {
    $("inp-autorelay").checked = Boolean(cfg.lock?.autoRelay);
  }
  if ($("disp-workdir") && (force || document.activeElement !== $("disp-workdir"))) {
    $("disp-workdir").value = cfg.tasks?.defaultWorkdir || "/content";
  }
  if ($("disp-source") && !IS_MCP && (force || document.activeElement !== $("disp-source"))) {
    $("disp-source").value = cfg.sourceAi || "Antigravity";
  }
}

function renderSettings({ force = false } = {}) {
  const data = hub.state.data;
  if (!data) return;
  const cfg = data.fileConfig || data.config;
  if (!cfg) return;

  if ($("cfg-file-path") && data.configPath) {
    $("cfg-file-path").textContent = data.configPath;
  }

  const envNote = $("cfg-env-note");
  const envOverrides = data.envOverrides || [];
  if (envNote) {
    if (envOverrides.length) {
      const list = envOverrides.map((x) => `${x.envVar} -> ${x.key}`).join(" · ");
      envNote.textContent = `当前以下配置项正由环境变量/.env 覆盖（优先级高于 config.json）：${list}`;
      envNote.classList.remove("hidden");
    } else {
      envNote.classList.add("hidden");
    }
  }

  const restartNote = $("cfg-restart-note");
  const restartBtn = $("btn-cfg-reload");
  if (restartNote) {
    const showRestart = Boolean(hub.state.configRestartRequired);
    restartNote.classList.toggle("hidden", !showRestart);
    if (showRestart && $("cfg-restart-note-text")) {
      const fields = (hub.state.configRestartFields || []).join(", ");
      $("cfg-restart-note-text").textContent = `已保存运行环境变更（${fields || "端口/目录"}），执行无损热重载后即可生效（全部锁卡不受影响）。`;
    }
    if (restartBtn) {
      restartBtn.textContent = api.canHotReloadDaemon() ? "无损热重载" : "复制热重载命令";
    }
  }

  const dirtyPill = $("cfg-dirty-pill");
  if (dirtyPill) {
    dirtyPill.textContent = hub.state.settingsDirty ? "有未保存修改" : "已同步";
    dirtyPill.className = `status-badge ${hub.state.settingsDirty ? "warn" : "idle"}`;
  }

  const saveBusy = hub.isPending("config:save");
  const resetBusy = hub.isPending("config:reset");
  if ($("btn-save-config")) {
    $("btn-save-config").disabled = saveBusy || resetBusy;
    $("btn-save-config").textContent = saveBusy ? "保存中..." : "保存配置";
  }
  if ($("btn-discard-config")) {
    $("btn-discard-config").disabled = !hub.state.settingsDirty || saveBusy;
  }
  if ($("btn-confirm-reset-config")) {
    $("btn-confirm-reset-config").disabled = resetBusy;
    $("btn-confirm-reset-config").textContent = resetBusy ? "恢复中..." : "确认恢复默认";
  }
  if ($("cfg-reset-confirm")) {
    $("cfg-reset-confirm").classList.toggle("hidden", !hub.state.confirmations.has("reset_config"));
  }

  if (!force && (hub.state.settingsDirty || isUserTypingInside($("panel-settings")))) {
    return;
  }

  const setVal = (id, val) => {
    const el = $(id);
    if (el) el.value = String(val ?? "");
  };
  const setChk = (id, val) => {
    const el = $(id);
    if (el) el.checked = Boolean(val);
  };

  setVal("cfg-theme", cfg.theme || "auto");
  setVal("cfg-host", cfg.host || "127.0.0.1");
  setVal("cfg-port", cfg.port ?? 47920);
  setVal("cfg-source-ai", cfg.sourceAi || "Antigravity");
  setVal("cfg-supervisor-ms", cfg.supervisorIntervalMs ?? 30000);
  setVal("cfg-colab-bin", cfg.colabBin || "");
  setVal("cfg-colab-auth", cfg.colabAuth || "oauth2");
  setVal("cfg-data-dir", cfg.dataDir || "");
  setVal("cfg-plugin-dir", cfg.pluginDir || "");
  setVal("cfg-queue", Array.isArray(cfg.defaultQueue) ? cfg.defaultQueue.join(",") : "G4,H100,A100_HM");
  setVal("cfg-session-prefix", cfg.defaultSessionPrefix || "gpu-hub");
  setVal("cfg-snipe-interval", cfg.sniper?.intervalSec ?? 8);
  setVal("cfg-snipe-rounds", cfg.sniper?.maxRounds ?? 40);
  setVal("cfg-lock-hours", cfg.sniper?.lockMaxHours ?? 8);
  setVal("cfg-lock-cu", cfg.sniper?.lockMaxCu ?? 120);
  setVal("cfg-heartbeat-sec", cfg.lock?.heartbeatIntervalSec ?? 120);
  setVal("cfg-relay-lead", cfg.lock?.relayLeadHours ?? 1.5);
  setVal("cfg-workdir", cfg.tasks?.defaultWorkdir || "/content");
  setVal("cfg-poll-mode", cfg.tasks?.defaultPollMode || "download");
  setChk("cfg-auto-lock", cfg.sniper?.autoLock !== false);
  setChk("cfg-auto-relay", Boolean(cfg.lock?.autoRelay));
  setChk("cfg-auto-regrab", Boolean(cfg.lock?.autoRegrab));
  setChk("cfg-desktop-notify", cfg.notifications?.desktop !== false);
}

function readSettingsFormPayload() {
  const queueArr = String($("cfg-queue")?.value || "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  return {
    theme: $("cfg-theme")?.value || "auto",
    host: $("cfg-host")?.value.trim() || "127.0.0.1",
    port: Number($("cfg-port")?.value || 47920),
    sourceAi: $("cfg-source-ai")?.value.trim() || "Antigravity",
    supervisorIntervalMs: Number($("cfg-supervisor-ms")?.value || 30000),
    colabBin: $("cfg-colab-bin")?.value.trim() || "",
    colabAuth: $("cfg-colab-auth")?.value || "oauth2",
    dataDir: $("cfg-data-dir")?.value.trim() || "",
    pluginDir: $("cfg-plugin-dir")?.value.trim() || "",
    defaultQueue: queueArr.length ? queueArr : ["G4", "H100", "A100_HM"],
    defaultSessionPrefix: $("cfg-session-prefix")?.value.trim() || "gpu-hub",
    sniper: {
      intervalSec: Number($("cfg-snipe-interval")?.value || 8),
      maxRounds: Number($("cfg-snipe-rounds")?.value || 40),
      autoLock: Boolean($("cfg-auto-lock")?.checked),
      lockMaxHours: Number($("cfg-lock-hours")?.value || 0),
      lockMaxCu: Number($("cfg-lock-cu")?.value || 0),
    },
    lock: {
      heartbeatIntervalSec: Number($("cfg-heartbeat-sec")?.value || 120),
      autoRegrab: Boolean($("cfg-auto-regrab")?.checked),
      autoRelay: Boolean($("cfg-auto-relay")?.checked),
      relayLeadHours: Number($("cfg-relay-lead")?.value || 1.5),
    },
    tasks: {
      defaultWorkdir: $("cfg-workdir")?.value.trim() || "/content",
      defaultPollMode: $("cfg-poll-mode")?.value || "download",
    },
    notifications: {
      desktop: Boolean($("cfg-desktop-notify")?.checked),
    },
  };
}

function openExternalUrl(url, fallbackToast = null) {
  if (!url) return;
  if (IS_MCP && mcpApp) {
    mcpApp.openLink({ url }).catch(() => {
      showToast(fallbackToast || `请在浏览器打开：${url}`, "warn");
    });
  } else {
    const win = window.open(url, "_blank", "noopener,noreferrer");
    if (!win) {
      showToast(fallbackToast || "浏览器拦截了弹窗，请点「复制授权链接」后手动打开", "warn");
    }
  }
}

function renderAuthPanel() {
  const data = hub.state.data;
  const auth = data?.auth || { status: "unknown", provider: data?.config?.colabAuth || "oauth2" };
  const activeCount = (data?.sessions || []).filter((s) => s.active).length;

  const topBtn = $("btn-account-drawer");
  const topLabel = $("btn-account-label");
  if (topBtn && topLabel) {
    if (auth.status === "unauthenticated") {
      topLabel.textContent = "登录 Google 账号";
      topBtn.className = "btn btn-warn btn-sm";
      topBtn.title = "当前未登录 Google Colab，点击展开可视化登录向导";
    } else if (auth.status === "awaiting_code" || auth.status === "submitting") {
      topLabel.textContent = "等待授权码...";
      topBtn.className = "btn btn-primary btn-sm";
      topBtn.title = "正在进行 Google OAuth 可视化授权";
    } else if (auth.status === "authenticated") {
      topLabel.textContent = "Google 账号";
      topBtn.className = "btn btn-secondary btn-sm";
      topBtn.title = `当前登录：${auth.email || "已登录"} · 点击查看或一键切换账号`;
    } else {
      topLabel.textContent = "Google 账号";
      topBtn.className = "btn btn-secondary btn-sm";
      topBtn.title = "查看、登录或一键切换 Google Colab 账号";
    }
  }

  const showPanel = hub.state.bootStatus === "ready" && (
    hub.state.authPanelOpen || auth.status === "awaiting_code" || auth.status === "submitting"
  );
  const banner = $("auth-banner");
  if (banner) {
    const showBanner = hub.state.bootStatus === "ready"
      && auth.status === "unauthenticated"
      && !showPanel;
    banner.classList.toggle("hidden", !showBanner);
  }

  const panel = $("auth-panel");
  if (!panel) return;
  panel.classList.toggle("hidden", !showPanel);
  if (!showPanel) return;

  const badge = $("auth-status-badge");
  const meta = $("auth-account-meta");
  const errBox = $("auth-error-box");
  const idleBar = $("auth-idle-actions");
  const wizard = $("auth-oauth-wizard");

  const statusMap = {
    authenticated: { text: "已登录", cls: "locked" },
    unauthenticated: { text: "未登录", cls: "warn" },
    awaiting_code: { text: "等待粘贴授权码", cls: "running" },
    submitting: { text: "验证授权码中...", cls: "running" },
    error: { text: "授权异常", cls: "danger" },
    unknown: { text: "待检测", cls: "idle" },
  };
  const sm = statusMap[auth.status] || statusMap.unknown;
  if (badge) {
    badge.textContent = sm.text;
    badge.className = `status-badge ${sm.cls}`;
  }

  if (meta) {
    if (auth.status === "authenticated") {
      const emailTxt = auth.email || "已授权 Google 账号";
      const expTxt = auth.expiresIn ? ` · 当前访问令牌剩余 ${auth.expiresIn}` : "";
      meta.textContent = `当前已登录账号：${emailTxt}（模式：${auth.provider || "oauth2"}${expTxt}）。无需打开命令行，可直接一键切换新号。`;
    } else if (auth.status === "awaiting_code" || auth.status === "submitting") {
      meta.textContent = "授权链接已就绪，请按下方两步完成浏览器登录并粘贴授权码（凭证仅保存在你本机官方 colab CLI 系统钥匙串中）。";
    } else if (auth.cliMissing) {
      meta.textContent = "本机尚未检测到 google-colab-cli，请先运行一键安装脚本或 `uv tool install google-colab-cli`。";
    } else if (auth.provider === "adc") {
      meta.textContent = "当前配置为无头 ADC 模式（--auth=adc）。如需使用浏览器可视化登录/切号，请先在「配置」页将认证策略切回 oauth2。";
    } else {
      meta.textContent = "当前本机尚未登录 Google Colab 账号。点击下方按钮自动生成授权页链接，两步即可完成登录。";
    }
  }

  if (errBox) {
    const showErr = Boolean(auth.error && auth.status !== "authenticated" && auth.status !== "awaiting_code" && auth.status !== "submitting");
    errBox.classList.toggle("hidden", !showErr);
    if (showErr) errBox.textContent = auth.error;
  }

  const inWizard = auth.status === "awaiting_code" || auth.status === "submitting";
  idleBar?.classList.toggle("hidden", inWizard);
  wizard?.classList.toggle("hidden", !inWizard);

  const loginBusy = hub.isPending("auth:start");
  const checkBusy = hub.isPending("auth:check");
  const logoutBusy = hub.isPending("auth:logout");
  const submitBusy = hub.isPending("auth:submit") || auth.status === "submitting";
  const isAuthed = auth.status === "authenticated";

  const btnLogin = $("btn-auth-login");
  const btnSwitch = $("btn-auth-switch");
  const btnCheck = $("btn-auth-check");
  const btnLogout = $("btn-auth-logout");
  const dangerZone = $("auth-danger-zone");

  if (btnLogin) {
    btnLogin.classList.toggle("hidden", isAuthed);
    btnLogin.disabled = loginBusy || checkBusy || Boolean(auth.cliMissing);
    btnLogin.textContent = loginBusy ? "正在生成授权链接..." : "获取授权链接并登录";
  }
  if (btnSwitch) {
    btnSwitch.classList.toggle("hidden", !isAuthed);
    btnSwitch.disabled = loginBusy || logoutBusy;
    btnSwitch.textContent = loginBusy ? "正在切号并生成链接..." : "一键切换 Google 账号";
  }
  if (btnCheck) {
    btnCheck.disabled = checkBusy || loginBusy;
    btnCheck.textContent = checkBusy ? "检测中..." : "刷新账号状态";
  }
  if (dangerZone) {
    dangerZone.classList.toggle("hidden", !isAuthed);
  }
  if (btnLogout) {
    btnLogout.disabled = logoutBusy || loginBusy;
    btnLogout.textContent = logoutBusy ? "退出中..." : "退出当前账号";
  }

  const confirmBox = $("auth-confirm-box");
  const confirmText = $("auth-confirm-text");
  const confirmOk = $("btn-auth-confirm-ok");
  const confirmKind = hub.state.confirmations.has("auth_switch")
    ? "auth_switch"
    : (hub.state.confirmations.has("auth_logout") ? "auth_logout" : null);
  if (confirmBox) {
    confirmBox.classList.toggle("hidden", !confirmKind || inWizard);
    if (confirmKind && confirmText && confirmOk) {
      const warnPrefix = activeCount > 0
        ? `当前旧号仍有 ${activeCount} 张在线显卡（退出或切号不会自动停掉旧号显卡，建议先去「在线显卡」停机免继续扣费）。`
        : "";
      if (confirmKind === "auth_switch") {
        confirmText.textContent = `${warnPrefix}确定清除当前登录态并立刻生成新账号授权链接？（按 Esc 取消）`;
        confirmOk.textContent = "确认切换账号";
      } else {
        confirmText.textContent = `${warnPrefix}确定退出当前本机 Google Colab 账号？（按 Esc 取消）`;
        confirmOk.textContent = "确认退出登录";
      }
      confirmOk.disabled = loginBusy || logoutBusy;
    }
  }

  const btnSubmit = $("btn-auth-submit-code");
  const inpCode = $("inp-auth-code");
  const btnOpenUrl = $("btn-auth-open-url");
  const btnCopyUrl = $("btn-auth-copy-url");
  const btnRetryUrl = $("btn-auth-retry-url");
  const btnCancel = $("btn-auth-cancel");
  if (btnSubmit) {
    btnSubmit.disabled = submitBusy;
    btnSubmit.textContent = submitBusy ? "正在校验并同步余额..." : "提交授权码完成登录";
  }
  if (inpCode) inpCode.disabled = submitBusy;
  if (btnOpenUrl) btnOpenUrl.disabled = submitBusy || !auth.authUrl;
  if (btnCopyUrl) btnCopyUrl.disabled = submitBusy || !auth.authUrl;
  if (btnRetryUrl) btnRetryUrl.disabled = submitBusy || loginBusy;
  if (btnCancel) btnCancel.disabled = submitBusy;
}

async function startVisualLogin({ switchAccount = false } = {}) {
  if (!hub.beginPending("auth:start")) return;
  hub.state.authPanelOpen = true;
  hub.clearConfirm("auth_switch");
  hub.clearConfirm("auth_logout");
  renderAuthPanel();
  try {
    const res = await api.callAction("auth_start_login", { switchAccount });
    if (res?.state) {
      hub.receiveServerState(res.state);
    }
    if (res?.ok) {
      if (res.alreadyAuthenticated) {
        showToast(`当前已登录 ${res.auth?.email || "Google 账号"}，余额已同步`, "ok");
      } else {
        if ($("inp-auth-code")) $("inp-auth-code").value = "";
        showToast("授权链接已生成：点击「点此打开 Google 授权页」，授权后把授权码粘贴到下方即可", "ok", { durationMs: 6000 });
      }
      renderAll({ forceSessions: true, forceTasks: true });
    } else {
      showToast(res?.error || "获取授权链接失败，请稍后重试", "err");
      await pullState(false);
    }
  } finally {
    hub.endPending("auth:start");
    renderAuthPanel();
  }
}

async function submitVisualAuthCode() {
  const code = String($("inp-auth-code")?.value || "").trim();
  if (!code) {
    showToast("请先粘贴 Google 授权页面显示的授权码（通常以 4/ 开头）", "err");
    $("inp-auth-code")?.focus();
    return;
  }
  if (!hub.beginPending("auth:submit")) return;
  renderAuthPanel();
  try {
    const res = await api.callAction("auth_submit_code", { code });
    if (res?.state) {
      hub.receiveServerState(res.state);
    }
    if (res?.ok) {
      if ($("inp-auth-code")) $("inp-auth-code").value = "";
      hub.state.authPanelOpen = false;
      const email = res.auth?.email ? ` ${res.auth.email}` : "";
      const bal = res.state?.usage?.balance;
      const balTxt = bal !== null && bal !== undefined ? `（余额 ${Number(bal).toFixed(2)} CU）` : "";
      showToast(`登录成功！已切换到${email || "新账号"}${balTxt}`, "ok", { durationMs: 6000 });
      renderAll({ forceSessions: true, forceTasks: true, forceSettings: true });
    } else {
      showToast(res?.error || "授权码验证失败，请重新生成链接后再试", "err");
      await pullState(false);
    }
  } finally {
    hub.endPending("auth:submit");
    renderAuthPanel();
  }
}

function renderAll({ forceSessions = false, forceTasks = false, forceSettings = false } = {}) {
  updateChromeStatus();
  syncTabDom({ animate: false });
  renderAuthPanel();

  const data = hub.state.data;
  if (!data) return;

  if (data.config) {
    applyConfigDefaultsToForms(data.config);
    if (!hub.state.settingsDirty) {
      applyThemePreference(data.config.theme);
    }
  }

  if (!hub.state.sessionNameTouched && data.suggestedSessionName && $("inp-session") && document.activeElement !== $("inp-session")) {
    $("inp-session").value = data.suggestedSessionName;
  }

  const refBtn = $("btn-refresh");
  if (refBtn) {
    const refBusy = hub.isPending("refresh");
    refBtn.disabled = refBusy;
    refBtn.textContent = refBusy ? "刷新中..." : "刷新实况";
  }

  const bal = data.usage?.balance;
  const rate = data.usage?.ratePerHr;
  const remH = data.usage?.remainingBalanceHours;
  $("kpi-balance").textContent = bal !== null && bal !== undefined ? `${Number(bal).toFixed(2)} CU` : "--";
  if (rate !== null && rate !== undefined) {
    const remTxt = remH ? ` · 约可续航 ${remH}h` : "";
    $("kpi-rate").textContent = `${Number(rate).toFixed(2)} CU/hr${remTxt} · ${fmtRelTime(data.usage?.updatedAt)}`;
  } else {
    $("kpi-rate").textContent = data.usage?.error ? `查询异常：${data.usage.error.slice(0, 48)}` : "费率待刷新";
  }

  const activeSessions = (data.sessions || []).filter((s) => s.active);
  const lockedSessions = activeSessions.filter((s) => s.locked);
  const runningTasks = (data.tasks || []).filter((t) => t.status === "running");

  $("kpi-sessions").textContent = `${activeSessions.length} 在线 · ${lockedSessions.length} 已锁`;
  $("kpi-sniper-mini").textContent = data.sniper?.running
    ? `抢卡中：第 ${data.sniper.round}/${data.sniper.maxRounds} 轮（${data.sniper.currentCardId || "准备中"}）`
    : activeSessions.length
      ? `查看保活状态 · 下次推荐 ${data.suggestedSessionName || "gpu-hub-1"}`
      : `抢卡队列空闲 · 点击配置并抢占显卡`;
  $("kpi-card-balance").dataset.jump = activeSessions.length ? "sessions" : "snipe";

  $("kpi-tasks").textContent = String(runningTasks.length);
  const aiSet = [...new Set(runningTasks.map((t) => t.sourceAi))];
  $("kpi-ai-sources").textContent = aiSet.length ? `活跃来源：${aiSet.join(" · ")}` : "支持 Antigravity · Codex · CLI";

  $("badge-sessions").textContent = String(activeSessions.length);
  $("badge-tasks").textContent = String(runningTasks.length);

  renderCatalog();
  renderQueueAndSniper();
  if (forceSessions || !isUserTypingInside($("sessions-list"))) {
    renderSessions();
  }
  if (forceTasks || !hasActiveSelectionInside($("tasks-list"))) {
    renderTasks();
  }
  if (!hasActiveSelectionInside($("panel-connect"))) {
    renderConnectSnippets();
  }
  renderSettings({ force: forceSettings });
}

function renderCatalog() {
  const grid = $("catalog-grid");
  const data = hub.state.data;
  if (!grid || !data) return;

  const filter = hub.state.catalogFilter;
  const items = (data.catalog || []).filter((c) => {
    if (filter === "all") return true;
    if (filter === "flagship") return c.tier === "旗舰";
    if (filter === "mainstream") return c.kind === "gpu" && c.tier !== "旗舰";
    if (filter === "tpu") return c.kind === "tpu";
    return true;
  });

  grid.innerHTML = items.map((c) => {
    const idx = hub.state.selectedQueue.indexOf(c.id);
    const sel = idx >= 0;
    return `
      <div class="gpu-card ${sel ? "selected" : ""}" data-card-id="${esc(c.id)}" role="button" tabindex="0" aria-pressed="${sel ? "true" : "false"}">
        <div class="gpu-card-top">
          <div class="gpu-title-wrap">
            ${sel ? `<span class="badge-prio">#${idx + 1}</span>` : ""}
            <div class="gpu-name" title="${esc(c.name)}">${esc(c.shortName)}</div>
          </div>
          <div class="tag-row">
            <span class="badge badge-tier">${esc(c.tier)}</span>
            ${c.verified ? `<span class="badge badge-verified">实测</span>` : `<span class="badge">参考</span>`}
          </div>
        </div>
        <div class="gpu-arch" title="${esc(c.arch)} · ${esc(c.computeNote || "")}">${esc(c.arch)} · ${esc(c.computeNote || "")}</div>
        <div class="spec-grid">
          <div class="spec-item"><span>显存 / HBM</span><strong>${esc(c.vram)}</strong></div>
          <div class="spec-item"><span>算力单价</span><strong>${esc(c.cuRate)}</strong></div>
          <div class="spec-item"><span>CPU 核数</span><strong>${esc(c.cpu)}</strong></div>
          <div class="spec-item"><span>系统内存</span><strong>${esc(c.ram)}</strong></div>
        </div>
        <div class="gpu-desc">${esc(c.bestFor)}</div>
      </div>
    `;
  }).join("");

  const onToggleCard = (card) => {
    hub.toggleCardInQueue(card.dataset.cardId);
    renderCatalog();
    renderQueueAndSniper({ flip: true });
  };

  grid.querySelectorAll(".gpu-card").forEach((card) => {
    card.addEventListener("click", () => onToggleCard(card));
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onToggleCard(card);
      }
    });
  });
}

function renderQueueAndSniper({ flip = false } = {}) {
  const sn = hub.state.data?.sniper || {};
  const qEl = $("queue-chips");
  const queue = hub.state.selectedQueue;
  const prevRects = flip ? captureChipRects(qEl) : null;

  if (!queue.length) {
    qEl.innerHTML = `<span class="muted">请点击上方显卡卡片加入抢占队列（按点击顺序排列优先级）</span>`;
  } else {
    qEl.innerHTML = queue.map((id, i) => `
      <span class="q-chip" data-qcard="${esc(id)}">
        <span class="q-chip-label">#${i + 1} ${esc(id)}</span>
        <button type="button" data-qact="left" data-qidx="${i}" ${i === 0 ? "disabled" : ""} aria-label="提高 ${esc(id)} 优先级" title="提高优先级">${ICONS.chevronLeft}</button>
        <button type="button" data-qact="right" data-qidx="${i}" ${i === queue.length - 1 ? "disabled" : ""} aria-label="降低 ${esc(id)} 优先级" title="降低优先级">${ICONS.chevronRight}</button>
        <button type="button" data-qact="del" data-qidx="${i}" aria-label="移出 ${esc(id)}" title="移出队列">${ICONS.close}</button>
      </span>
    `).join("");
    if (flip) playFlipChips(qEl, prevRects);
    qEl.querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        hub.moveQueueItem(Number(btn.dataset.qidx), btn.dataset.qact);
        renderCatalog();
        renderQueueAndSniper({ flip: true });
      });
    });
  }

  const pill = $("sniper-status-pill");
  if (sn.running) {
    pill.textContent = `抢卡中 · 第 ${sn.round}/${sn.maxRounds} 轮（${sn.currentCardId || "准备中"}）`;
    pill.className = "status-badge running";
    $("btn-start-snipe").classList.add("hidden");
    $("btn-stop-snipe").classList.remove("hidden");
  } else {
    pill.textContent = sn.result ? "已结束" : "空闲";
    pill.className = "status-badge idle";
    $("btn-start-snipe").classList.remove("hidden");
    $("btn-stop-snipe").classList.add("hidden");
  }
  $("sniper-result-text").textContent = sn.result || "";

  const logEl = $("sniper-logs");
  if (sn.logs && sn.logs.length && !hasActiveSelectionInside(logEl)) {
    const nearBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 48;
    const prevScrollTop = logEl.scrollTop;
    logEl.textContent = sn.logs.map((l) => {
      const t = (l.ts || "").slice(11, 19);
      return `[${t}] ${l.msg}`;
    }).join("\n");
    if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
    else logEl.scrollTop = prevScrollTop;
  }

  updateSnipeFormSummary();
}

function getDraft(sessionName, defaults) {
  return hub.state.sessionDrafts.get(sessionName) || defaults;
}

function renderSessionCardHtml(s) {
  const data = hub.state.data;
  const p = s.hardwareProbe || {};
  const gpuUtil = p.gpuUtilPct !== undefined ? p.gpuUtilPct : null;
  const vramUsedGb = p.vramUsedMb !== undefined ? (p.vramUsedMb / 1024).toFixed(1) : null;
  const vramTotGb = p.vramTotalGb || (p.vramTotalMb ? (p.vramTotalMb / 1024).toFixed(1) : null);
  const vramPct = p.vramUsedMb && p.vramTotalMb ? Math.min(100, Math.round((p.vramUsedMb / p.vramTotalMb) * 100)) : 0;
  const ramPct = p.ramUsedGb && p.ramTotalGb ? Math.min(100, Math.round((p.ramUsedGb / p.ramTotalGb) * 100)) : 0;
  const boundTasks = (data.tasks || []).filter((t) => t.sessionName === s.name && t.status === "running");

  const li = s.lockInfo || {};
  const cardCuSpent = Number(li.estimatedCuSpent ?? s.estimatedCuSpent ?? 0);
  const cardMaxCu = Number(li.maxCu || 0);
  const cuPct = cardMaxCu > 0 ? Math.min(100, Math.round((cardCuSpent / cardMaxCu) * 100)) : 0;
  const editorOpen = hub.state.openLockEditors.has(s.name);
  const confirmingForceStop = hub.state.confirmations.has(`force_stop:${s.name}`);
  const confirmingStop = hub.state.confirmations.has(`stop:${s.name}`);

  const pKey = (act) => `sess:${act}:${s.name}`;
  const btnBusy = (act, idleHtml, busyText) => {
    const busy = hub.isPending(pKey(act));
    return { disabled: busy ? "disabled" : "", html: busy ? esc(busyText) : idleHtml };
  };

  const draft = getDraft(s.name, {
    hb: li.heartbeatIntervalSec || 120,
    hr: li.maxHours ?? (s.locked ? 0 : 8),
    cu: li.maxCu ?? (s.locked ? 0 : 120),
    rsn: li.reason || "手动锁卡保活",
    regrab: Boolean(li.autoRegrab),
    relay: Boolean(li.autoRelay),
    relayLead: li.relayLeadHours ?? 1.5,
  });

  const vm = s.vmLifecycle || null;
  const vmRemTxt = vm ? `${vm.remainingHours.toFixed(1)}h` : "";
  const vmLimitClock = vm?.hardLimitAt ? fmtClockTime(vm.hardLimitAt) : "";
  const vmBadgeHtml = vm
    ? (vm.alertLevel === "danger"
        ? `<span class="status-badge danger" title="Google Colab 单机满 24h 将强制回收，请立即拉回产物并切到新卡">24h 强回收 · 剩 ${vmRemTxt}${vmLimitClock ? ` (${vmLimitClock})` : ""}</span>`
        : vm.alertLevel === "warn"
          ? `<span class="status-badge warn" title="距 Google Colab 24h 硬回收不足 2.5 小时，建议提前抢新卡接力">距 24h 回收剩 ${vmRemTxt}${vmLimitClock ? ` (${vmLimitClock})` : ""}</span>`
          : `<span class="badge" title="Google Colab 单实例最长运行 24h，预计 ${vmLimitClock} 到期">距 24h 回收剩 ${vmRemTxt}</span>`)
    : "";

  const relayTarget = li.relayTargetSession || null;
  const relayTargetSess = relayTarget ? (data.sessions || []).find((x) => x.name === relayTarget && x.active) : null;
  const relayStatusNote = relayTargetSess
    ? `<div class="hb-notice hb-warn">接力新卡 <strong>${esc(relayTarget)}</strong> 已在线${relayTargetSess.locked ? "并锁卡" : ""}，可随时把任务切换过去无缝续训。</div>`
    : (relayTarget && data.sniper?.running && data.sniper?.sessionName === relayTarget)
      ? `<div class="hb-notice hb-warn">正在后台抢占 24h 接力新卡 → <strong>${esc(relayTarget)}</strong>（当前旧卡保持运行不中断）。</div>`
      : "";

  let lockBandHtml;
  if (!s.active) {
    lockBandHtml = `<div class="session-band lock-band"><span class="muted">该历史实例已下线（${esc(s.status || "已停止")}）</span></div>`;
  } else if (s.locked) {
    const ext4 = btnBusy("extend_4h", `${ICONS.clock}<span>续期 +4h</span>`, "续期中...");
    const ext8 = btnBusy("extend_8h", `${ICONS.clock}<span>续期 +8h</span>`, "续期中...");
    const relayB = btnBusy("relay", `${ICONS.relay}<span>提前抢新卡接力</span>`, "启动接力中...");
    const probe = btnBusy("probe", `${ICONS.search}<span>实机探测</span>`, "探测中...");
    const unlock = btnBusy("unlock", `${ICONS.unlock}<span>解锁此卡</span>`, "解锁中...");
    const save = btnBusy("save_lock", "保存安全阀", "保存中...");
    const fstop = btnBusy("confirm_force_stop", "确认强制停机", "停机中...");
    const triggerHrs = Math.round((24 - (li.relayLeadHours ?? 1.5)) * 10) / 10;
    const relayClock = vm?.relayTriggerAt ? fmtClockTime(vm.relayTriggerAt) : "";

    lockBandHtml = `
      <div class="session-band lock-band is-locked">
        <div class="card-title-row card-title-row-tight">
          <span class="lock-title">${ICONS.lock}<span>保活锁卡保护中（由 ${esc(li.lockedBy || "用户")} 锁定）</span></span>
          <span class="badge hb-pill">保活心跳 #${li.heartbeatCount || 0}</span>
        </div>
        <div class="muted num">
          用途：${esc(li.reason || "锁卡保活")} · 已锁 ${fmtDuration(li.lockedAt)}
          · 每 ${li.heartbeatIntervalSec || 120} 秒保活（上次：${fmtRelTime(li.lastHeartbeatAt)}）
          · 时长上限 ${li.maxHours > 0 ? `${li.maxHours}h` : "不限"}
          · 单卡已耗约 ${cardCuSpent.toFixed(1)}${cardMaxCu > 0 ? ` / ${cardMaxCu}` : ""} CU
          ${li.autoRegrab ? ` · 断线重抢：开` : ""}
          ${li.autoRelay ? ` · 自动接力：开（满 ${triggerHrs}h${relayClock ? ` / ${relayClock}` : ""} 自动抢新卡）` : ""}
        </div>
        ${cardMaxCu > 0 ? `
          <div class="cu-bar-wrap">
            <div class="meter-bar"><div class="meter-fill ${cuPct >= 85 ? "meter-warn" : ""}" style="--ratio:${(cuPct / 100).toFixed(3)}"></div></div>
            <span class="muted cu-pct-label">${cuPct}% 单卡预算</span>
          </div>` : ""}
        ${relayStatusNote}
        ${li.lastHeartbeatWarning ? `<div class="hb-notice hb-warn">${esc(li.lastHeartbeatWarning)}</div>` : ""}
        ${li.lastHeartbeatError ? `<div class="hb-notice hb-err">保活异常：${esc(li.lastHeartbeatError)}</div>` : ""}

        ${editorOpen ? `
          <div class="valve-editor">
            <div class="form-grid form-grid-mb">
              <label class="field"><span>保活周期（秒）</span><input class="lk-hb" type="number" min="30" value="${esc(draft.hb)}" /></label>
              <label class="field"><span>最长锁定（小时，单机硬限 24h）</span><input class="lk-hr" type="number" min="0" step="0.5" value="${esc(draft.hr)}" /></label>
              <label class="field"><span>单卡预算（CU，0=不限）</span><input class="lk-cu" type="number" min="0" step="5" value="${esc(draft.cu)}" /></label>
              <label class="field"><span>提前接力缓冲（小时，默认 1.5h）</span><input class="lk-relay-lead" type="number" min="0.5" max="6" step="0.5" value="${esc(draft.relayLead)}" /></label>
              <label class="field field-span2"><span>用途备注</span><input class="lk-rsn" type="text" value="${esc(draft.rsn)}" /></label>
            </div>
            <div class="control-footer control-footer-tight">
              <div class="btn-row">
                <label class="checkbox-inline"><input class="lk-autorelay" type="checkbox" ${draft.relay ? "checked" : ""} /> <span>24h 到期前自动提前抢接力卡</span></label>
                <label class="checkbox-inline"><input class="lk-regrab" type="checkbox" ${draft.regrab ? "checked" : ""} /> <span>断线自动重抢</span></label>
              </div>
              <div class="btn-row">
                <button type="button" class="btn btn-primary btn-sm sess-act" data-act="save_lock" data-sess="${esc(s.name)}" ${save.disabled}>${save.html}</button>
                <button type="button" class="btn btn-ghost btn-sm sess-act" data-act="toggle_editor" data-sess="${esc(s.name)}">取消</button>
              </div>
            </div>
          </div>` : ""}

        ${confirmingForceStop ? `
          <div class="inline-confirm" role="alert">
            <span>确定强制解锁并停机 <strong>${esc(s.name)}</strong>？该卡上正在运行的 ${boundTasks.length > 0 ? `${boundTasks.length} 个任务` : "所有进程"}将被立刻中断（按 Esc 取消）。</span>
            <div class="btn-row">
              <button type="button" class="btn btn-danger-solid btn-sm sess-act" data-act="confirm_force_stop" data-sess="${esc(s.name)}" ${fstop.disabled}>${fstop.html}</button>
              <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="cancel_confirm" data-sess="${esc(s.name)}">保留锁卡</button>
            </div>
          </div>` : ""}

        <div class="action-bar-split">
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="relay" data-sess="${esc(s.name)}" ${relayB.disabled} title="不中断当前旧卡，立刻按同规格抢一张新卡锁卡备用">${relayB.html}</button>
            <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="extend_4h" data-sess="${esc(s.name)}" ${ext4.disabled}>${ext4.html}</button>
            <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="extend_8h" data-sess="${esc(s.name)}" ${ext8.disabled}>${ext8.html}</button>
            <button type="button" class="btn btn-ghost btn-sm sess-act" data-act="toggle_editor" data-sess="${esc(s.name)}">${ICONS.sliders}<span>${editorOpen ? "收起安全阀" : "调整安全阀"}</span></button>
            <button type="button" class="btn btn-ghost btn-sm sess-act" data-act="probe" data-sess="${esc(s.name)}" ${probe.disabled}>${probe.html}</button>
          </div>
          <div class="btn-row danger-zone">
            <button type="button" class="btn btn-ghost btn-sm sess-act" data-act="unlock" data-sess="${esc(s.name)}" ${unlock.disabled}>${unlock.html}</button>
            <button type="button" class="btn btn-danger btn-sm sess-act" data-act="ask_force_stop" data-sess="${esc(s.name)}">强制停机</button>
          </div>
        </div>
      </div>`;
  } else {
    const lockB = btnBusy("lock", `${ICONS.lock}<span>锁住此卡</span>`, "锁定中...");
    const relayB = btnBusy("relay", `${ICONS.relay}<span>提前抢新卡接力</span>`, "启动接力中...");
    const probeB = btnBusy("probe", `${ICONS.search}<span>实机探测</span>`, "探测中...");
    const stopB = btnBusy("stop", "确认停机释放", "停机中...");

    lockBandHtml = `
      <div class="session-band lock-band">
        <div class="card-title-row card-title-row-tight">
          <span class="lock-title">${ICONS.unlock}<span>未锁定（空闲过久可能被自动回收，且允许停机）</span></span>
        </div>
        <div class="form-grid form-grid-mb">
          <label class="field"><span>保活周期（秒）</span><input class="lk-hb" type="number" min="30" value="${esc(draft.hb)}" /></label>
          <label class="field"><span>最长锁定（小时，单机硬限 24h）</span><input class="lk-hr" type="number" min="0" step="0.5" value="${esc(draft.hr)}" /></label>
          <label class="field"><span>单卡预算（CU，0=不限）</span><input class="lk-cu" type="number" min="0" step="5" value="${esc(draft.cu)}" /></label>
          <label class="field"><span>提前接力缓冲（小时，默认 1.5h）</span><input class="lk-relay-lead" type="number" min="0.5" max="6" step="0.5" value="${esc(draft.relayLead)}" /></label>
          <label class="field field-span2"><span>用途备注</span><input class="lk-rsn" type="text" placeholder="保活原因" value="${esc(draft.rsn)}" /></label>
        </div>

        ${confirmingStop ? `
          <div class="inline-confirm" role="alert">
            <span>确定停机并释放 <strong>${esc(s.name)}</strong>？实例中未保存的文件与运行中任务将立即终止（按 Esc 取消）。</span>
            <div class="btn-row">
              <button type="button" class="btn btn-danger-solid btn-sm sess-act" data-act="stop" data-sess="${esc(s.name)}" ${stopB.disabled}>${stopB.html}</button>
              <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="cancel_confirm" data-sess="${esc(s.name)}">保留实例</button>
            </div>
          </div>` : ""}

        <div class="action-bar-split">
          <div class="btn-row">
            <label class="checkbox-inline"><input class="lk-autorelay" type="checkbox" ${draft.relay ? "checked" : ""} /> <span>24h 到期前自动接力</span></label>
            <label class="checkbox-inline"><input class="lk-regrab" type="checkbox" ${draft.regrab ? "checked" : ""} /> <span>断线自动重抢</span></label>
            <button type="button" class="btn btn-success btn-sm sess-act" data-act="lock" data-sess="${esc(s.name)}" ${lockB.disabled}>${lockB.html}</button>
            <button type="button" class="btn btn-secondary btn-sm sess-act" data-act="relay" data-sess="${esc(s.name)}" ${relayB.disabled}>${relayB.html}</button>
            <button type="button" class="btn btn-ghost btn-sm sess-act" data-act="probe" data-sess="${esc(s.name)}" ${probeB.disabled}>${probeB.html}</button>
          </div>
          <div class="btn-row danger-zone">
            <button type="button" class="btn btn-danger btn-sm sess-act" data-act="ask_stop" data-sess="${esc(s.name)}">停机释放</button>
          </div>
        </div>
      </div>`;
  }

  return `
    <article class="session-panel" data-sess-card="${esc(s.name)}">
      <div class="session-band">
        <div class="card-title-row card-title-row-tight">
          <div class="session-head-title">
            <span class="session-name">${esc(s.name)}</span>
            <span class="badge badge-tier">${esc(s.hardware)} · ${esc(s.shape || "Standard")}</span>
            ${p.gpuName ? `<span class="muted">${esc(p.gpuName)}</span>` : ""}
          </div>
          <div class="tag-row tag-row-wrap">
            ${vmBadgeHtml}
            <span class="status-badge ${!s.active ? "idle" : s.locked ? "locked" : "running"}">
              ${!s.active ? "已下线" : s.locked ? `${ICONS.lock}<span>在线 · 已锁卡</span>` : "在线 · 未锁"}
            </span>
          </div>
        </div>

        <div class="session-meta num">
          节点 <code>${esc(s.endpoint || "--")}</code>
          ${p.cpuCount ? ` · ${p.cpuCount} 核 CPU（${esc(p.cpuModel || "")}）` : ""}
          ${p.torchVersion ? ` · PyTorch ${esc(p.torchVersion)}` : ""}
          ${s.active && s.estimatedRatePerHr ? ` · 本卡约 ${s.estimatedRatePerHr} CU/hr` : ""}
        </div>

        ${s.active ? `
          <div class="meter-grid">
            <div class="meter">
              <div class="meter-top"><span>GPU 利用率</span><strong>${gpuUtil !== null ? gpuUtil + "%" : "--"}</strong></div>
              <div class="meter-bar"><div class="meter-fill" style="--ratio:${((gpuUtil || 0) / 100).toFixed(3)}"></div></div>
            </div>
            <div class="meter">
              <div class="meter-top"><span>显存占用</span><strong>${vramUsedGb !== null ? `${vramUsedGb} / ${vramTotGb} GB` : "--"}</strong></div>
              <div class="meter-bar"><div class="meter-fill" style="--ratio:${(vramPct / 100).toFixed(3)}"></div></div>
            </div>
            <div class="meter">
              <div class="meter-top"><span>系统内存</span><strong>${p.ramUsedGb !== undefined ? `${p.ramUsedGb} / ${p.ramTotalGb} GiB` : "--"}</strong></div>
              <div class="meter-bar"><div class="meter-fill" style="--ratio:${(ramPct / 100).toFixed(3)}"></div></div>
            </div>
          </div>
        ` : ""}
      </div>

      ${lockBandHtml}

      ${s.active ? `
        <div class="session-band">
          <div class="bound-tasks-head">
            此卡运行中的 AI 任务（${boundTasks.length}）${boundTasks.length ? " · 点击直达实时日志" : ""}
          </div>
          ${boundTasks.length ? `
            <div class="bound-tasks-list">
              ${boundTasks.map((t) => `
                <button type="button" class="mini-task-btn" data-jump-task="${esc(t.id)}" title="点击跳转到 AI 任务看板并展开实时日志">
                  <div class="mini-task-main">
                    <span class="ai-badge ${aiClass(t.sourceAi)}">${esc(t.sourceAi)}</span>
                    <strong>${esc(t.title)}</strong>
                    <span class="muted mini-task-progress">${esc(t.progressText || "运行中")}</span>
                  </div>
                  <span class="mini-task-right num">${fmtDuration(t.startedAt)} ${ICONS.arrowRight}</span>
                </button>
              `).join("")}
            </div>
          ` : `<div class="muted">当前无运行中任务</div>`}
        </div>
      ` : ""}
    </article>`;
}

function renderRelayHandoffs() {
  const slot = $("relay-handoffs-slot");
  const data = hub.state.data;
  if (!slot || !data) return;

  const ready = (data.pendingRelayHandoffs || (data.relayHandoffs || []).filter((h) => h.status === "ready_for_handoff"));
  if (!ready.length) {
    slot.innerHTML = "";
    return;
  }

  slot.innerHTML = ready.map((h) => {
    const confirming = hub.state.confirmations.has(`complete_relay:${h.id}`);
    const compBusy = hub.isPending(`relay:complete:${h.id}`);
    const dismBusy = hub.isPending(`relay:dismiss:${h.id}`);
    const taskCount = (h.sourceTasks || []).length;
    const taskSummary = taskCount
      ? `原卡运行任务：${h.sourceTasks.map((t) => `${t.title} (${t.sourceAi})`).join("、")}`
      : "请核对旧卡是否有未拉回文件后再停旧卡";

    return `
      <section class="relay-handoff-card" data-handoff-id="${esc(h.id)}" aria-label="24h 接力交接就绪">
        <div class="card-title-row card-title-row-tight">
          <span class="lock-title">${ICONS.relay}<span>接力新卡 ${esc(h.targetSession)} 已就绪 · 请通知原会话交接并停掉旧卡 ${esc(h.sourceSession)}</span></span>
          <span class="status-badge warn">待交接停旧卡</span>
        </div>
        <div class="relay-handoff-meta num">
          工单 <code>${esc(h.id)}</code> · ${esc(taskSummary)}
          ${h.handoffFilePath ? ` · 交接单已落盘` : ""}
        </div>

        ${confirming ? `
          <div class="inline-confirm" role="alert">
            <span>确认已完成交接并立刻解锁停掉旧卡 <strong>${esc(h.sourceSession)}</strong>？新卡 <strong>${esc(h.targetSession)}</strong> 将继续锁卡保活不受影响（按 Esc 取消）。</span>
            <div class="btn-row">
              <button type="button" class="btn btn-danger-solid btn-sm relay-act" data-act="confirm_complete" data-hid="${esc(h.id)}" ${compBusy ? "disabled" : ""}>${compBusy ? "停旧卡中..." : "确认停掉旧卡"}</button>
              <button type="button" class="btn btn-secondary btn-sm relay-act" data-act="cancel_complete" data-hid="${esc(h.id)}">先保留旧卡</button>
            </div>
          </div>` : ""}

        <div class="action-bar-split">
          <div class="btn-row">
            <button type="button" class="btn btn-primary btn-sm relay-act" data-act="copy_handoff" data-hid="${esc(h.id)}">${ICONS.copy}<span>复制交接指令发给原会话</span></button>
            <button type="button" class="btn btn-ghost btn-sm relay-act" data-act="dismiss" data-hid="${esc(h.id)}" ${dismBusy ? "disabled" : ""}>暂不处理</button>
          </div>
          <div class="btn-row danger-zone">
            <button type="button" class="btn btn-danger btn-sm relay-act" data-act="ask_complete" data-hid="${esc(h.id)}">已交接完毕，停掉旧卡</button>
          </div>
        </div>
      </section>
    `;
  }).join("");

  slot.querySelectorAll(".relay-act").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const hid = btn.dataset.hid;
      const act = btn.dataset.act;
      const handoff = ready.find((x) => x.id === hid);

      if (act === "copy_handoff") {
        const txt = handoff?.handoffPrompt || "";
        const ok = await copyTextWithFallback(txt);
        if (ok) {
          flashCopiedButton(btn, "已复制交接指令");
          showToast(`已复制交接指令，直接粘贴进原会话即可迁往 ${handoff?.targetSession} 并在迁完后停旧卡`, "ok");
        } else {
          showToast("自动复制受限，请查看本机交接单文件或手动复制", "warn");
        }
        return;
      }
      if (act === "ask_complete") {
        hub.requestConfirm(`complete_relay:${hid}`, { kind: "complete_relay", targetId: hid });
        renderRelayHandoffs();
        return;
      }
      if (act === "cancel_complete") {
        hub.clearConfirm(`complete_relay:${hid}`);
        renderRelayHandoffs();
        return;
      }
      if (act === "dismiss") {
        const key = `relay:dismiss:${hid}`;
        if (!hub.beginPending(key)) return;
        renderRelayHandoffs();
        try {
          const res = await api.callAction("dismiss_relay", { handoffId: hid });
          if (res?.ok) showToast("已收起该接力提醒（旧卡保持原状）", "ok");
          else showToast(res?.error || "操作失败", "err");
          await pullState(false, true);
        } finally {
          hub.endPending(key);
          renderRelayHandoffs();
        }
        return;
      }
      if (act === "confirm_complete") {
        const key = `relay:complete:${hid}`;
        if (!hub.beginPending(key)) return;
        hub.clearConfirm(`complete_relay:${hid}`);
        renderRelayHandoffs();
        try {
          const res = await api.callAction("complete_relay", { handoffId: hid, stopOldSession: true });
          if (res?.ok) {
            showToast(`交接已闭环：旧卡 ${handoff?.sourceSession || ""} 已安全停机止损`, "ok");
          } else {
            showToast(res?.error || "停掉旧卡失败，请稍后重试", "err");
          }
          await pullState(false, true, true);
        } finally {
          hub.endPending(key);
          renderRelayHandoffs();
        }
      }
    });
  });
}

function renderSessions() {
  renderRelayHandoffs();
  const container = $("sessions-list");
  const data = hub.state.data;
  if (!container || !data) return;

  const sessions = data.sessions || [];
  const activeSessions = sessions.filter((s) => s.active);
  const offlineSessions = sessions.filter((s) => !s.active);

  const sel = $("disp-session");
  const noSessNotice = $("disp-no-session");
  const dispBody = $("disp-form-body");
  if (sel) {
    const prevVal = sel.value;
    sel.innerHTML = activeSessions.length
      ? activeSessions.map((s) => `<option value="${esc(s.name)}">${esc(s.name)}（${esc(s.hardware)}）</option>`).join("")
      : `<option value="">暂无在线显卡</option>`;
    if (prevVal && activeSessions.some((s) => s.name === prevVal)) sel.value = prevVal;
    if (noSessNotice && dispBody) {
      const hasLive = activeSessions.length > 0;
      noSessNotice.classList.toggle("hidden", hasLive);
      dispBody.classList.toggle("hidden", !hasLive);
    }
  }

  let html = "";
  if (!activeSessions.length) {
    html += `
      <div class="empty-state">
        <p>当前没有在线的 Colab 显卡实例。</p>
        <button type="button" class="btn btn-primary btn-sm" id="btn-empty-goto-snipe">前往多卡抢占</button>
      </div>`;
  } else {
    html += activeSessions.map(renderSessionCardHtml).join("");
  }

  if (offlineSessions.length) {
    html += `
      <details class="card offline-drawer" id="offline-sessions-drawer" ${hub.state.showOfflineSessions ? "open" : ""}>
        <summary>查看历史离线实例（${offlineSessions.length}）</summary>
        <div class="stack-list stack-list-spaced">
          ${offlineSessions.map(renderSessionCardHtml).join("")}
        </div>
      </details>`;
  }

  container.innerHTML = html;

  $("btn-empty-goto-snipe")?.addEventListener("click", () => setTab("snipe"));
  $("offline-sessions-drawer")?.addEventListener("toggle", (e) => {
    hub.state.showOfflineSessions = Boolean(e.currentTarget.open);
  });

  container.querySelectorAll("[data-jump-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.dataset.jumpTask;
      hub.focusTask(tid);
      setTab("tasks", { manual: true });
      renderTasks();
      const target = document.querySelector(`[data-task-card="${CSS.escape(tid)}"]`);
      smoothScrollIntoView(target);
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        hub.state.highlightedTaskId = null;
        document.querySelectorAll(".card-highlight").forEach((el) => el.classList.remove("card-highlight"));
      }, 2800);
    });
  });

  container.querySelectorAll("[data-sess-card]").forEach((card) => {
    const sess = card.dataset.sessCard;
    const captureDraft = () => {
      const hb = card.querySelector(".lk-hb");
      if (!hb) return;
      hub.state.sessionDrafts.set(sess, {
        hb: hb.value,
        hr: card.querySelector(".lk-hr")?.value ?? "0",
        cu: card.querySelector(".lk-cu")?.value ?? "0",
        rsn: card.querySelector(".lk-rsn")?.value ?? "",
        regrab: Boolean(card.querySelector(".lk-regrab")?.checked),
        relay: Boolean(card.querySelector(".lk-autorelay")?.checked),
        relayLead: card.querySelector(".lk-relay-lead")?.value ?? "1.5",
      });
    };
    card.querySelectorAll("input").forEach((inp) => {
      inp.addEventListener("input", captureDraft);
      inp.addEventListener("change", captureDraft);
    });
  });

  container.querySelectorAll(".sess-act").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sess = btn.dataset.sess;
      const act = btn.dataset.act;
      const card = btn.closest("[data-sess-card]");

      if (act === "toggle_editor") {
        if (hub.state.openLockEditors.has(sess)) hub.state.openLockEditors.delete(sess);
        else {
          hub.state.sessionDrafts.delete(sess);
          hub.state.openLockEditors.add(sess);
        }
        renderSessions();
        return;
      }
      if (act === "ask_force_stop") {
        hub.requestConfirm(`force_stop:${sess}`, { kind: "force_stop", targetId: sess });
        renderSessions();
        return;
      }
      if (act === "ask_stop") {
        hub.requestConfirm(`stop:${sess}`, { kind: "stop", targetId: sess });
        renderSessions();
        return;
      }
      if (act === "cancel_confirm") {
        hub.clearConfirm(`force_stop:${sess}`);
        hub.clearConfirm(`stop:${sess}`);
        renderSessions();
        return;
      }

      const key = `sess:${act}:${sess}`;
      if (!hub.beginPending(key)) return;
      renderSessions();

      try {
        let res;
        let undoSnapshot = null;

        if (act === "lock" || act === "save_lock") {
          const payload = {
            sessionName: sess,
            heartbeatIntervalSec: Number(card.querySelector(".lk-hb")?.value || 120),
            maxHours: Number(card.querySelector(".lk-hr")?.value || 0),
            maxCu: Number(card.querySelector(".lk-cu")?.value || 0),
            reason: card.querySelector(".lk-rsn")?.value || "手动锁卡保活",
            autoRegrab: Boolean(card.querySelector(".lk-regrab")?.checked),
            autoRelay: Boolean(card.querySelector(".lk-autorelay")?.checked),
            relayLeadHours: Number(card.querySelector(".lk-relay-lead")?.value || 1.5),
          };
          res = await api.callAction(act === "save_lock" ? "update_lock" : "lock_session", payload);
          if (res?.ok) {
            hub.state.openLockEditors.delete(sess);
            hub.state.sessionDrafts.delete(sess);
          }
        } else if (act === "relay") {
          res = await api.callAction("relay_session", { sessionName: sess });
        } else if (act === "extend_4h" || act === "extend_8h") {
          res = await api.callAction("update_lock", { sessionName: sess, extendHours: act === "extend_4h" ? 4 : 8 });
        } else if (act === "unlock") {
          undoSnapshot = hub.captureUnlockUndoSnapshot(sess);
          res = await api.callAction("unlock_session", { sessionName: sess });
          if (res?.ok) {
            hub.state.openLockEditors.delete(sess);
            hub.clearConfirm(`force_stop:${sess}`);
          }
        } else if (act === "probe") {
          res = await api.callAction("probe_session", { sessionName: sess });
        } else if (act === "stop") {
          hub.clearConfirm(`stop:${sess}`);
          res = await api.callAction("stop_session", { sessionName: sess, force: false });
        } else if (act === "confirm_force_stop") {
          hub.clearConfirm(`force_stop:${sess}`);
          res = await api.callAction("stop_session", { sessionName: sess, force: true });
        }

        if (res?.ok) {
          if (act === "relay") {
            showToast(`已为 ${sess} 启动 24h 接力抢卡 → ${res.targetSession || "新卡"}（旧卡保持运行）`, "ok", {
              actionLabel: "查看抢卡进度",
              onAction: () => setTab("snipe", { manual: true }),
            });
          } else if (act === "unlock" && undoSnapshot) {
            showToast(actionSuccessMessage(act, sess), "ok", {
              actionLabel: "撤销解锁",
              durationMs: 6500,
              onAction: async () => {
                const relock = await api.callAction("lock_session", undoSnapshot);
                if (relock?.ok) {
                  showToast(`已撤销解锁，重新锁住 ${sess}`, "ok");
                  await pullState(false, true);
                } else {
                  showToast(relock?.error || "重新锁卡失败", "err");
                }
              },
            });
          } else {
            showToast(actionSuccessMessage(act, sess), "ok");
          }
        } else {
          showToast(res?.error || "操作未能完成，请稍后重试", "err");
        }
        await pullState(false, true);
      } finally {
        hub.endPending(key);
        renderSessions();
      }
    });
  });
}

function renderTaskFilters(allTasks) {
  const filtersEl = $("task-filters");
  const clearBtn = $("btn-clear-finished");
  const clearConfirm = $("clear-finished-confirm");
  const clearConfirmTxt = $("clear-finished-confirm-text");
  if (!filtersEl) return;

  const meta = getTaskSourceFilters(allTasks);
  const validValues = new Set(["all", "running", ...meta.sources.map((s) => s.value)]);
  if (!validValues.has(hub.state.taskFilter)) {
    hub.state.taskFilter = "all";
  }

  const chips = [
    { value: "all", label: `全部 (${meta.totalCount})` },
    { value: "running", label: `仅运行中 (${meta.runningCount})` },
    ...meta.sources.map((src) => ({ value: src.value, label: `${src.label} (${src.count})` })),
  ];

  filtersEl.innerHTML = chips.map((c) => `
    <button type="button" class="chip num ${hub.state.taskFilter === c.value ? "active" : ""}" data-tfilter="${esc(c.value)}">${esc(c.label)}</button>
  `).join("");

  filtersEl.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      hub.state.taskFilter = chip.dataset.tfilter;
      renderTasks();
    });
  });

  if (clearBtn) {
    const busy = hub.isPending("tasks:clear");
    clearBtn.disabled = busy || meta.finishedCount === 0;
    clearBtn.textContent = busy ? "清理中..." : `清理已结束 (${meta.finishedCount})`;
  }

  if (clearConfirm) {
    const showConfirm = hub.state.confirmations.has("clear_finished") && meta.finishedCount > 0;
    clearConfirm.classList.toggle("hidden", !showConfirm);
    if (showConfirm && clearConfirmTxt) {
      clearConfirmTxt.textContent = `确定清理全部 ${meta.finishedCount} 条已结束的历史任务记录？清理后无法恢复（按 Esc 取消）。`;
    }
  }
}

function renderTasks() {
  const container = $("tasks-list");
  const data = hub.state.data;
  if (!container || !data) return;

  const allTasks = data.tasks || [];
  renderTaskFilters(allTasks);

  const savedLogScrolls = new Map();
  container.querySelectorAll(".task-log-details[open]").forEach((det) => {
    const pre = det.querySelector("pre.log-box");
    if (pre) savedLogScrolls.set(det.dataset.tid, pre.scrollTop);
  });

  const filter = hub.state.taskFilter;
  const tasks = allTasks.filter((t) => {
    if (filter === "all") return true;
    if (filter === "running") return t.status === "running";
    return String(t.sourceAi || "外部工具").trim() === filter;
  });

  if (!tasks.length) {
    const hasAny = allTasks.length > 0;
    container.innerHTML = `
      <div class="empty-state">
        ${hasAny
          ? `<p>当前筛选条件下没有任务。</p><button type="button" class="btn btn-secondary btn-sm" id="btn-reset-task-filter">显示全部任务</button>`
          : `<p>暂无云端任务记录。由本机 Antigravity、Codex、Claude Code 或手动派发到云端显卡的任务，都会实时汇聚在这里。</p>`}
      </div>`;
    $("btn-reset-task-filter")?.addEventListener("click", () => {
      hub.state.taskFilter = "all";
      renderTasks();
    });
    return;
  }

  const nowMs = Date.now();
  const rowsHtml = tasks.map((t) => {
    const sm = statusMeta(t.status);
    const ageMin = t.updatedAt ? Math.floor((nowMs - Date.parse(t.updatedAt)) / 60000) : 0;
    const isSilent = t.status === "running" && ageMin >= 10;
    const isLogOpen = hub.state.openTaskLogs.has(t.id);
    const finished = ["succeeded", "failed", "cancelled"].includes(t.status);
    const confirmingCancel = hub.state.confirmations.has(`cancel_task:${t.id}`);
    const isHighlighted = hub.state.highlightedTaskId === t.id;
    const exitLabel = formatExitCode(t.exitCode);

    const pollBusy = hub.isPending(`task:poll:${t.id}`);
    const cancelBusy = hub.isPending(`task:cancel:${t.id}`);
    const delBusy = hub.isPending(`task:delete:${t.id}`);

    return `
      <article class="task-row ${isHighlighted ? "card-highlight" : ""}" data-task-card="${esc(t.id)}">
        <div class="card-title-row card-title-row-tight">
          <div class="tag-row tag-row-wrap">
            <span class="ai-badge ${aiClass(t.sourceAi)}">${esc(t.sourceAi)}</span>
            <span class="task-title">${esc(t.title)}</span>
            <span class="badge">${esc(t.sessionName || "未绑定")} · ${esc(t.gpuLabel || "")}</span>
            <span class="badge">${esc(pollModeLabel(t.pollMode))}</span>
            ${isSilent ? `<span class="status-badge warn" title="超过 10 分钟未收到进度更新，建议拉取日志核实">${ICONS.alert}<span>静默 ${ageMin} 分钟</span></span>` : ""}
          </div>
          <span class="status-badge ${sm.cls}">${sm.text}</span>
        </div>
        ${t.description ? `<p class="muted task-desc">${esc(t.description)}</p>` : ""}
        ${t.command ? `<div class="task-cmd">$ ${esc(t.command)}</div>` : ""}

        ${confirmingCancel ? `
          <div class="inline-confirm" role="alert">
            <span>确定终止任务 <strong>${esc(t.title)}</strong>？云端进程将被发送终止信号（按 Esc 取消）。</span>
            <div class="btn-row">
              <button type="button" class="btn btn-danger-solid btn-sm task-act" data-act="confirm_cancel" data-tid="${esc(t.id)}" ${cancelBusy ? "disabled" : ""}>${cancelBusy ? "终止中..." : "确认终止任务"}</button>
              <button type="button" class="btn btn-secondary btn-sm task-act" data-act="abort_cancel" data-tid="${esc(t.id)}">继续运行</button>
            </div>
          </div>` : ""}

        <div class="action-bar-split">
          <div class="muted task-meta">
            耗时 ${fmtDuration(t.startedAt, t.finishedAt)}
            · 更新于 ${fmtRelTime(t.updatedAt)}
            ${exitLabel ? ` · ${esc(exitLabel)}` : ""}
            ${t.progressText ? ` · 最新进度：${esc(t.progressText)}` : ""}
          </div>
          <div class="btn-row">
            ${(t.logPath || t.rcPath) && t.status === "running" ? `<button type="button" class="btn btn-secondary btn-sm task-act" data-act="poll" data-tid="${esc(t.id)}" ${pollBusy ? "disabled" : ""}>${pollBusy ? "拉取中..." : "拉取最新日志"}</button>` : ""}
            ${t.status === "running" ? `<button type="button" class="btn btn-danger btn-sm task-act" data-act="ask_cancel" data-tid="${esc(t.id)}">终止任务</button>` : ""}
            ${finished ? `<button type="button" class="btn btn-ghost btn-sm task-act" data-act="delete" data-tid="${esc(t.id)}" ${delBusy ? "disabled" : ""}>${delBusy ? "删除中..." : "删除记录"}</button>` : ""}
          </div>
        </div>

        ${t.logTail ? `<details class="task-log-details" data-tid="${esc(t.id)}" ${isLogOpen ? "open" : ""}><summary>查看实时日志（编号 ${esc(t.id)}${t.remotePid ? ` · 远端进程 ${t.remotePid}` : ""}）</summary><pre class="log-box">${esc(t.logTail)}</pre></details>` : ""}
      </article>
    `;
  }).join("");

  container.innerHTML = `<div class="tasks-group">${rowsHtml}</div>`;

  container.querySelectorAll(".task-log-details").forEach((det) => {
    const tid = det.dataset.tid;
    if (savedLogScrolls.has(tid)) {
      const pre = det.querySelector("pre.log-box");
      if (pre) pre.scrollTop = savedLogScrolls.get(tid);
    }
    det.addEventListener("toggle", () => {
      if (det.open) hub.state.openTaskLogs.add(tid);
      else hub.state.openTaskLogs.delete(tid);
    });
  });

  container.querySelectorAll(".task-act").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.dataset.tid;
      const act = btn.dataset.act;

      if (act === "ask_cancel") {
        hub.requestConfirm(`cancel_task:${tid}`, { kind: "cancel_task", targetId: tid });
        renderTasks();
        return;
      }
      if (act === "abort_cancel") {
        hub.clearConfirm(`cancel_task:${tid}`);
        renderTasks();
        return;
      }

      const normAct = act === "confirm_cancel" ? "cancel" : act;
      const key = `task:${normAct}:${tid}`;
      if (!hub.beginPending(key)) return;
      renderTasks();

      try {
        if (normAct === "cancel") hub.clearConfirm(`cancel_task:${tid}`);
        const actionName = normAct === "poll" ? "poll_task" : (normAct === "delete" ? "delete_task" : "cancel_task");
        const res = await api.callAction(actionName, { taskId: tid });
        if (res?.ok) {
          if (normAct === "delete") hub.state.openTaskLogs.delete(tid);
          const okMsg = normAct === "poll"
            ? "已拉取该任务的最新日志"
            : (normAct === "delete" ? "已删除该条任务记录" : "已向云端进程发送终止指令");
          showToast(okMsg, "ok");
        } else {
          showToast(res?.error || "任务操作未能完成，请稍后重试", "err");
        }
        await pullState(false, false, true);
      } finally {
        hub.endPending(key);
        renderTasks();
      }
    });
  });
}

async function copyTextWithFallback(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function flashCopiedButton(btn, doneLabel = "已复制") {
  if (!btn) return;
  if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
  btn.innerHTML = `${ICONS.check}<span>${esc(doneLabel)}</span>`;
  btn.classList.add("btn-copied");
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.innerHTML = btn.dataset.origHtml;
    btn.classList.remove("btn-copied");
  }, 2200);
}

function renderConnectSnippets() {
  const data = hub.state.data;
  if (!data) return;
  const url = data.webUrl || "http://127.0.0.1:47920";
  const nodeExe = data.nodeExe || "node";
  const cliPath = data.cliPath || "colab-hub.cmd";
  const mcpEntry = data.mcpEntryPath || "server/mcp-server.mjs";
  const nextSess = data.suggestedSessionName || "gpu-hub-1";

  $("connect-daemon-url").textContent = url;
  if ($("snippet-ai-prompt")) {
    $("snippet-ai-prompt").textContent = buildAiHandoffPrompt(data, {
      targetAi: hub.state.promptTargetAi,
      includeLive: hub.state.promptIncludeLive,
    });
  }
  if ($("snippet-mcp")) {
    $("snippet-mcp").textContent = JSON.stringify({
      mcpServers: {
        colab_gpu_hub: {
          command: nodeExe,
          args: [mcpEntry, "--source-ai", hub.state.promptTargetAi || "External AI"],
          env: { COLAB_HUB_PORT: String(data.daemonPort || 47920) },
        },
      },
    }, null, 2);
  }
  if ($("snippet-cli")) {
    $("snippet-cli").textContent = `# 1) 抢卡并自动锁卡（标记来源 AI）
& "${cliPath}" snipe --queue G4,H100,A100_HM --session ${nextSess} --max-hours 8 --max-cu 120 --source-ai Codex

# 2) 把任务派发到显卡并自动追踪日志
& "${cliPath}" dispatch --session gpu-hub-1 --title "模型训练" --cmd "python3 train.py" --source-ai Codex

# 3) 本地 HTTP 接口（支持扁平 JSON 或 params 嵌套体）
curl -X POST ${url}/api/action -H "Content-Type: application/json" \\
  -d '{"action":"update_task","taskId":"<taskId>","status":"running","progressText":"step 100/500"}'`;
  }
}

async function pullState(refreshColab = false, forceSessions = false, forceTasks = false) {
  const res = await api.callAction(refreshColab ? "refresh" : "get_state", { probeNew: refreshColab });
  if (res?.ok && res?.state) {
    hub.receiveServerState(res.state);
    renderAll({ forceSessions, forceTasks });
    return { ok: true };
  }
  const errMsg = res?.error || "暂时无法同步最新状态";
  if (!hub.state.data) {
    hub.setBootError(errMsg);
  } else if (res?.networkError) {
    hub.setConnStatus("offline");
  }
  updateChromeStatus();
  return { ok: false, error: errMsg };
}

function connectEventStream() {
  if (IS_MCP) return;
  if (eventSource) {
    try { eventSource.close(); } catch { /* ignore */ }
  }
  eventSource = new EventSource("/api/events");
  eventSource.onopen = () => {
    hub.setConnStatus("connected");
    updateChromeStatus();
  };
  eventSource.onerror = () => {
    hub.setConnStatus("reconnecting");
    updateChromeStatus();
  };
  eventSource.addEventListener("state", (ev) => {
    try {
      const next = JSON.parse(ev.data);
      hub.setConnStatus("connected");
      hub.receiveServerState(next);
      renderAll();
    } catch {
      // ignore malformed SSE frame
    }
  });
}

async function triggerManualRefresh() {
  if (!hub.beginPending("refresh")) return;
  renderAll();
  try {
    const res = await pullState(true, true, true);
    if (res.ok) {
      showToast("已同步最新算力余额与在线显卡状态", "ok");
    } else {
      showToast(`刷新失败：${res.error}`, "err", {
        actionLabel: "重试",
        onAction: () => triggerManualRefresh(),
      });
    }
  } finally {
    hub.endPending("refresh");
    renderAll();
  }
}

async function reloadCurrentPage() {
  const btn = $("btn-reload-page");
  const bannerBtn = $("btn-apply-ui-update");
  const origHtml = btn?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "重载中...";
  }
  if (bannerBtn) {
    bannerBtn.disabled = true;
    bannerBtn.textContent = "重载中...";
  }

  const canDirectReload = window.location.protocol === "http:" || window.location.protocol === "https:";
  if (canDirectReload && !IS_MCP) {
    if (eventSource) {
      try { eventSource.close(); } catch { /* ignore */ }
      eventSource = null;
    }
    try {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("_r", String(Date.now()));
      nextUrl.searchParams.set("_reloaded", "1");
      window.location.assign(nextUrl.toString());
      return;
    } catch {
      window.location.reload();
      return;
    }
  }

  // Inside sandboxed MCP App iframe (srcdoc/about:blank), do a fast (<50ms) state sync & report exact UI version
  try {
    await pullState(false, true, true);
    const liveHash = hub.state.data?.uiHash || "";
    if (liveHash && UI_HASH && liveHash !== UI_HASH) {
      showToast(`侧边面板当前为 #${UI_HASH}，新版 #${liveHash} 已部署；受宿主沙箱限制请重开面板或打开独立网页版`, "warn", {
        actionLabel: "打开独立网页版",
        onAction: () => $("btn-open-web")?.click(),
      });
    } else {
      showToast(`当前侧边面板已是最新界面（#${UI_HASH || "最新"}），状态已同步`, "ok");
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      if (origHtml) btn.innerHTML = origHtml;
    }
    if (bannerBtn) {
      bannerBtn.disabled = false;
      bannerBtn.textContent = "立即刷新页面";
    }
  }
}

function bindEvents() {
  $("toast-close-btn")?.addEventListener("click", hideToast);

  $("btn-boot-retry")?.addEventListener("click", async () => {
    hub.state.bootStatus = "loading";
    updateChromeStatus();
    const res = await pullState(false, true, true);
    if (res.ok) {
      connectEventStream();
      showToast("已重新连接本地后台服务", "ok");
    }
  });

  $("btn-retry-conn")?.addEventListener("click", async () => {
    const res = await pullState(false, true, true);
    if (res.ok) {
      connectEventStream();
      showToast("本地后台连接已恢复", "ok");
    } else {
      showToast(`仍无法连接：${res.error}`, "err");
    }
  });

  document.querySelectorAll(".kpi-interactive").forEach((card) => {
    card.addEventListener("click", () => {
      const target = card.dataset.jump;
      if (target && VALID_TABS.has(target)) {
        setTab(target, { manual: true });
      }
    });
  });

  const tabsEl = $("main-tabs");
  if (tabsEl && typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      const activeBtn = tabsEl.querySelector(".tab.active");
      if (activeBtn) syncSegmentedIndicator(tabsEl, activeBtn, { animate: false });
    });
    ro.observe(tabsEl);
  }

  const tabEls = [...document.querySelectorAll(".tab")];
  tabEls.forEach((b, i) => {
    b.addEventListener("click", () => setTab(b.dataset.tab, { manual: true }));
    b.addEventListener("keydown", (e) => {
      let nextIdx = null;
      if (e.key === "ArrowRight") nextIdx = (i + 1) % tabEls.length;
      else if (e.key === "ArrowLeft") nextIdx = (i - 1 + tabEls.length) % tabEls.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabEls.length - 1;
      if (nextIdx !== null) {
        e.preventDefault();
        const nextBtn = tabEls[nextIdx];
        setTab(nextBtn.dataset.tab, { manual: true });
        nextBtn.focus();
      }
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (hub.clearTransientOverlays()) {
        renderSessions();
        renderTasks();
        renderSettings();
        renderAuthPanel();
      } else if (hub.state.toast) {
        hideToast();
      }
      return;
    }
    if (
      (e.key === "r" || e.key === "R")
      && !e.ctrlKey && !e.metaKey && !e.altKey
      && !isUserTypingInside(document.body)
    ) {
      e.preventDefault();
      void triggerManualRefresh();
    }
  });

  document.querySelectorAll("#catalog-filters .chip").forEach((c) => {
    c.addEventListener("click", () => {
      hub.state.catalogFilter = c.dataset.filter;
      document.querySelectorAll("#catalog-filters .chip").forEach((x) => x.classList.toggle("active", x === c));
      renderCatalog();
    });
  });

  document.querySelectorAll("#snipe-paces .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const pace = hub.applySnipePace(chip.dataset.pace);
      if (!pace) return;
      if ($("inp-interval")) $("inp-interval").value = String(pace.intervalSec);
      if ($("inp-rounds")) $("inp-rounds").value = String(pace.maxRounds);
      updateSnipeFormSummary();
    });
  });

  document.querySelectorAll("#snipe-presets .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const preset = hub.applySnipePreset(chip.dataset.preset);
      if (!preset) return;
      if ($("inp-autolock")) $("inp-autolock").checked = true;
      if ($("inp-max-hours")) $("inp-max-hours").value = String(preset.maxHours);
      if ($("inp-max-cu")) $("inp-max-cu").value = String(preset.maxCu);
      updateSnipeFormSummary();
    });
  });

  $("inp-session")?.addEventListener("input", () => {
    hub.state.sessionNameTouched = true;
    updateSnipeFormSummary();
  });
  ["inp-autolock", "inp-max-hours", "inp-max-cu", "inp-interval", "inp-rounds"].forEach((id) => {
    $(id)?.addEventListener("input", updateSnipeFormSummary);
    $(id)?.addEventListener("change", updateSnipeFormSummary);
  });

  $("btn-goto-snipe-from-sessions")?.addEventListener("click", () => setTab("snipe"));
  $("btn-disp-goto-snipe")?.addEventListener("click", () => setTab("snipe"));
  $("btn-refresh").addEventListener("click", () => void triggerManualRefresh());
  $("btn-reload-page")?.addEventListener("click", () => void reloadCurrentPage());
  $("btn-apply-ui-update")?.addEventListener("click", () => void reloadCurrentPage());

  $("btn-reload-daemon")?.addEventListener("click", async () => {
    if (!api.canHotReloadDaemon()) {
      const cliPath = hub.state.data?.cliPath || "colab-hub.cmd";
      const cmd = `& "${cliPath}" reload`;
      const ok = await copyTextWithFallback(cmd);
      showToast(ok ? `已复制热重载命令：${cmd}` : `请在终端执行：${cmd}`, ok ? "ok" : "warn");
      return;
    }
    if (!hub.beginPending("reload_daemon")) return;
    hub.state.reloadStatus = "reloading";
    updateChromeStatus();
    try {
      const res = await api.callAction("reload_daemon", {});
      if (res?.ok) {
        if (res.state) {
          hub.receiveServerState(res.state);
        } else {
          const rec = await api.waitForDaemonRecovery();
          if (rec?.ok && rec.state) hub.receiveServerState(rec.state);
        }
        hub.state.reloadStatus = "idle";
        renderAll({ forceSessions: true, forceTasks: true });
        showToast("后台服务已完成无损热重载，全部锁卡均已保留", "ok");
      } else {
        hub.state.reloadStatus = "failed";
        showToast(res?.error || "热重载失败，请在终端运行 colab-hub reload", "err");
      }
    } finally {
      hub.endPending("reload_daemon");
      if (hub.state.reloadStatus === "reloading") hub.state.reloadStatus = "idle";
      updateChromeStatus();
    }
  });

  $("btn-clear-finished")?.addEventListener("click", () => {
    hub.requestConfirm("clear_finished", { kind: "clear_finished" });
    renderTasks();
  });
  $("btn-cancel-clear-finished")?.addEventListener("click", () => {
    hub.clearConfirm("clear_finished");
    renderTasks();
  });
  $("btn-confirm-clear-finished")?.addEventListener("click", async () => {
    if (!hub.beginPending("tasks:clear")) return;
    hub.clearConfirm("clear_finished");
    renderTasks();
    try {
      const res = await api.callAction("clear_finished_tasks", {});
      if (res?.ok) {
        showToast(`已清理 ${res.removed || 0} 条已结束的任务记录`, "ok");
        await pullState(false, false, true);
      } else {
        showToast(res?.error || "清理失败，请稍后重试", "err");
      }
    } finally {
      hub.endPending("tasks:clear");
      renderTasks();
    }
  });

  $("btn-account-drawer")?.addEventListener("click", async () => {
    hub.state.authPanelOpen = !hub.state.authPanelOpen;
    renderAuthPanel();
    if (hub.state.authPanelOpen && hub.state.data?.auth?.status === "unknown") {
      if (hub.beginPending("auth:check")) {
        renderAuthPanel();
        try {
          await api.callAction("auth_status", {});
          await pullState(false);
        } finally {
          hub.endPending("auth:check");
          renderAuthPanel();
        }
      }
    }
  });

  $("btn-banner-login")?.addEventListener("click", () => {
    void startVisualLogin({ switchAccount: false });
  });

  $("btn-settings-open-auth")?.addEventListener("click", async () => {
    hub.state.authPanelOpen = true;
    renderAuthPanel();
    smoothScrollIntoView($("auth-panel"));
    if (hub.state.data?.auth?.status === "unknown" && hub.beginPending("auth:check")) {
      renderAuthPanel();
      try {
        await api.callAction("auth_status", {});
        await pullState(false);
      } finally {
        hub.endPending("auth:check");
        renderAuthPanel();
      }
    }
  });

  $("btn-close-auth-panel")?.addEventListener("click", () => {
    hub.state.authPanelOpen = false;
    hub.clearConfirm("auth_switch");
    hub.clearConfirm("auth_logout");
    renderAuthPanel();
  });

  $("btn-auth-check")?.addEventListener("click", async () => {
    if (!hub.beginPending("auth:check")) return;
    renderAuthPanel();
    try {
      const res = await api.callAction("auth_status", {});
      await pullState(false);
      if (res?.auth?.status === "authenticated") {
        showToast(`已确认登录账号：${res.auth.email || "已登录"}`, "ok");
      } else {
        showToast(res?.auth?.error || "当前尚未登录 Google Colab 账号", "warn");
      }
    } finally {
      hub.endPending("auth:check");
      renderAuthPanel();
    }
  });

  $("btn-auth-login")?.addEventListener("click", () => {
    void startVisualLogin({ switchAccount: false });
  });

  $("btn-auth-switch")?.addEventListener("click", () => {
    const activeCount = (hub.state.data?.sessions || []).filter((s) => s.active).length;
    if (activeCount > 0) {
      hub.requestConfirm("auth_switch", { kind: "auth_switch" });
      renderAuthPanel();
      return;
    }
    void startVisualLogin({ switchAccount: true });
  });

  $("btn-auth-logout")?.addEventListener("click", () => {
    hub.requestConfirm("auth_logout", { kind: "auth_logout" });
    renderAuthPanel();
  });

  $("btn-auth-confirm-cancel")?.addEventListener("click", () => {
    hub.clearConfirm("auth_switch");
    hub.clearConfirm("auth_logout");
    renderAuthPanel();
  });

  $("btn-auth-confirm-ok")?.addEventListener("click", async () => {
    if (hub.state.confirmations.has("auth_switch")) {
      void startVisualLogin({ switchAccount: true });
      return;
    }
    if (hub.state.confirmations.has("auth_logout")) {
      if (!hub.beginPending("auth:logout")) return;
      hub.clearConfirm("auth_logout");
      renderAuthPanel();
      try {
        const res = await api.callAction("auth_logout", {});
        if (res?.state) hub.receiveServerState(res.state);
        if (res?.ok) {
          showToast(res.message || "已退出当前 Google 账号", "ok");
          renderAll({ forceSessions: true, forceTasks: true });
        } else {
          showToast(res?.error || "退出登录失败", "err");
        }
      } finally {
        hub.endPending("auth:logout");
        renderAuthPanel();
      }
    }
  });

  $("btn-auth-open-url")?.addEventListener("click", () => {
    const url = hub.state.data?.auth?.authUrl;
    if (!url) return;
    openExternalUrl(url, "无法自动弹窗，请点右侧「复制授权链接」在浏览器打开");
    $("inp-auth-code")?.focus();
  });

  $("btn-auth-copy-url")?.addEventListener("click", async () => {
    const url = hub.state.data?.auth?.authUrl || "";
    const ok = await copyTextWithFallback(url);
    if (ok) {
      flashCopiedButton($("btn-auth-copy-url"), "已复制链接");
      showToast("已复制 Google 授权链接，请粘贴到浏览器打开并完成授权", "ok");
    } else {
      showToast("自动复制受限，请直接点击「点此打开 Google 授权页」", "warn");
    }
  });

  $("btn-auth-retry-url")?.addEventListener("click", () => {
    void startVisualLogin({ switchAccount: false });
  });

  $("btn-auth-submit-code")?.addEventListener("click", () => {
    void submitVisualAuthCode();
  });

  $("inp-auth-code")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitVisualAuthCode();
    }
  });

  $("btn-auth-cancel")?.addEventListener("click", async () => {
    const res = await api.callAction("auth_cancel_login", {});
    if (res?.state) hub.receiveServerState(res.state);
    if ($("inp-auth-code")) $("inp-auth-code").value = "";
    renderAuthPanel();
    showToast("已取消本次授权登录", "ok");
  });

  $("btn-open-web").addEventListener("click", async () => {
    const url = hub.state.data?.webUrl || "http://127.0.0.1:47920";
    if (IS_MCP && mcpApp) {
      try {
        await mcpApp.openLink({ url });
      } catch {
        showToast(`请在浏览器打开：${url}`, "ok");
      }
    } else {
      window.open(url, "_blank");
    }
  });

  $("btn-start-snipe").addEventListener("click", async () => {
    if (!hub.state.selectedQueue.length) {
      showToast("请先在上方点击选择至少一种目标显卡", "err");
      return;
    }
    if (!hub.beginPending("snipe:start")) return;
    updateSnipeFormSummary();

    try {
      const autoLock = Boolean($("inp-autolock").checked);
      const validated = clampSnipeInput({
        intervalSec: $("inp-interval").value,
        maxRounds: $("inp-rounds").value,
        maxHours: autoLock ? $("inp-max-hours").value : 0,
        maxCu: autoLock ? $("inp-max-cu").value : 0,
      });
      $("inp-interval").value = String(validated.intervalSec);
      $("inp-rounds").value = String(validated.maxRounds);

      const res = await api.callAction("start_snipe", {
        queue: hub.state.selectedQueue,
        sessionName: $("inp-session").value.trim() || undefined,
        intervalSec: validated.intervalSec,
        maxRounds: validated.maxRounds,
        autoLock,
        lockMaxHours: validated.lockMaxHours,
        lockMaxCu: validated.lockMaxCu,
        lockAutoRelay: autoLock && Boolean($("inp-autorelay")?.checked),
        taskHint: $("inp-hint").value.trim(),
      });
      if (res?.ok) {
        hub.state.sessionNameTouched = false;
        const note = validated.notices.length ? `（${validated.notices.join("；")}）` : "";
        showToast(`已启动抢卡队列 [${hub.state.selectedQueue.join(" > ")}] → ${res.sniper?.sessionName}${note}`, "ok");
      } else {
        showToast(res?.error || "启动抢卡失败，请稍后重试", "err");
      }
      await pullState(false);
    } finally {
      hub.endPending("snipe:start");
      updateSnipeFormSummary();
    }
  });

  $("btn-stop-snipe").addEventListener("click", async () => {
    if (!hub.beginPending("snipe:stop")) return;
    updateSnipeFormSummary();
    try {
      const res = await api.callAction("stop_snipe", {});
      if (res?.ok) showToast("已停止当前抢卡队列", "ok");
      else showToast(res?.error || "停止抢卡失败", "err");
      await pullState(false);
    } finally {
      hub.endPending("snipe:stop");
      updateSnipeFormSummary();
    }
  });

  $("btn-dispatch-now").addEventListener("click", async () => {
    const sessionName = $("disp-session").value;
    const command = $("disp-cmd").value.trim();
    const title = $("disp-title").value.trim() || deriveDefaultTaskTitle(command);
    if (!sessionName) {
      showToast("当前没有可用的在线显卡，请先前往抢占", "err", {
        actionLabel: "去抢卡",
        onAction: () => setTab("snipe"),
      });
      return;
    }
    if (!command) {
      showToast("请填写要在云端执行的命令", "err");
      $("disp-cmd")?.focus();
      return;
    }
    if (!hub.beginPending("dispatch")) return;
    const btn = $("btn-dispatch-now");
    btn.disabled = true;
    btn.textContent = "派发中...";
    try {
      const res = await api.callAction("dispatch_task", {
        sessionName,
        sourceAi: $("disp-source").value.trim() || hub.state.data?.config?.sourceAi || "Manual",
        title,
        description: $("disp-desc").value.trim(),
        command,
        workdir: $("disp-workdir").value.trim() || hub.state.data?.config?.tasks?.defaultWorkdir || "/content",
        pollMode: hub.state.data?.config?.tasks?.defaultPollMode || "download",
      });
      if (res?.ok) {
        $("disp-title").value = "";
        $("disp-cmd").value = "";
        $("disp-desc").value = "";
        const drawer = $("dispatch-drawer");
        if (drawer) drawer.open = false;
        if (res.task?.id) hub.focusTask(res.task.id);
        showToast(`任务「${title}」已派发至 ${sessionName}，将自动拉取日志`, "ok");
      } else {
        showToast(res?.error || "派发失败，请稍后重试", "err");
      }
      await pullState(false, false, true);
    } finally {
      hub.endPending("dispatch");
      btn.disabled = false;
      btn.textContent = "派发到显卡并自动追踪";
    }
  });

  $("btn-copy-ai-prompt")?.addEventListener("click", async () => {
    const txt = buildAiHandoffPrompt(hub.state.data, {
      targetAi: hub.state.promptTargetAi,
      includeLive: hub.state.promptIncludeLive,
    });
    const ok = await copyTextWithFallback(txt);
    if (ok) {
      flashCopiedButton($("btn-copy-ai-prompt"), "已复制文案");
      showToast(`已复制给 ${hub.state.promptTargetAi} 的云端接入文案，直接粘贴到对方对话框即可`, "ok");
    } else {
      setTab("connect", { manual: true });
      showToast("当前窗口限制自动写入剪贴板，已为你打开接入文案页，可直接选中复制", "warn");
    }
  });

  document.querySelectorAll("#prompt-ai-chips .chip").forEach((c) => {
    c.addEventListener("click", () => {
      hub.state.promptTargetAi = c.dataset.ai || "Codex";
      document.querySelectorAll("#prompt-ai-chips .chip").forEach((x) => x.classList.toggle("active", x === c));
      renderConnectSnippets();
    });
  });

  $("inp-prompt-live")?.addEventListener("change", () => {
    hub.state.promptIncludeLive = Boolean($("inp-prompt-live").checked);
    renderConnectSnippets();
  });

  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const txt = $(btn.dataset.copy)?.textContent || "";
      const ok = await copyTextWithFallback(txt);
      if (ok) {
        flashCopiedButton(btn, "已复制");
        showToast("已复制到剪贴板，直接粘贴即可使用", "ok");
      } else {
        showToast("自动复制受限，请手动选中文本框按 Ctrl+C 复制", "warn");
      }
    });
  });

  $("panel-settings")?.querySelectorAll("input, select").forEach((el) => {
    const onDirty = () => {
      hub.state.settingsDirty = true;
      if (el.id === "cfg-theme") {
        applyThemePreference(el.value);
      }
      renderSettings();
    };
    el.addEventListener("input", onDirty);
    el.addEventListener("change", onDirty);
  });

  $("btn-cfg-reload")?.addEventListener("click", () => {
    $("btn-reload-daemon")?.click();
  });

  $("btn-discard-config")?.addEventListener("click", () => {
    hub.state.settingsDirty = false;
    applyThemePreference(hub.state.data?.config?.theme || "auto");
    renderSettings({ force: true });
    showToast("已还原为当前生效的配置", "ok");
  });

  $("btn-save-config")?.addEventListener("click", async () => {
    if (!hub.beginPending("config:save")) return;
    renderSettings();
    try {
      const payload = readSettingsFormPayload();
      const res = await api.callAction("save_config", { config: payload });
      if (res?.ok) {
        hub.state.settingsDirty = false;
        hub.state.queueTouched = false;
        hub.state.sessionNameTouched = false;
        hub.state.configRestartRequired = Boolean(res.restartRequired);
        hub.state.configRestartFields = res.restartFields || [];
        if (res.state) {
          hub.receiveServerState(res.state);
        }
        applyConfigDefaultsToForms(res.config, { force: true });
        applyThemePreference(res.config?.theme || "auto");
        renderAll({ forceSessions: true, forceTasks: true, forceSettings: true });
        showToast(
          res.restartRequired
            ? "配置已保存（端口或目录变更需热重载后生效）"
            : "配置已保存并立即热生效",
          "ok"
        );
      } else {
        showToast(res?.error || "保存配置失败，请检查填写内容", "err");
      }
    } finally {
      hub.endPending("config:save");
      renderSettings();
    }
  });

  $("btn-ask-reset-config")?.addEventListener("click", () => {
    hub.requestConfirm("reset_config", { kind: "reset_config" });
    renderSettings();
  });

  $("btn-cancel-reset-config")?.addEventListener("click", () => {
    hub.clearConfirm("reset_config");
    renderSettings();
  });

  $("btn-confirm-reset-config")?.addEventListener("click", async () => {
    if (!hub.beginPending("config:reset")) return;
    hub.clearConfirm("reset_config");
    renderSettings();
    try {
      const res = await api.callAction("reset_config", {});
      if (res?.ok) {
        hub.state.settingsDirty = false;
        hub.state.queueTouched = false;
        hub.state.sessionNameTouched = false;
        hub.state.configRestartRequired = Boolean(res.restartRequired);
        hub.state.configRestartFields = res.restartFields || [];
        if (res.state) {
          hub.receiveServerState(res.state);
        }
        applyConfigDefaultsToForms(res.config, { force: true });
        applyThemePreference(res.config?.theme || "auto");
        renderAll({ forceSessions: true, forceTasks: true, forceSettings: true });
        showToast("已恢复默认配置", "ok");
      } else {
        showToast(res?.error || "恢复默认配置失败", "err");
      }
    } finally {
      hub.endPending("config:reset");
      renderSettings();
    }
  });
}

async function boot() {
  bindEvents();
  updateChromeStatus();

  if (IS_MCP) {
    mcpApp = new App({ name: "Colab GPU Hub", version: "1.1.0" }, {});
    mcpApp.ontoolresult = (result) => {
      if (result?.structuredContent?.catalog) {
        hub.receiveServerState(result.structuredContent, { fromHostDefaultTab: true });
        if (result.structuredContent.defaultSourceAi && $("disp-source")) {
          $("disp-source").value = result.structuredContent.defaultSourceAi;
        }
        renderAll({ forceSessions: true, forceTasks: true });
      }
    };
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute("data-theme", ctx.theme);
      }
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    await mcpApp.connect();
    const ctx = mcpApp.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute("data-theme", ctx.theme);
    }
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    await pullState(false, true, true);
    setInterval(() => {
      if (!document.hidden) void pullState(false);
    }, 4000);
  } else {
    // Allow explicit ?theme=light|dark preview override in standalone Web mode; strip cache-buster ?_r / ?_reloaded
    const curUrl = new URL(window.location.href);
    const themeParam = curUrl.searchParams.get("theme");
    const justReloaded = curUrl.searchParams.get("_reloaded") === "1";
    if (themeParam === "light" || themeParam === "dark") {
      urlThemeLocked = true;
      document.documentElement.setAttribute("data-theme", themeParam);
    }
    if (curUrl.searchParams.has("_r") || curUrl.searchParams.has("_reloaded")) {
      curUrl.searchParams.delete("_r");
      curUrl.searchParams.delete("_reloaded");
      try { window.history.replaceState(null, "", curUrl.toString()); } catch { /* ignore */ }
    }
    $("btn-open-web").classList.add("hidden");
    await pullState(false, true, true);
    connectEventStream();
    if (justReloaded) {
      showToast(`已重新加载最新前端页面（#${UI_HASH || "最新"}）`, "ok");
    }
  }
}

boot().catch((err) => {
  hub.setBootError(err?.message || "界面初始化异常");
  updateChromeStatus();
});
