import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfigDetails } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const initialCfg = loadConfigDetails();
export const DAEMON_HOST = initialCfg.config.host || "127.0.0.1";
export const DAEMON_PORT = initialCfg.config.port;
const CONNECT_HOST = DAEMON_HOST === "0.0.0.0" || DAEMON_HOST === "::" ? "127.0.0.1" : DAEMON_HOST;
export const DAEMON_BASE = `http://${CONNECT_HOST}:${DAEMON_PORT}`;
export const DAEMON_VERSION = "1.1.0";

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: res.ok, error: text || `HTTP ${res.status}` };
    }
  } finally {
    clearTimeout(t);
  }
}

export function getLocalDaemonPath() {
  return path.join(__dirname, "daemon.mjs");
}

export function getExpectedBuildId() {
  try {
    const p = getLocalDaemonPath();
    const st = fs.statSync(p);
    return `${DAEMON_VERSION}-${Math.floor(st.mtimeMs).toString(36)}-${st.size.toString(36)}`;
  } catch {
    return null;
  }
}

export async function getDaemonHealth() {
  try {
    const j = await fetchJson(`${DAEMON_BASE}/api/health`, {}, 1500);
    return j?.ok ? j : null;
  } catch {
    return null;
  }
}

export async function isDaemonAlive() {
  return Boolean(await getDaemonHealth());
}

export async function ensureDaemon() {
  if (await isDaemonAlive()) return true;
  const daemonScript = getLocalDaemonPath();
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      COLAB_HUB_HOST: DAEMON_HOST,
      COLAB_HUB_PORT: String(DAEMON_PORT),
    },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await isDaemonAlive()) return true;
  }
  throw new Error(`无法启动 Colab GPU Hub 本地守护进程 (${DAEMON_BASE})`);
}

/**
 * Gracefully stop any running daemon (flushing state.json without losing locked cards),
 * wait for the port to release, and start the latest daemon.mjs on disk.
 */
export async function reloadDaemon() {
  const prev = await getDaemonHealth();
  if (prev) {
    let shutdownAccepted = false;
    try {
      const res = await fetchJson(
        `${DAEMON_BASE}/api/action`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "shutdown", params: {} }),
        },
        3000
      );
      shutdownAccepted = Boolean(res?.ok);
    } catch {
      shutdownAccepted = false;
    }

    if (shutdownAccepted) {
      // Wait up to 4s for graceful shutdown to flush state.json & release port
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (!(await isDaemonAlive())) break;
      }
    }

    // If legacy v1.0 daemon ignored shutdown action or is still alive, terminate its PID safely
    const still = await getDaemonHealth();
    if (still) {
      const targetPid = still.pid || prev.pid || readPidFallback();
      if (targetPid && targetPid !== process.pid) {
        try {
          process.kill(targetPid, "SIGTERM");
        } catch {
          // ignore
        }
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 200));
          if (!(await isDaemonAlive())) break;
        }
      }
    }
  }

  await ensureDaemon();
  const next = await getDaemonHealth();
  return { ok: Boolean(next), previousPid: prev?.pid || null, health: next };
}

function readPidFallback() {
  try {
    const dir = loadConfigDetails().resolvedDataDir;
    const raw = fs.readFileSync(path.join(dir, "daemon.pid"), "utf8").trim();
    const pid = Number(raw);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function callDaemon(action, params = {}, timeoutMs = 60000) {
  await ensureDaemon();
  return await fetchJson(
    `${DAEMON_BASE}/api/action`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, params }),
    },
    timeoutMs
  );
}
