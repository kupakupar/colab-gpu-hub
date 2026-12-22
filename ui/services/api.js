import { normalizeErrorMessage } from "../lib/copy.js";

const ACTION_TIMEOUTS = {
  get_state: 12000,
  refresh: 45000,
  probe_session: 45000,
  stop_session: 60000,
  dispatch_task: 45000,
  poll_task: 35000,
  reload_daemon: 20000,
  auth_status: 20000,
  auth_logout: 25000,
  auth_start_login: 35000,
  auth_submit_code: 55000,
  default: 25000,
};

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error("AbortError: request timed out");
      err.name = "AbortError";
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createApiClient({ isMcp = false, getMcpApp = () => null, fetchImpl = globalThis.fetch } = {}) {
  async function callAction(action, params = {}, { timeoutMs } = {}) {
    const ms = timeoutMs ?? ACTION_TIMEOUTS[action] ?? ACTION_TIMEOUTS.default;
    try {
      const mcpApp = isMcp ? getMcpApp() : null;
      if (isMcp && mcpApp) {
        const res = await withTimeout(
          mcpApp.callServerTool({
            name: "app_action",
            arguments: { action, params },
          }),
          ms
        );
        if (res?.structuredContent) return res.structuredContent;
        const txt = res?.content?.[0]?.text;
        if (txt) {
          try {
            return JSON.parse(txt);
          } catch {
            return { ok: false, error: normalizeErrorMessage(txt) };
          }
        }
        return { ok: false, error: "后台返回了空响应，请稍后重试" };
      }

      if (action === "reload_daemon") {
        return {
          ok: false,
          unsupportedInWeb: true,
          error: "独立网页版无法直接重启自身进程，请在终端运行 colab-hub reload",
        };
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      try {
        const resp = await fetchImpl("/api/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, params }),
          signal: ctrl.signal,
        });
        const text = await resp.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          return {
            ok: false,
            status: resp.status,
            error: normalizeErrorMessage(text || `HTTP ${resp.status}`),
          };
        }
        if (!resp.ok && data.ok !== false) {
          return {
            ...data,
            ok: false,
            status: resp.status,
            error: normalizeErrorMessage(data.error || `HTTP ${resp.status}`),
          };
        }
        if (data.ok === false && data.error) {
          data = { ...data, error: normalizeErrorMessage(data.error) };
        }
        return data;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        networkError: true,
        error: normalizeErrorMessage(err),
      };
    }
  }

  async function waitForDaemonRecovery({ maxWaitMs = 12000, intervalMs = 600 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const res = await callAction("get_state", {}, { timeoutMs: 4000 });
      if (res?.ok && res?.state) {
        return res;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return { ok: false, error: "守护进程重启超时，请稍后点击重试连接" };
  }

  return {
    canHotReloadDaemon: () => Boolean(isMcp),
    callAction,
    waitForDaemonRecovery,
  };
}
