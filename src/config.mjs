import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CATALOG_BY_ID } from "./catalog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

export const RESTART_REQUIRED_KEYS = ["host", "port", "dataDir", "supervisorIntervalMs"];

export const VALID_THEMES = new Set(["auto", "light", "dark"]);
export const VALID_POLL_MODES = new Set(["download", "exec", "push"]);
export const VALID_COLAB_AUTHS = new Set(["oauth2", "adc"]);

export const ENV_KEY_MAP = {
  host: "COLAB_HUB_HOST",
  port: "COLAB_HUB_PORT",
  dataDir: "COLAB_HUB_DATA_DIR",
  colabBin: "COLAB_BIN",
  colabAuth: "COLAB_HUB_COLAB_AUTH",
  pluginDir: "COLAB_HUB_PLUGIN_DIR",
  sourceAi: "COLAB_HUB_SOURCE_AI",
  theme: "COLAB_HUB_THEME",
  supervisorIntervalMs: "COLAB_HUB_SUPERVISOR_MS",
  defaultQueue: "COLAB_HUB_DEFAULT_QUEUE",
  defaultSessionPrefix: "COLAB_HUB_SESSION_PREFIX",
  "sniper.intervalSec": "COLAB_HUB_SNIPE_INTERVAL_SEC",
  "sniper.maxRounds": "COLAB_HUB_SNIPE_MAX_ROUNDS",
  "sniper.autoLock": "COLAB_HUB_AUTO_LOCK",
  "sniper.lockMaxHours": "COLAB_HUB_DEFAULT_MAX_HOURS",
  "sniper.lockMaxCu": "COLAB_HUB_DEFAULT_MAX_CU",
  "lock.heartbeatIntervalSec": "COLAB_HUB_HEARTBEAT_SEC",
  "lock.autoRegrab": "COLAB_HUB_AUTO_REGRAB",
  "lock.autoRelay": "COLAB_HUB_AUTO_RELAY",
  "lock.relayLeadHours": "COLAB_HUB_RELAY_LEAD_HOURS",
  "tasks.defaultWorkdir": "COLAB_HUB_DEFAULT_WORKDIR",
  "tasks.defaultPollMode": "COLAB_HUB_DEFAULT_POLL_MODE",
  "notifications.desktop": "COLAB_HUB_DESKTOP_NOTIFY",
};

export function getDefaultConfig() {
  return {
    host: "127.0.0.1",
    port: 47920,
    dataDir: "",
    colabBin: "",
    colabAuth: "oauth2",
    pluginDir: "",
    sourceAi: "Antigravity",
    theme: "auto",
    supervisorIntervalMs: 30000,
    defaultQueue: ["G4", "H100", "A100_HM"],
    defaultSessionPrefix: "gpu-hub",
    sniper: {
      intervalSec: 25,
      maxRounds: 30,
      autoLock: true,
      lockMaxHours: 8,
      lockMaxCu: 120,
    },
    lock: {
      heartbeatIntervalSec: 120,
      autoRegrab: false,
      autoRelay: false,
      relayLeadHours: 1.5,
    },
    tasks: {
      defaultWorkdir: "/content",
      defaultPollMode: "download",
    },
    notifications: {
      desktop: true,
    },
  };
}

export function getDefaultDataDir() {
  return path.join(os.homedir(), ".colab-gpu-hub");
}

export function getDefaultPluginDir() {
  return path.join(os.homedir(), ".gemini", "config", "plugins", "colab-gpu-hub");
}

export function expandUserPath(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function parseDotEnv(content = "") {
  const out = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf("=");
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = cleaned.slice(eq + 1).trim();
    if (
      (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

function readDotEnvMap(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    return parseDotEnv(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseBool(val, fallback) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (["1", "true", "yes", "on", "y"].includes(s)) return true;
    if (["0", "false", "no", "off", "n"].includes(s)) return false;
  }
  return fallback;
}

function clampNum(val, min, max, fallback, { roundInt = false, roundDec = null } = {}) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  let v = Math.max(min, Math.min(max, n));
  if (roundInt) v = Math.round(v);
  else if (typeof roundDec === "number") {
    const f = 10 ** roundDec;
    v = Math.round(v * f) / f;
  }
  return v;
}

function normalizeQueue(val, fallback) {
  const arr = Array.isArray(val)
    ? val
    : typeof val === "string"
      ? val.split(",")
      : null;
  if (!arr) return [...fallback];
  const valid = [...new Set(
    arr
      .map((x) => String(x || "").toUpperCase().trim())
      .filter((id) => Boolean(CATALOG_BY_ID[id]))
  )];
  return valid.length ? valid : [...fallback];
}

function sanitizePrefix(val, fallback = "gpu-hub") {
  const cleaned = String(val || "")
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

function deepMergeConfig(base, patch) {
  const out = structuredClone(base);
  if (!patch || typeof patch !== "object") return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (
      v && typeof v === "object" && !Array.isArray(v) &&
      out[k] && typeof out[k] === "object" && !Array.isArray(out[k])
    ) {
      out[k] = deepMergeConfig(out[k], v);
    } else {
      out[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  return out;
}

export function normalizeConfig(raw = {}) {
  const def = getDefaultConfig();
  const merged = deepMergeConfig(def, raw);

  const hostRaw = String(merged.host || "").trim();
  const host = /^[A-Za-z0-9.:_-]+$/.test(hostRaw) ? hostRaw : def.host;
  const themeRaw = String(merged.theme || "").trim().toLowerCase();
  const pollRaw = String(merged.tasks?.defaultPollMode || "").trim().toLowerCase();
  const authRaw = String(merged.colabAuth || "").trim().toLowerCase();
  const workdirRaw = String(merged.tasks?.defaultWorkdir || "").trim();

  return {
    host,
    port: clampNum(merged.port, 1024, 65535, def.port, { roundInt: true }),
    dataDir: String(merged.dataDir || "").trim(),
    colabBin: String(merged.colabBin || "").trim(),
    colabAuth: VALID_COLAB_AUTHS.has(authRaw) ? authRaw : def.colabAuth,
    pluginDir: String(merged.pluginDir || "").trim(),
    sourceAi: String(merged.sourceAi || "").trim().slice(0, 48) || def.sourceAi,
    theme: VALID_THEMES.has(themeRaw) ? themeRaw : def.theme,
    supervisorIntervalMs: clampNum(merged.supervisorIntervalMs, 2000, 300000, def.supervisorIntervalMs, { roundInt: true }),
    defaultQueue: normalizeQueue(merged.defaultQueue, def.defaultQueue),
    defaultSessionPrefix: sanitizePrefix(merged.defaultSessionPrefix, def.defaultSessionPrefix),
    sniper: {
      intervalSec: clampNum(merged.sniper?.intervalSec, 5, 600, def.sniper.intervalSec, { roundInt: true }),
      maxRounds: clampNum(merged.sniper?.maxRounds, 1, 500, def.sniper.maxRounds, { roundInt: true }),
      autoLock: parseBool(merged.sniper?.autoLock, def.sniper.autoLock),
      lockMaxHours: clampNum(merged.sniper?.lockMaxHours, 0, 72, def.sniper.lockMaxHours, { roundDec: 1 }),
      lockMaxCu: clampNum(merged.sniper?.lockMaxCu, 0, 5000, def.sniper.lockMaxCu, { roundInt: true }),
    },
    lock: {
      heartbeatIntervalSec: clampNum(merged.lock?.heartbeatIntervalSec, 30, 3600, def.lock.heartbeatIntervalSec, { roundInt: true }),
      autoRegrab: parseBool(merged.lock?.autoRegrab, def.lock.autoRegrab),
      autoRelay: parseBool(merged.lock?.autoRelay, def.lock.autoRelay),
      relayLeadHours: clampNum(merged.lock?.relayLeadHours, 0.5, 6, def.lock.relayLeadHours, { roundDec: 1 }),
    },
    tasks: {
      defaultWorkdir: workdirRaw || def.tasks.defaultWorkdir,
      defaultPollMode: VALID_POLL_MODES.has(pollRaw) ? pollRaw : def.tasks.defaultPollMode,
    },
    notifications: {
      desktop: parseBool(merged.notifications?.desktop, def.notifications.desktop),
    },
  };
}

function buildEffectiveEnv(env, projectRoot, dataDirHint, skipDotEnv) {
  const noDotEnv = skipDotEnv || env.COLAB_HUB_NO_DOTENV === "1";
  if (noDotEnv) return { ...env };
  const repoEnv = readDotEnvMap(path.join(projectRoot, ".env"));
  const dataEnv = dataDirHint ? readDotEnvMap(path.join(dataDirHint, ".env")) : {};
  const combined = { ...repoEnv, ...dataEnv };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) combined[k] = v;
  }
  return combined;
}

export function loadConfigDetails({ projectRoot = DEFAULT_PROJECT_ROOT, env = process.env, skipDotEnv = false } = {}) {
  const pass1Env = buildEffectiveEnv(env, projectRoot, null, skipDotEnv);
  const repoConfigPath = path.join(projectRoot, "config.json");
  const repoFileRaw = !pass1Env.COLAB_HUB_DATA_DIR ? readJsonSafe(repoConfigPath) : null;

  const dataDirRaw = pass1Env.COLAB_HUB_DATA_DIR || repoFileRaw?.dataDir || "";
  const resolvedDataDir = dataDirRaw ? path.resolve(expandUserPath(dataDirRaw)) : getDefaultDataDir();

  const effEnv = buildEffectiveEnv(env, projectRoot, resolvedDataDir, skipDotEnv);
  const explicitConfigPath = effEnv.COLAB_HUB_CONFIG ? path.resolve(expandUserPath(effEnv.COLAB_HUB_CONFIG)) : null;
  const userConfigPath = explicitConfigPath || path.join(resolvedDataDir, "config.json");

  let loadedFromPath = userConfigPath;
  let fileRaw = readJsonSafe(userConfigPath);
  let fileExists = Boolean(fileRaw);

  if (!fileRaw && !explicitConfigPath && !effEnv.COLAB_HUB_DATA_DIR && repoFileRaw) {
    fileRaw = repoFileRaw;
    loadedFromPath = repoConfigPath;
    fileExists = true;
  }

  const fileConfig = normalizeConfig(fileRaw || {});
  const envPatch = {};
  const envOverrides = [];

  const applyEnv = (dotPath, envKey, assign) => {
    const val = effEnv[envKey];
    if (val !== undefined && String(val).trim() !== "") {
      assign(val);
      envOverrides.push({ key: dotPath, envVar: envKey });
    }
  };

  applyEnv("host", "COLAB_HUB_HOST", (v) => { envPatch.host = v; });
  applyEnv("port", "COLAB_HUB_PORT", (v) => { envPatch.port = Number(v); });
  applyEnv("dataDir", "COLAB_HUB_DATA_DIR", (v) => { envPatch.dataDir = v; });
  applyEnv("colabBin", "COLAB_BIN", (v) => { envPatch.colabBin = v; });
  applyEnv("colabAuth", "COLAB_HUB_COLAB_AUTH", (v) => { envPatch.colabAuth = v; });
  applyEnv("pluginDir", "COLAB_HUB_PLUGIN_DIR", (v) => { envPatch.pluginDir = v; });
  applyEnv("sourceAi", "COLAB_HUB_SOURCE_AI", (v) => { envPatch.sourceAi = v; });
  applyEnv("theme", "COLAB_HUB_THEME", (v) => { envPatch.theme = v; });
  applyEnv("supervisorIntervalMs", "COLAB_HUB_SUPERVISOR_MS", (v) => { envPatch.supervisorIntervalMs = Number(v); });
  applyEnv("defaultQueue", "COLAB_HUB_DEFAULT_QUEUE", (v) => { envPatch.defaultQueue = v; });
  applyEnv("defaultSessionPrefix", "COLAB_HUB_SESSION_PREFIX", (v) => { envPatch.defaultSessionPrefix = v; });

  envPatch.sniper = {};
  applyEnv("sniper.intervalSec", "COLAB_HUB_SNIPE_INTERVAL_SEC", (v) => { envPatch.sniper.intervalSec = Number(v); });
  applyEnv("sniper.maxRounds", "COLAB_HUB_SNIPE_MAX_ROUNDS", (v) => { envPatch.sniper.maxRounds = Number(v); });
  applyEnv("sniper.autoLock", "COLAB_HUB_AUTO_LOCK", (v) => { envPatch.sniper.autoLock = v; });
  applyEnv("sniper.lockMaxHours", "COLAB_HUB_DEFAULT_MAX_HOURS", (v) => { envPatch.sniper.lockMaxHours = Number(v); });
  applyEnv("sniper.lockMaxCu", "COLAB_HUB_DEFAULT_MAX_CU", (v) => { envPatch.sniper.lockMaxCu = Number(v); });

  envPatch.lock = {};
  applyEnv("lock.heartbeatIntervalSec", "COLAB_HUB_HEARTBEAT_SEC", (v) => { envPatch.lock.heartbeatIntervalSec = Number(v); });
  applyEnv("lock.autoRegrab", "COLAB_HUB_AUTO_REGRAB", (v) => { envPatch.lock.autoRegrab = v; });
  applyEnv("lock.autoRelay", "COLAB_HUB_AUTO_RELAY", (v) => { envPatch.lock.autoRelay = v; });
  applyEnv("lock.relayLeadHours", "COLAB_HUB_RELAY_LEAD_HOURS", (v) => { envPatch.lock.relayLeadHours = Number(v); });

  envPatch.tasks = {};
  applyEnv("tasks.defaultWorkdir", "COLAB_HUB_DEFAULT_WORKDIR", (v) => { envPatch.tasks.defaultWorkdir = v; });
  applyEnv("tasks.defaultPollMode", "COLAB_HUB_DEFAULT_POLL_MODE", (v) => { envPatch.tasks.defaultPollMode = v; });

  envPatch.notifications = {};
  if (effEnv.COLAB_HUB_DISABLE_NOTIFY === "1" || String(effEnv.COLAB_HUB_DISABLE_NOTIFY || "").toLowerCase() === "true") {
    envPatch.notifications.desktop = false;
    envOverrides.push({ key: "notifications.desktop", envVar: "COLAB_HUB_DISABLE_NOTIFY" });
  } else {
    applyEnv("notifications.desktop", "COLAB_HUB_DESKTOP_NOTIFY", (v) => { envPatch.notifications.desktop = v; });
  }

  const config = normalizeConfig(deepMergeConfig(fileConfig, envPatch));
  const finalDataDir = config.dataDir ? path.resolve(expandUserPath(config.dataDir)) : getDefaultDataDir();
  const resolvedPluginDir = config.pluginDir ? path.resolve(expandUserPath(config.pluginDir)) : getDefaultPluginDir();

  return {
    config,
    fileConfig,
    configPath: userConfigPath,
    loadedFromPath,
    resolvedDataDir: finalDataDir,
    resolvedPluginDir,
    envOverrides,
    fileExists,
  };
}

export function loadConfig(opts = {}) {
  return loadConfigDetails(opts).config;
}

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${filePath}.${process.pid}.tmp`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.writeFileSync(tmp, payload, "utf8");
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (attempt < 3 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
        const end = Date.now() + 30 * (attempt + 1);
        while (Date.now() < end) { /* wait */ }
        continue;
      }
      fs.writeFileSync(filePath, payload, "utf8");
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return;
    }
  }
}

export function diffRestartFields(beforeCfg, afterCfg) {
  if (!beforeCfg || !afterCfg) return [];
  const changed = [];
  for (const key of RESTART_REQUIRED_KEYS) {
    if (String(beforeCfg[key] ?? "") !== String(afterCfg[key] ?? "")) {
      changed.push(key);
    }
  }
  return changed;
}

export function saveConfig(patch = {}, opts = {}) {
  const before = loadConfigDetails(opts);
  const merged = normalizeConfig(deepMergeConfig(before.fileConfig, patch));
  const targetPath = opts.targetPath || before.configPath;
  writeAtomicJson(targetPath, merged);
  const after = loadConfigDetails(opts);
  const restartFields = diffRestartFields(before.fileConfig, merged);
  return {
    ...after,
    savedConfig: merged,
    restartRequired: restartFields.length > 0,
    restartFields,
  };
}

export function resetConfig(opts = {}) {
  const before = loadConfigDetails(opts);
  const def = getDefaultConfig();
  const targetPath = opts.targetPath || before.configPath;
  writeAtomicJson(targetPath, def);
  const after = loadConfigDetails(opts);
  const restartFields = diffRestartFields(before.fileConfig, def);
  return {
    ...after,
    savedConfig: def,
    restartRequired: restartFields.length > 0,
    restartFields,
  };
}

const VALID_DOT_KEYS = new Set(Object.keys(ENV_KEY_MAP));

export function setConfigValueByPath(dotPath, rawValue, opts = {}) {
  const key = String(dotPath || "").trim();
  if (!VALID_DOT_KEYS.has(key)) {
    throw new Error(`不支持的配置项 '${key}'，可用项：${[...VALID_DOT_KEYS].join(", ")}`);
  }
  const patch = {};
  const parts = key.split(".");
  let parsed = rawValue;
  if (key === "defaultQueue") {
    parsed = typeof rawValue === "string"
      ? rawValue.split(",").map((s) => s.trim()).filter(Boolean)
      : rawValue;
  } else if (["sniper.autoLock", "lock.autoRegrab", "lock.autoRelay", "notifications.desktop"].includes(key)) {
    parsed = parseBool(rawValue, false);
  } else if (
    ["port", "supervisorIntervalMs", "sniper.intervalSec", "sniper.maxRounds", "sniper.lockMaxHours", "sniper.lockMaxCu", "lock.heartbeatIntervalSec", "lock.relayLeadHours"].includes(key)
  ) {
    const n = Number(rawValue);
    if (!Number.isFinite(n)) throw new Error(`配置项 '${key}' 需要有效数字，收到 '${rawValue}'`);
    parsed = n;
  } else {
    parsed = String(rawValue ?? "");
  }

  if (parts.length === 1) {
    patch[parts[0]] = parsed;
  } else {
    patch[parts[0]] = { [parts[1]]: parsed };
  }
  return saveConfig(patch, opts);
}

export function formatDotEnvFromConfig(cfg) {
  const c = normalizeConfig(cfg);
  return [
    "# Generated by Colab GPU Hub setup",
    `COLAB_HUB_HOST=${c.host}`,
    `COLAB_HUB_PORT=${c.port}`,
    c.dataDir ? `COLAB_HUB_DATA_DIR=${c.dataDir}` : "# COLAB_HUB_DATA_DIR=",
    c.colabBin ? `COLAB_BIN=${c.colabBin}` : "# COLAB_BIN=",
    `COLAB_HUB_COLAB_AUTH=${c.colabAuth}`,
    c.pluginDir ? `COLAB_HUB_PLUGIN_DIR=${c.pluginDir}` : "# COLAB_HUB_PLUGIN_DIR=",
    `COLAB_HUB_SOURCE_AI=${c.sourceAi}`,
    `COLAB_HUB_THEME=${c.theme}`,
    `COLAB_HUB_SUPERVISOR_MS=${c.supervisorIntervalMs}`,
    `COLAB_HUB_DEFAULT_QUEUE=${c.defaultQueue.join(",")}`,
    `COLAB_HUB_SESSION_PREFIX=${c.defaultSessionPrefix}`,
    `COLAB_HUB_SNIPE_INTERVAL_SEC=${c.sniper.intervalSec}`,
    `COLAB_HUB_SNIPE_MAX_ROUNDS=${c.sniper.maxRounds}`,
    `COLAB_HUB_AUTO_LOCK=${c.sniper.autoLock}`,
    `COLAB_HUB_DEFAULT_MAX_HOURS=${c.sniper.lockMaxHours}`,
    `COLAB_HUB_DEFAULT_MAX_CU=${c.sniper.lockMaxCu}`,
    `COLAB_HUB_HEARTBEAT_SEC=${c.lock.heartbeatIntervalSec}`,
    `COLAB_HUB_AUTO_REGRAB=${c.lock.autoRegrab}`,
    `COLAB_HUB_AUTO_RELAY=${c.lock.autoRelay}`,
    `COLAB_HUB_RELAY_LEAD_HOURS=${c.lock.relayLeadHours}`,
    `COLAB_HUB_DEFAULT_WORKDIR=${c.tasks.defaultWorkdir}`,
    `COLAB_HUB_DEFAULT_POLL_MODE=${c.tasks.defaultPollMode}`,
    `COLAB_HUB_DESKTOP_NOTIFY=${c.notifications.desktop}`,
    "",
  ].join("\n");
}
