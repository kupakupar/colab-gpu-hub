import { SNIPE_PACES, SNIPE_PRESETS } from "../lib/copy.js";

export const VALID_TABS = new Set(["snipe", "sessions", "tasks", "connect", "settings"]);

export function inferInitialTab(data) {
  if (!data) return "snipe";
  if (data.defaultTab && VALID_TABS.has(data.defaultTab)) return data.defaultTab;
  if (data.sniper?.running) return "snipe";
  const hasActiveSessions = (data.sessions || []).some((s) => s.active);
  if (hasActiveSessions) return "sessions";
  return "snipe";
}

export function getTaskSourceFilters(tasks = []) {
  const counts = new Map();
  let runningCount = 0;
  let finishedCount = 0;
  for (const t of tasks) {
    if (t.status === "running") runningCount++;
    if (["succeeded", "failed", "cancelled"].includes(t.status)) finishedCount++;
    const src = String(t.sourceAi || "外部工具").trim() || "外部工具";
    counts.set(src, (counts.get(src) || 0) + 1);
  }
  const sources = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ value: name, label: name, count }));

  return {
    totalCount: tasks.length,
    runningCount,
    finishedCount,
    sources,
  };
}

export function clampSnipeInput({ intervalSec, maxRounds, maxHours, maxCu }) {
  const notices = [];
  let interval = Number(intervalSec);
  if (!Number.isFinite(interval) || interval < 2) {
    interval = 2;
    notices.push("轮询间隔已自动校正为最低 2 秒");
  } else if (interval > 600) {
    interval = 600;
    notices.push("轮询间隔已自动校正为上限 600 秒");
  }

  let rounds = Number(maxRounds);
  if (!Number.isFinite(rounds) || rounds < 1) {
    rounds = 1;
    notices.push("最大轮次已自动校正为至少 1 轮");
  } else if (rounds > 500) {
    rounds = 500;
    notices.push("最大轮次已自动校正为上限 500 轮");
  }

  let hours = Number(maxHours);
  if (!Number.isFinite(hours) || hours < 0) hours = 0;

  let cu = Number(maxCu);
  if (!Number.isFinite(cu) || cu < 0) cu = 0;

  return {
    intervalSec: Math.round(interval),
    maxRounds: Math.round(rounds),
    lockMaxHours: Math.round(hours * 10) / 10,
    lockMaxCu: Math.round(cu),
    notices,
  };
}

export function createHubStore({ initialHashTab = null } = {}) {
  const hasHashTab = Boolean(initialHashTab && VALID_TABS.has(initialHashTab));

  const store = {
    // Explicit state machines (eliminating illegal boolean combinations)
    bootStatus: "loading", // "loading" | "ready" | "error"
    bootError: null,
    connStatus: "connecting", // "connecting" | "connected" | "reconnecting" | "offline"
    reloadStatus: "idle", // "idle" | "reloading" | "failed"

    data: null,

    activeTab: hasHashTab ? initialHashTab : "snipe",
    tabManuallyChosen: hasHashTab,
    initialTabResolved: hasHashTab,

    // Sniper & catalog UI state
    catalogFilter: "all",
    selectedQueue: ["G4", "H100", "A100_HM"],
    queueTouched: false,
    sessionNameTouched: false,
    snipePresetId: "standard",
    snipePaceId: "balanced",
    snipeAutoLock: true,
    snipeMaxHours: 8,
    snipeMaxCu: 120,
    snipeIntervalSec: 8,
    snipeMaxRounds: 40,
    snipeAdvancedOpen: false,

    // Sessions UI state
    sessionDrafts: new Map(),      // sessionName -> { hb, hr, cu, rsn, regrab }
    openLockEditors: new Set(),    // locked sessionNames with inline valve editor open
    showOfflineSessions: false,

    // Tasks UI state
    taskFilter: "all",
    openTaskLogs: new Set(),
    highlightedTaskId: null,

    // Connect UI state
    promptTargetAi: "Codex",
    promptIncludeLive: true,

    // Settings UI state
    settingsDirty: false,
    snipeDefaultsApplied: false,
    configRestartRequired: false,
    configRestartFields: [],

    // Visual Google Colab Account & OAuth Wizard state
    authPanelOpen: false,

    // Pending async actions (survives SSE/poll redraws)
    pendingActions: new Map(),     // key -> { label, startedAt }

    // Inline 2-step destructive confirmations (Esc clears all)
    confirmations: new Map(),      // key -> { kind, targetId }

    // Non-blocking toast with optional undo/retry button
    toast: null,
  };

  function receiveServerState(nextData, { fromHostDefaultTab = false } = {}) {
    if (!nextData) return;
    store.data = nextData;
    store.bootStatus = "ready";
    store.bootError = null;
    if (store.connStatus === "connecting" || store.connStatus === "offline") {
      store.connStatus = "connected";
    }
    if (!store.queueTouched) {
      if (nextData.sniper?.running && nextData.sniper?.queue?.length) {
        store.selectedQueue = [...nextData.sniper.queue];
      } else if (nextData.config?.defaultQueue?.length) {
        store.selectedQueue = [...nextData.config.defaultQueue];
      } else if (nextData.sniper?.queue?.length) {
        store.selectedQueue = [...nextData.sniper.queue];
      }
    }
    if (fromHostDefaultTab && nextData.defaultTab && VALID_TABS.has(nextData.defaultTab)) {
      store.activeTab = nextData.defaultTab;
      store.initialTabResolved = true;
    } else if (!store.initialTabResolved && !store.tabManuallyChosen) {
      store.activeTab = inferInitialTab(nextData);
      store.initialTabResolved = true;
    }
  }

  function setBootError(msg) {
    if (!store.data) {
      store.bootStatus = "error";
      store.bootError = msg;
    }
    store.connStatus = "offline";
  }

  function setConnStatus(next) {
    store.connStatus = next;
  }

  function setTab(tab, { manual = true } = {}) {
    if (!VALID_TABS.has(tab)) return false;
    store.activeTab = tab;
    if (manual) store.tabManuallyChosen = true;
    store.initialTabResolved = true;
    return true;
  }

  function toggleCardInQueue(cardId) {
    store.queueTouched = true;
    const idx = store.selectedQueue.indexOf(cardId);
    if (idx >= 0) store.selectedQueue.splice(idx, 1);
    else store.selectedQueue.push(cardId);
  }

  function moveQueueItem(index, dir) {
    store.queueTouched = true;
    if (dir === "del") {
      store.selectedQueue.splice(index, 1);
      return;
    }
    if (dir === "left" && index > 0) {
      [store.selectedQueue[index - 1], store.selectedQueue[index]] = [store.selectedQueue[index], store.selectedQueue[index - 1]];
    } else if (dir === "right" && index < store.selectedQueue.length - 1) {
      [store.selectedQueue[index + 1], store.selectedQueue[index]] = [store.selectedQueue[index], store.selectedQueue[index + 1]];
    }
  }

  function applySnipePreset(presetId) {
    const preset = SNIPE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return null;
    store.snipePresetId = preset.id;
    store.snipeAutoLock = true;
    store.snipeMaxHours = preset.maxHours;
    store.snipeMaxCu = preset.maxCu;
    return preset;
  }

  function detectMatchingPreset(maxHours, maxCu) {
    const h = Number(maxHours);
    const c = Number(maxCu);
    const match = SNIPE_PRESETS.find((p) => p.maxHours === h && p.maxCu === c);
    store.snipePresetId = match ? match.id : "custom";
    return store.snipePresetId;
  }

  function applySnipePace(paceId) {
    const pace = SNIPE_PACES.find((p) => p.id === paceId);
    if (!pace) return null;
    store.snipePaceId = pace.id;
    store.snipeIntervalSec = pace.intervalSec;
    store.snipeMaxRounds = pace.maxRounds;
    return pace;
  }

  function detectMatchingPace(intervalSec) {
    const iv = Number(intervalSec);
    const match = SNIPE_PACES.find((p) => p.intervalSec === iv);
    store.snipePaceId = match ? match.id : "custom";
    return store.snipePaceId;
  }

  function beginPending(key, label = "处理中...") {
    if (store.pendingActions.has(key)) return false;
    store.pendingActions.set(key, { label, startedAt: Date.now() });
    return true;
  }

  function endPending(key) {
    store.pendingActions.delete(key);
  }

  function isPending(key) {
    return store.pendingActions.has(key);
  }

  function requestConfirm(key, meta) {
    store.confirmations.set(key, meta);
  }

  function clearConfirm(key) {
    return store.confirmations.delete(key);
  }

  function clearTransientOverlays() {
    let changed = false;
    if (store.confirmations.size > 0) {
      store.confirmations.clear();
      changed = true;
    }
    if (store.openLockEditors.size > 0) {
      store.openLockEditors.clear();
      changed = true;
    }
    return changed;
  }

  function focusTask(taskId) {
    store.activeTab = "tasks";
    store.tabManuallyChosen = true;
    store.initialTabResolved = true;
    store.taskFilter = "all";
    store.openTaskLogs.add(taskId);
    store.highlightedTaskId = taskId;
  }

  function captureUnlockUndoSnapshot(sessionName) {
    const s = (store.data?.sessions || []).find((x) => x.name === sessionName);
    if (!s || !s.lockInfo) return null;
    const li = s.lockInfo;
    return {
      sessionName,
      heartbeatIntervalSec: li.heartbeatIntervalSec || 120,
      maxHours: li.maxHours ?? 0,
      maxCu: li.maxCu ?? 0,
      reason: li.reason || "恢复锁卡保活",
      autoRegrab: Boolean(li.autoRegrab),
      autoRelay: Boolean(li.autoRelay),
      relayLeadHours: li.relayLeadHours ?? 1.5,
    };
  }

  return {
    state: store,
    receiveServerState,
    setBootError,
    setConnStatus,
    setTab,
    toggleCardInQueue,
    moveQueueItem,
    applySnipePreset,
    detectMatchingPreset,
    applySnipePace,
    detectMatchingPace,
    beginPending,
    endPending,
    isPending,
    requestConfirm,
    clearConfirm,
    clearTransientOverlays,
    focusTask,
    captureUnlockUndoSnapshot,
  };
}
