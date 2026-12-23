import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expandUserPath, loadConfig } from "./config.mjs";

export function detectColabBin() {
  const explicitEnv = expandUserPath(process.env.COLAB_BIN);
  if (explicitEnv && fs.existsSync(explicitEnv)) {
    return { found: true, path: explicitEnv, source: "env" };
  }
  const cfgBin = expandUserPath(loadConfig().colabBin);
  if (cfgBin && fs.existsSync(cfgBin)) {
    return { found: true, path: cfgBin, source: "config" };
  }
  const home = os.homedir();
  const candidates = process.platform === "win32"
    ? [
        path.join(home, ".local", "bin", "colab.exe"),
        ...["Python314", "Python313", "Python312", "Python311", "Python310"].flatMap((py) => [
          path.join(home, "AppData", "Roaming", "Python", py, "Scripts", "colab.exe"),
          path.join(home, "AppData", "Local", "Programs", "Python", py, "Scripts", "colab.exe"),
        ]),
      ]
    : [
        path.join(home, ".local", "bin", "colab"),
        "/opt/homebrew/bin/colab",
        "/usr/local/bin/colab",
        "/usr/bin/colab",
      ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return { found: true, path: p, source: "auto" };
  }
  const pathDirs = (process.env.PATH || process.env.Path || "")
    .split(process.platform === "win32" ? ";" : ":")
    .filter(Boolean);
  const exeNames = process.platform === "win32" ? ["colab.exe", "colab.cmd", "colab.bat"] : ["colab"];
  for (const dir of pathDirs) {
    for (const exe of exeNames) {
      const full = path.join(dir, exe);
      if (fs.existsSync(full)) return { found: true, path: full, source: "PATH" };
    }
  }
  return { found: false, path: process.platform === "win32" ? "colab.exe" : "colab", source: "fallback" };
}

export function resolveColabBin() {
  return detectColabBin().path;
}

function buildExecEnv(extraEnv = null) {
  const home = os.homedir();
  const localBin = path.join(home, ".local", "bin");
  const curPath = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const nextPath = curPath.includes(localBin) ? curPath : `${localBin}${sep}${curPath}`;
  return {
    ...process.env,
    PATH: nextPath,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    NO_COLOR: "1",
    TERM: "dumb",
    ...(extraEnv || {}),
  };
}

export function stripAnsi(str = "") {
  return String(str).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
}

export function isTransientError(raw = "") {
  const text = stripAnsi(raw);
  return /Connection was lost|Connection is already closed|violation of protocol|SSLEOFError|EOF occurred|10054|10053|ConnectionResetError|RemoteDisconnected|Read timed out|timed out|connection without response|broken pipe|ECONNRESET|ETIMEDOUT/i.test(text);
}

/**
 * Compress noisy Python/Rich tracebacks into a single readable summary line (<= maxLen chars).
 */
export function summarizeError(raw = "", maxLen = 220) {
  const clean = stripAnsi(raw);
  if (!clean.trim()) return "未知错误";

  const lines = clean
    .split("\n")
    .map((l) => l.replace(/[┌┐└┘│─┬┴├┤┼╰╯╭╮═║]+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // Prefer the last concrete exception or error line
  const excRe = /^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning)|HTTP\s+\d+|SPAWN_ERROR|Error:|Failed:)/i;
  let picked = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i];
    if (/^Traceback\s*\(most recent call last\)/i.test(ln)) continue;
    if (excRe.test(ln)) {
      picked = ln;
      break;
    }
  }
  if (!picked) {
    // Otherwise pick the last meaningful non-stack-path line
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i];
      if (/^[A-Za-z]:\\|^\//.test(ln) && /site-packages|colab_cli/i.test(ln)) continue;
      if (/^\d+\s+/.test(ln)) continue;
      picked = ln;
      break;
    }
  }
  const out = (picked || lines[lines.length - 1] || "未知错误").replace(/\s+/g, " ").trim();
  if (out.length <= maxLen) return out;
  return `${out.slice(0, Math.max(16, maxLen - 3))}...`;
}

export function runColab(args, { stdin = null, timeoutMs = 60000, signal = null, extraEnv = null } = {}) {
  const bin = resolveColabBin();
  const authMode = loadConfig().colabAuth;
  const fullArgs = authMode === "adc" && !args.some((a) => a === "--auth" || a.startsWith("--auth="))
    ? ["--auth", "adc", ...args]
    : args;
  const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const spawnBin = isBatch ? (process.env.ComSpec || "cmd.exe") : bin;
  const spawnArgs = isBatch ? ["/d", "/s", "/c", bin, ...fullArgs] : fullArgs;

  return new Promise((resolve) => {
    const child = spawn(spawnBin, spawnArgs, {
      env: buildExecEnv(extraEnv),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let aborted = false;
    let timedOut = false;

    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        ok: code === 0 && !aborted && !timedOut,
        code: code ?? -1,
        stdout: stripAnsi(stdout),
        stderr: stripAnsi(stderr),
        aborted,
        timedOut,
      });
    };

    const killTree = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killTree();
        }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      stderr += `\nSPAWN_ERROR: ${err.message}`;
      done(-1);
    });
    child.on("close", (code) => done(code));

    if (stdin !== null && stdin !== undefined) {
      try {
        child.stdin.write(stdin, "utf8");
      } catch {
        // ignore
      }
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  });
}

export function parseUsage(text) {
  const clean = stripAnsi(text);
  const balM = clean.match(/Current balance:\s*([0-9.]+)\s*compute units/i);
  const rateM = clean.match(/Usage rate:\s*([0-9.]+)\s*\/\s*hr/i);
  const actM = clean.match(/Active assignments:\s*(\d+)/i);
  return {
    balance: balM ? Number(balM[1]) : null,
    ratePerHr: rateM ? Number(rateM[1]) : null,
    activeAssignments: actM ? Number(actM[1]) : null,
    raw: clean.trim(),
  };
}

export function parseSessions(text) {
  const clean = stripAnsi(text);
  if (/No active sessions/i.test(clean)) return [];
  const sessions = [];
  const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    // Format: [gpu-hub-1] gpu-g4-s-... | Hardware: G4 | Shape: Standard | Variant: GPU | Status: IDLE
    const m = line.match(/^\[([^\]]+)\]\s+(\S+)\s*\|\s*(.+)$/);
    if (m) {
      const name = m[1].trim();
      const endpoint = m[2].trim();
      const rest = m[3];
      const kv = {};
      for (const seg of rest.split("|")) {
        const idx = seg.indexOf(":");
        if (idx > 0) {
          kv[seg.slice(0, idx).trim().toLowerCase()] = seg.slice(idx + 1).trim();
        }
      }
      sessions.push({
        name,
        endpoint,
        hardware: kv.hardware || kv.accelerator || "UNKNOWN",
        shape: kv.shape || "Standard",
        variant: kv.variant || "GPU",
        status: kv.status || "ACTIVE",
        active: true,
      });
      continue;
    }
    // Alternate colab sessions list format
    const m2 = line.match(/^([A-Za-z0-9_.-]+)\s+\(([^,)]+)(?:,\s*([^)]+))?\)\s*[-|]\s*(.+)$/);
    if (m2) {
      sessions.push({
        name: m2[1].trim(),
        endpoint: "",
        hardware: m2[2].trim(),
        shape: (m2[3] || "Standard").trim(),
        variant: /tpu/i.test(m2[2]) ? "TPU" : "GPU",
        status: m2[4].trim(),
        active: true,
      });
      continue;
    }
    // Box/table row from Rich tables: │ name │ endpoint │ hardware │ ...
    if (line.startsWith("│") || line.startsWith("|")) {
      const cols = line.split(/[│|]/).map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 3 && !/^name$/i.test(cols[0]) && !/^[-─]+$/.test(cols[0])) {
        const hwCol = cols.find((c) => /^(G4|H100|A100|L4|T4|V5E1|V6E1|CPU)$/i.test(c)) || cols[2];
        sessions.push({
          name: cols[0],
          endpoint: cols[1] || "",
          hardware: hwCol || "UNKNOWN",
          shape: cols.find((c) => /standard|high/i.test(c)) || "Standard",
          variant: /tpu|v5e|v6e/i.test(hwCol) ? "TPU" : "GPU",
          status: cols[cols.length - 1] || "ACTIVE",
          active: true,
        });
      }
    }
  }
  return sessions;
}

export function isAuthRequiredOutput(raw = "") {
  const text = stripAnsi(raw);
  return /To authorize colab-cli|Enter the authorization code|No valid default credentials|not authenticated|EOFError:\s*EOF when reading a line|invalid_grant|invalid_token|HTTP\s+401|HTTP\s+403/i.test(text);
}

export function extractOAuthUrl(raw = "") {
  const text = stripAnsi(raw);
  const m = text.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s"'<>]+/i);
  return m ? m[0].trim() : null;
}

export function parseWhoami(text = "") {
  const clean = stripAnsi(text);
  const provM = clean.match(/Auth provider:\s*(\S+)/i);
  const emailM = clean.match(/Email:\s*(.+)/i);
  const expM = clean.match(/Expires in:\s*(\S+)/i);
  const rawEmail = emailM ? emailM[1].trim() : "";
  const email = rawEmail && !rawEmail.startsWith("<") ? rawEmail : null;
  return {
    provider: provM ? provM[1].trim().toLowerCase() : null,
    email,
    expiresIn: expM ? expM[1].trim() : null,
    raw: clean.trim(),
  };
}

export async function getAuthWhoami() {
  const detected = detectColabBin();
  if (!detected.found) {
    return {
      ok: false,
      cliMissing: true,
      authenticated: false,
      authRequired: true,
      provider: loadConfig().colabAuth || "oauth2",
      email: null,
      expiresIn: null,
      error: "未检测到 google-colab-cli，请先运行 setup 脚本或 `uv tool install google-colab-cli` 安装",
    };
  }
  const res = await runColab(["whoami"], { timeoutMs: 15000 });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const parsed = parseWhoami(combined);
  if (res.ok && (parsed.email || parsed.provider)) {
    return {
      ok: true,
      cliMissing: false,
      authenticated: true,
      authRequired: false,
      provider: parsed.provider || loadConfig().colabAuth || "oauth2",
      email: parsed.email,
      expiresIn: parsed.expiresIn,
      error: null,
    };
  }
  const authReq = isAuthRequiredOutput(combined);
  return {
    ok: false,
    cliMissing: false,
    authenticated: false,
    authRequired: authReq,
    provider: loadConfig().colabAuth || "oauth2",
    email: null,
    expiresIn: null,
    error: authReq ? "当前尚未登录 Google Colab 账号" : summarizeError(combined),
  };
}

export async function logoutColab() {
  const res = await runColab(["logout"], { timeoutMs: 20000 });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.ok) {
    return {
      ok: true,
      message: /Already logged out/i.test(combined) ? "当前本机已是未登录状态" : "已清除本机 Google Colab 登录凭证",
      raw: summarizeError(combined),
    };
  }
  return {
    ok: false,
    error: summarizeError(combined || "退出登录失败"),
  };
}

/**
 * Launch an interactive `colab usage` process keeping stdin open so the user can
 * complete Google's remote copy-paste OAuth2 flow visually from the Web/MCP UI.
 * PKCE state & OS keyring writes remain 100% inside the official `colab` CLI.
 */
export function startInteractiveOAuthLogin({ startupTimeoutMs = 20000, sessionTtlMs = 600000 } = {}) {
  const detected = detectColabBin();
  if (!detected.found) {
    return Promise.resolve({
      ok: false,
      error: "未检测到 google-colab-cli，请先安装后再进行可视化登录",
    });
  }

  const bin = detected.path;
  const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const spawnBin = isBatch ? (process.env.ComSpec || "cmd.exe") : bin;
  const spawnArgs = isBatch ? ["/d", "/s", "/c", bin, "usage"] : ["usage"];

  return new Promise((resolve) => {
    const child = spawn(spawnBin, spawnArgs, {
      env: buildExecEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let exited = false;
    let exitCode = null;
    const exitWaiters = [];

    const killTree = () => {
      if (exited) return;
      try {
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    };

    const ttlTimer = setTimeout(() => {
      killTree();
    }, sessionTtlMs);
    if (typeof ttlTimer.unref === "function") ttlTimer.unref();

    const finishStartup = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      if (!result.ok || result.status !== "awaiting_code") {
        clearTimeout(ttlTimer);
      }
      resolve(result);
    };

    const startupTimer = setTimeout(() => {
      killTree();
      finishStartup({
        ok: false,
        error: "获取 Google 授权链接超时，请检查本机网络或代理连接后重试",
      });
    }, startupTimeoutMs);

    const checkForUrl = () => {
      if (settled) return;
      const combined = `${stdout}\n${stderr}`;
      const authUrl = extractOAuthUrl(combined);
      if (authUrl) {
        const cancel = () => {
          clearTimeout(ttlTimer);
          killTree();
        };
        const submitCode = (rawCode, submitTimeoutMs = 45000) => {
          const cleanCode = String(rawCode || "").trim().replace(/[\r\n]+/g, "");
          if (!cleanCode) {
            return Promise.resolve({ ok: false, error: "授权码不能为空" });
          }
          if (exited) {
            return Promise.resolve({ ok: false, error: "授权会话已结束或过期，请重新生成授权链接" });
          }
          return new Promise((resSubmit) => {
            const subTimer = setTimeout(() => {
              killTree();
              resSubmit({ ok: false, error: "提交授权码超时，请检查网络代理后重新获取授权链接" });
            }, submitTimeoutMs);

            const onExit = (code) => {
              clearTimeout(subTimer);
              clearTimeout(ttlTimer);
              const outAll = stripAnsi(`${stdout}\n${stderr}`);
              if (code === 0) {
                resSubmit({
                  ok: true,
                  usage: parseUsage(outAll),
                  raw: summarizeError(outAll),
                });
              } else {
                const detail = summarizeError(stderr || stdout);
                const badCode = /invalid_grant|malformed|bad request|unauthorized|400/i.test(outAll);
                resSubmit({
                  ok: false,
                  error: badCode
                    ? "授权码无效或已过期，请点击「重新获取授权链接」后再次粘贴最新授权码"
                    : `登录验证失败：${detail}`,
                });
              }
            };
            exitWaiters.push(onExit);
            try {
              child.stdin.write(`${cleanCode}\n`, "utf8");
              child.stdin.end();
            } catch (err) {
              clearTimeout(subTimer);
              killTree();
              resSubmit({ ok: false, error: `写入授权码失败：${err.message}` });
            }
          });
        };

        finishStartup({
          ok: true,
          status: "awaiting_code",
          authUrl,
          expiresAt: new Date(Date.now() + sessionTtlMs).toISOString(),
          submitCode,
          cancel,
          isAlive: () => !exited,
        });
      }
    };

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      checkForUrl();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      checkForUrl();
    });
    child.on("error", (err) => {
      stderr += `\nSPAWN_ERROR: ${err.message}`;
      exited = true;
      exitCode = -1;
      clearTimeout(ttlTimer);
      finishStartup({ ok: false, error: `启动 colab 失败：${err.message}` });
      while (exitWaiters.length) exitWaiters.shift()(-1);
    });
    child.on("close", (code) => {
      exited = true;
      exitCode = code ?? -1;
      clearTimeout(ttlTimer);
      const combined = `${stdout}\n${stderr}`;
      if (!settled) {
        const usage = parseUsage(combined);
        if (code === 0 && usage.balance !== null) {
          finishStartup({
            ok: true,
            status: "already_authenticated",
            usage,
          });
        } else {
          finishStartup({
            ok: false,
            error: summarizeError(combined || `colab 退出 (code=${exitCode})`),
          });
        }
      }
      while (exitWaiters.length) exitWaiters.shift()(exitCode);
    });
  });
}

export async function getUsage() {
  const res = await runColab(["usage"], { timeoutMs: 30000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const parsed = parseUsage(combined);
  const authRequired = !res.ok && isAuthRequiredOutput(combined);
  return {
    ok: res.ok && parsed.balance !== null,
    ...parsed,
    authRequired,
    error: res.ok
      ? null
      : (authRequired ? "尚未登录 Google Colab 账号，请在界面中点击「登录 Google 账号」完成授权" : summarizeError(res.stderr || res.stdout)),
  };
}

export async function listSessions() {
  const res = await runColab(["sessions"], { timeoutMs: 30000 });
  if (!res.ok) {
    return { ok: false, sessions: [], raw: summarizeError(`${res.stdout}\n${res.stderr}`) };
  }
  const sessions = parseSessions(`${res.stdout}\n${res.stderr}`);
  for (const s of sessions) {
    if (!s.hardware || s.hardware === "UNKNOWN" || !s.endpoint) {
      const st = await runColab(["status", "-s", s.name], { timeoutMs: 20000 });
      if (st.ok) {
        const extra = parseSessions(`${st.stdout}\n${st.stderr}`);
        if (extra[0]) {
          Object.assign(s, extra[0]);
        }
      }
    }
  }
  return { ok: true, sessions, raw: `${res.stdout}\n${res.stderr}`.trim() };
}

export function classifyAllocateError(output) {
  const text = stripAnsi(output);
  if (/HTTP 50[234]|capacity.*unavailable|temporarily unavailable|AllAcceleratorsUnavailable/i.test(text)) {
    return { kind: "capacity_503", retryable: true, summary: "暂无可用库存 (HTTP 503)" };
  }
  if (/HTTP 429|rate limit|too many requests/i.test(text)) {
    return { kind: "rate_limit_429", retryable: true, summary: "HTTP 429 触发限流，已自动退避重试" };
  }
  if (/ReadTimeout|timed?\s*out/i.test(text)) {
    return { kind: "timeout", retryable: true, maybeAllocated: true, summary: "分配请求超时，将核对在线会话后快速继续" };
  }
  if (/precondition failed|allocation refused|too many active sessions/i.test(text)) {
    return { kind: "capacity_precondition", retryable: true, summary: "并发会话或临时配额受限，将自动重试" };
  }
  if (/rejected accelerator|not entitled|requires.*pro|subscription/i.test(text)) {
    return { kind: "entitlement_rejected", retryable: false, summary: "当前订阅无该卡权限" };
  }
  if (/not authenticated|login|oauth|credentials|401|403/i.test(text)) {
    return { kind: "auth_required", retryable: false, summary: "Colab 登录凭证失效，请运行 `colab logout && colab usage` 重新认证（或用 `colab whoami` 排查）" };
  }
  if (/already exists/i.test(text)) {
    return { kind: "already_exists", retryable: false, summary: "同名会话已存在" };
  }
  return {
    kind: "unknown",
    retryable: true,
    summary: summarizeError(text, 160),
  };
}

export async function allocateSession({ sessionName, cardSpec, signal = null, requestTimeoutSec = 35, timeoutMs = 45000 }) {
  const args = ["new", "-s", sessionName, cardSpec.flag, cardSpec.value];
  if (cardSpec.highMem) args.push("--high-mem");
  // Disable google-colab-cli's built-in 3x exponential sleep (10s+20s+40s = 70s+) so our
  // multi-card sniper loop handles instant card fallback & 429-only backoff directly.
  const res = await runColab(args, {
    timeoutMs,
    signal,
    extraEnv: {
      COLAB_CLI_ASSIGN_RETRIES: "0",
      COLAB_CLI_RETRY_BACKOFF: "0",
      COLAB_CLI_REQUEST_TIMEOUT: String(requestTimeoutSec),
    },
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.aborted) {
    return { ok: false, kind: "aborted", retryable: false, summary: "用户手动取消抢卡", raw: summarizeError(combined) };
  }
  if (res.ok) {
    return { ok: true, kind: "ready", summary: "分配成功", raw: summarizeError(combined) };
  }
  if (res.timedOut) {
    return {
      ok: false,
      kind: "timeout",
      retryable: true,
      maybeAllocated: true,
      summary: `分配等待超过 ${Math.round(timeoutMs / 1000)}s 超时，将核对是否已分配并秒切下一档`,
      raw: summarizeError(combined),
    };
  }
  const cls = classifyAllocateError(combined);
  return { ok: false, ...cls, raw: summarizeError(combined) };
}

export async function stopSession(sessionName, retries = 5) {
  let lastOut = "";
  for (let i = 0; i < retries; i++) {
    const res = await runColab(["stop", "-s", sessionName], { timeoutMs: 45000 });
    lastOut = `${res.stdout}\n${res.stderr}`.trim();
    if (res.ok || /not found|no session/i.test(lastOut)) {
      return { ok: true, raw: summarizeError(lastOut) };
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  return { ok: false, raw: summarizeError(lastOut) };
}

export async function execPython(sessionName, code, timeoutSec = 45) {
  const res = await runColab(
    ["exec", "-s", sessionName, "--timeout", String(timeoutSec)],
    { stdin: code, timeoutMs: (timeoutSec + 20) * 1000 }
  );
  return {
    ok: res.ok,
    code: res.code,
    timedOut: res.timedOut,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

/**
 * Pure-HTTP file download via `colab download` (zero Jupyter WebSocket contention).
 */
export async function downloadFile(sessionName, remotePath, localPath, timeoutMs = 25000) {
  const res = await runColab(
    ["download", "-s", sessionName, remotePath, localPath],
    { timeoutMs }
  );
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.ok && fs.existsSync(localPath)) {
    return { ok: true, localPath };
  }
  const notFound = /not found|no such file|404|does not exist/i.test(combined);
  return {
    ok: false,
    notFound,
    transient: !notFound && (res.timedOut || isTransientError(combined)),
    error: res.timedOut ? "下载超时" : summarizeError(combined),
  };
}

export async function probeSessionHardware(sessionName) {
  const py = `
import json, os, platform, subprocess
out = {"hostname": platform.node()}
try:
    s = subprocess.check_output(["nvidia-smi", "--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"], text=True, timeout=8).strip()
    if s:
        p = [x.strip() for x in s.splitlines()[0].split(",")]
        out["gpuName"] = p[0]
        out["vramTotalMb"] = int(float(p[1]))
        out["vramUsedMb"] = int(float(p[2]))
        out["gpuUtilPct"] = int(float(p[3]))
        out["gpuTempC"] = int(float(p[4])) if len(p) > 4 and p[4].isdigit() else None
        out["vramTotalGb"] = round(out["vramTotalMb"] / 1024.0, 1)
except Exception as e:
    out["gpuErr"] = str(e)
try:
    lscpu = subprocess.check_output(["lscpu"], text=True, timeout=5)
    for ln in lscpu.splitlines():
        if ln.startswith("Model name:"):
            out["cpuModel"] = ln.split(":", 1)[1].strip()
        elif ln.startswith("CPU(s):"):
            out["cpuCount"] = int(ln.split(":", 1)[1].strip())
except Exception:
    out["cpuCount"] = os.cpu_count()
try:
    info = {}
    for ln in open("/proc/meminfo").read().splitlines():
        k, _, v = ln.partition(":")
        info[k] = int(v.strip().split()[0])
    out["ramTotalGb"] = round(info.get("MemTotal", 0) / (1024 * 1024), 1)
    out["ramUsedGb"] = round((info.get("MemTotal", 0) - info.get("MemAvailable", 0)) / (1024 * 1024), 1)
except Exception:
    pass
try:
    import torch
    out["torchVersion"] = torch.__version__
    out["cudaAvailable"] = bool(torch.cuda.is_available())
except Exception:
    pass
print("HUB_PROBE_JSON=" + json.dumps(out))
`;
  const res = await execPython(sessionName, py, 35);
  const combined = `${res.stdout}\n${res.stderr}`;
  const m = combined.match(/HUB_PROBE_JSON=(\{[^\n]+\})/);
  if (m) {
    try {
      return { ok: true, data: JSON.parse(m[1]) };
    } catch {
      // fallthrough
    }
  }
  return {
    ok: false,
    transient: res.timedOut || isTransientError(combined),
    error: res.timedOut ? "硬件探测超时" : summarizeError(combined),
  };
}

export async function keepAlivePing(sessionName) {
  const py = `
import json, subprocess
out = {"hb": True}
try:
    s = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"], text=True, timeout=6).strip()
    if s:
        p = [x.strip() for x in s.splitlines()[0].split(",")]
        out["vramUsedMb"] = int(float(p[0]))
        out["vramTotalMb"] = int(float(p[1]))
        out["gpuUtilPct"] = int(float(p[2]))
        out["gpuTempC"] = int(float(p[3])) if len(p) > 3 and p[3].isdigit() else None
except Exception:
    pass
try:
    info = {}
    for ln in open("/proc/meminfo").read().splitlines():
        k, _, v = ln.partition(":")
        info[k] = int(v.strip().split()[0])
    out["ramTotalGb"] = round(info.get("MemTotal", 0) / (1024 * 1024), 1)
    out["ramUsedGb"] = round((info.get("MemTotal", 0) - info.get("MemAvailable", 0)) / (1024 * 1024), 1)
except Exception:
    pass
print("HUB_HB_JSON=" + json.dumps(out))
`;
  const res = await execPython(sessionName, py, 25);
  const combined = `${res.stdout}\n${res.stderr}`;
  const m = combined.match(/HUB_HB_JSON=(\{[^\n]+\})/);
  if (m) {
    try {
      return { ok: true, data: JSON.parse(m[1]) };
    } catch {
      // ignore
    }
  }
  return {
    ok: false,
    transient: res.timedOut || isTransientError(combined),
    error: res.timedOut ? "心跳执行超时" : summarizeError(combined),
  };
}
