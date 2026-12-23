import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyAllocateError,
  extractOAuthUrl,
  isAuthRequiredOutput,
  isTransientError,
  parseSessions,
  parseUsage,
  parseWhoami,
  summarizeError,
} from "../src/colab-cli.mjs";
import {
  loadConfigDetails,
  normalizeConfig,
  parseDotEnv,
  resetConfig,
  saveConfig,
  setConfigValueByPath,
} from "../src/config.mjs";
import {
  actionSuccessMessage,
  deriveDefaultTaskTitle,
  estimateSnipeBudget,
  normalizeErrorMessage,
} from "../ui/lib/copy.js";
import {
  captureChipRects,
  prefersReducedMotion,
  smoothScrollIntoView,
} from "../ui/lib/motion.js";
import { createApiClient } from "../ui/services/api.js";
import {
  clampSnipeInput,
  createHubStore,
  getTaskSourceFilters,
  inferInitialTab,
} from "../ui/store/hub-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json, rawLength: Buffer.byteLength(text, "utf8") };
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms (last=${JSON.stringify(lastVal)})`);
}

function createMockColab(tmpDir) {
  const stateFile = path.join(tmpDir, "mock-colab-state.json");
  const callsFile = path.join(tmpDir, "mock-colab-calls.ndjson");
  const scriptPath = path.join(tmpDir, "mock-colab.mjs");
  const isWin = process.platform === "win32";
  const binPath = path.join(tmpDir, isWin ? "colab.cmd" : "colab");

  const initial = {
    loggedIn: true,
    email: "old-member@example.com",
    usage: { balance: 2000.5, ratePerHr: 24.7, activeAssignments: 2 },
    sessions: {
      "gpu-hub-1": { endpoint: "gpu-g4-s-mock1", hardware: "G4", shape: "Standard", variant: "GPU", status: "IDLE" },
      "gpu-hub-2": { endpoint: "gpu-g4-s-mock2", hardware: "G4", shape: "Standard", variant: "GPU", status: "IDLE" },
    },
    remoteFiles: {},
    failHeartbeatOnce: { "gpu-hub-1": true },
    failNewWith429: { G4: true },
  };
  fs.writeFileSync(stateFile, JSON.stringify(initial, null, 2), "utf8");
  fs.writeFileSync(callsFile, "", "utf8");

  const mockSource = `
import fs from "node:fs";
import path from "node:path";

const stateFile = ${JSON.stringify(stateFile)};
const callsFile = ${JSON.stringify(callsFile)};
const args = process.argv.slice(2);
const cmd = args[0] || "";

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function load() {
  for (let i = 0; i < 10; i++) {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch (err) {
      if (i === 9) throw err;
      sleepSync(25);
    }
  }
}
function save(st) {
  const tmp = \`\${stateFile}.\${process.pid}.\${Date.now()}.tmp\`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), "utf8");
  for (let i = 0; i < 10; i++) {
    try {
      fs.renameSync(tmp, stateFile);
      return;
    } catch {
      sleepSync(25);
    }
  }
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf8");
  try { fs.unlinkSync(tmp); } catch {}
}
function optVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

fs.appendFileSync(callsFile, JSON.stringify({
  cmd,
  args,
  ts: Date.now(),
  assignRetries: process.env.COLAB_CLI_ASSIGN_RETRIES ?? null,
  retryBackoff: process.env.COLAB_CLI_RETRY_BACKOFF ?? null,
  reqTimeout: process.env.COLAB_CLI_REQUEST_TIMEOUT ?? null,
}) + "\\n", "utf8");
const st = load();

if (cmd === "logout") {
  st.loggedIn = false;
  st.email = null;
  save(st);
  console.log("[colab] Logged out.");
  process.exit(0);
}

if (cmd === "whoami") {
  if (st.loggedIn === false) {
    console.error("To authorize colab-cli, visit this URL in any browser:");
    console.error("EOFError: EOF when reading a line");
    process.exit(1);
  }
  console.log("Auth provider: oauth2");
  console.log(\`Email:         \${st.email || "old-member@example.com"}\`);
  console.log("Expires in:    59m");
  process.exit(0);
}

if (cmd === "usage") {
  if (st.loggedIn === false) {
    console.error("\\nTo authorize colab-cli, visit this URL in any browser:\\n");
    console.error("  https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=mock-client&state=mock-state&access_type=offline\\n");
    console.error("After approving, Google will display an authorization code.");
    process.stdout.write("Enter the authorization code: ");
    let line = "";
    for await (const chunk of process.stdin) {
      line += chunk.toString("utf8");
      if (line.includes("\\n")) break;
    }
    const code = line.trim();
    if (!code) {
      console.error("EOFError: EOF when reading a line");
      process.exit(1);
    }
    if (code !== "4/0A_MOCK_VALID_CODE") {
      console.error("oauthlib.oauth2.rfc6749.errors.InvalidGrantError: (invalid_grant) Bad Request");
      process.exit(1);
    }
    st.loggedIn = true;
    st.email = "new-member@example.com";
    st.usage.balance = 5000.0;
    save(st);
  }
  const activeCount = Object.keys(st.sessions).length;
  console.log(\`Current balance: \${st.usage.balance} compute units\`);
  console.log(\`Usage rate: \${st.usage.ratePerHr} / hr\`);
  console.log(\`Active assignments: \${activeCount}\`);
  process.exit(0);
}

if (cmd === "sessions") {
  const entries = Object.entries(st.sessions);
  if (!entries.length) {
    console.log("No active sessions");
    process.exit(0);
  }
  for (const [name, s] of entries) {
    console.log(\`[\${name}] \${s.endpoint} | Hardware: \${s.hardware} | Shape: \${s.shape} | Variant: \${s.variant} | Status: \${s.status}\`);
  }
  process.exit(0);
}

if (cmd === "stop") {
  const name = optVal("-s");
  delete st.sessions[name];
  save(st);
  console.log(\`Stopped session \${name}\`);
  process.exit(0);
}

if (cmd === "new") {
  const name = optVal("-s") || "gpu-hub-new";
  const gpu = optVal("--gpu") || optVal("--tpu") || "G4";
  if (st.failNewWith429[gpu]) {
    st.failNewWith429[gpu] = false;
    save(st);
    console.error("HTTP 429 Too Many Requests: rate limit exceeded");
    process.exit(1);
  }
  st.sessions[name] = {
    endpoint: \`gpu-\${gpu.toLowerCase()}-s-mock\`,
    hardware: gpu,
    shape: args.includes("--high-mem") ? "High-RAM" : "Standard",
    variant: /v5e|v6e/i.test(gpu) ? "TPU" : "GPU",
    status: "IDLE",
  };
  save(st);
  console.log(\`Allocated \${name} (\${gpu})\`);
  process.exit(0);
}

if (cmd === "download") {
  const name = optVal("-s");
  const idx = args.indexOf("-s");
  const pos = args.slice(1).filter((_, k) => k !== idx - 1 && k !== idx);
  const remotePath = pos[0];
  const localPath = pos[1];
  const key = \`\${name}:\${remotePath}\`;
  if (Object.prototype.hasOwnProperty.call(st.remoteFiles, key)) {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, st.remoteFiles[key], "utf8");
    console.log(\`Downloaded \${remotePath}\`);
    process.exit(0);
  }
  console.error(\`404 Not Found: \${remotePath}\`);
  process.exit(1);
}

if (cmd === "exec") {
  const name = optVal("-s");
  let stdin = "";
  for await (const chunk of process.stdin) stdin += chunk.toString("utf8");

  if (stdin.includes("HUB_HB_JSON=")) {
    if (st.failHeartbeatOnce[name]) {
      st.failHeartbeatOnce[name] = false;
      save(st);
      const noisy = "╭─── Traceback (most recent call last) ───╮\\n" +
        ("│ C:\\\\Users\\\\dev\\\\site-packages\\\\colab_cli\\\\runtime.py:305 │\\n").repeat(120) +
        "╰─────────────────────────────────────────╯\\n" +
        "ssl.SSLEOFError: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1010)";
      console.error(noisy);
      process.exit(1);
    }
    console.log("HUB_HB_JSON=" + JSON.stringify({
      hb: true,
      vramUsedMb: 12000,
      vramTotalMb: 98304,
      gpuUtilPct: 88,
      gpuTempC: 61,
      ramTotalGb: 176.9,
      ramUsedGb: 42.3,
    }));
    process.exit(0);
  }

  if (stdin.includes("HUB_PROBE_JSON=")) {
    console.log("HUB_PROBE_JSON=" + JSON.stringify({
      hostname: "mock-node",
      gpuName: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
      vramTotalMb: 98304,
      vramTotalGb: 96,
      vramUsedMb: 1024,
      gpuUtilPct: 5,
      gpuTempC: 41,
      cpuCount: 48,
      cpuModel: "AMD EPYC 9B45",
      ramTotalGb: 176.9,
      ramUsedGb: 12.1,
      torchVersion: "2.14.1+cu130",
    }));
    process.exit(0);
  }

  if (stdin.includes("HUB_LAUNCH_JSON=")) {
    const logM = stdin.match(/Path\\("([^"]+\\.log)"\\)/);
    const rcM = stdin.match(/Path\\("([^"]+\\.rc)"\\)/);
    console.log("HUB_LAUNCH_JSON=" + JSON.stringify({
      pid: 778899,
      logPath: logM ? logM[1] : "/content/hub_logs/mock.log",
      rcPath: rcM ? rcM[1] : "/content/hub_logs/mock.rc",
    }));
    process.exit(0);
  }

  if (stdin.includes("KILL_SENT")) {
    console.log("KILL_SENT");
    process.exit(0);
  }

  console.log("OK");
  process.exit(0);
}

console.error(\`Unknown mock command: \${cmd}\`);
process.exit(1);
`;
  fs.writeFileSync(scriptPath, mockSource, "utf8");

  if (isWin) {
    fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    fs.chmodSync(binPath, 0o755);
  }

  function readCalls() {
    return fs.readFileSync(callsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  return { binPath, stateFile, readCalls };
}

test("1. colab-cli 单元解析与错误压缩", () => {
  const giantTraceback =
    "\x1b[31m╭─────────────── Traceback (most recent call last) ───────────────╮\x1b[0m\n" +
    "│ C:\\Users\\test\\AppData\\Roaming\\uv\\tools\\google-colab-cli\\runtime.py:305 │\n".repeat(400) +
    "╰─────────────────────────────────────────────────────────────────╯\n" +
    "ssl.SSLEOFError: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1010)\n";

  const compressed = summarizeError(giantTraceback, 220);
  assert.ok(compressed.length <= 220, `expected <= 220 chars, got ${compressed.length}`);
  assert.ok(!compressed.includes("\n"), "summary must be single-line");
  assert.ok(!/[╭╮╰╯│─]/.test(compressed), "summary must strip Rich box chars");
  assert.match(compressed, /SSLEOFError.*_ssl\.c:1010/);

  assert.equal(isTransientError(giantTraceback), true);
  assert.equal(isTransientError("RuntimeError: Connection was lost."), true);
  assert.equal(isTransientError("Error: rejected accelerator H100"), false);

  const usage = parseUsage("Current balance: 2490.21 compute units\nUsage rate: 24.70 / hr\nActive assignments: 2\n");
  assert.equal(usage.balance, 2490.21);
  assert.equal(usage.ratePerHr, 24.7);
  assert.equal(usage.activeAssignments, 2);

  assert.deepEqual(parseSessions("No active sessions"), []);
  const s1 = parseSessions("[gpu-hub-1] gpu-g4-s-abc | Hardware: G4 | Shape: Standard | Variant: GPU | Status: IDLE");
  assert.equal(s1.length, 1);
  assert.equal(s1[0].name, "gpu-hub-1");
  assert.equal(s1[0].hardware, "G4");

  const s2 = parseSessions("gpu-hub-2 (H100, High-RAM) - RUNNING");
  assert.equal(s2[0].hardware, "H100");
  assert.equal(s2[0].shape, "High-RAM");

  const s3 = parseSessions("│ gpu-hub-3 │ tpu-v6e-1 │ V6E1 │ Standard │ IDLE │");
  assert.equal(s3[0].name, "gpu-hub-3");
  assert.equal(s3[0].variant, "TPU");

  assert.equal(classifyAllocateError("HTTP 503 capacity unavailable").kind, "capacity_503");
  assert.equal(classifyAllocateError("HTTP 429 too many requests").kind, "rate_limit_429");
  assert.equal(classifyAllocateError("rejected accelerator H100").retryable, false);
  assert.equal(classifyAllocateError("HTTP 401 not authenticated").kind, "auth_required");
  assert.equal(classifyAllocateError("session already exists").kind, "already_exists");
});

test("2. 构建产物完整性与前端无 window.confirm 约束检查", () => {
  for (const rel of [
    "mcp-app.html",
    "web-app.html",
    "colab-hub.cmd",
    "colab-hub",
    path.join("server", "daemon.mjs"),
    path.join("server", "mcp-server.mjs"),
    path.join("server", "cli.mjs"),
  ]) {
    assert.ok(fs.existsSync(path.join(DIST_DIR, rel)), `missing build artifact dist/${rel}`);
  }

  // Ensure neither tracked colab-hub.cmd nor built dist/colab-hub.cmd leaks personal user paths
  for (const wrapperPath of [path.join(ROOT, "colab-hub.cmd"), path.join(DIST_DIR, "colab-hub.cmd")]) {
    const text = fs.readFileSync(wrapperPath, "utf8");
    assert.equal(/[A-Za-z]:\\Users\\/i.test(text), false, `${wrapperPath} must not contain hardcoded user path`);
  }

  for (const htmlFile of ["mcp-app.html", "web-app.html"]) {
    const html = fs.readFileSync(path.join(DIST_DIR, htmlFile), "utf8");
    for (const token of ["/*__INLINE_CSS__*/", "/*__INLINE_JS__*/", "/*__APP_MODE__*/", "__LOGO_DATA_URI__"]) {
      assert.ok(!html.includes(token), `dist/${htmlFile} still contains unreplaced token ${token}`);
    }
    assert.match(html, /window\.__COLAB_HUB_UI_HASH__ = "[0-9a-f]{6}"/, `dist/${htmlFile} missing UI build hash`);
    assert.ok(html.includes('id="btn-reload-page"'), `dist/${htmlFile} missing page reload button`);
    assert.ok(html.includes('id="panel-settings"') && html.includes('id="btn-save-config"'), `dist/${htmlFile} missing editable settings panel`);
    assert.ok(
      html.includes('id="auth-panel"') && html.includes('id="btn-account-drawer"') && html.includes('id="inp-auth-code"'),
      `dist/${htmlFile} missing visual account login wizard`
    );
    assert.ok(html.includes('id="snipe-paces"'), `dist/${htmlFile} missing fast snipe pace presets`);
  }

  for (const relJs of [
    "main.js",
    path.join("lib", "copy.js"),
    path.join("lib", "icons.js"),
    path.join("lib", "motion.js"),
    path.join("services", "api.js"),
    path.join("store", "hub-store.js"),
  ]) {
    const src = fs.readFileSync(path.join(ROOT, "ui", relJs), "utf8");
    assert.equal(/\b(?:window\.)?confirm\s*\(/.test(src), false, `ui/${relJs} must not call window.confirm()`);
    assert.equal(/\b(?:transitionend|animationend)\b/.test(src), false, `ui/${relJs} must not rely on transitionend/animationend for state recovery`);
  }

  // Apple HIG visual & motion token discipline + accessibility fallback guards
  for (const relCss of ["styles.css", path.join("styles", "motion.css")]) {
    const css = fs.readFileSync(path.join(ROOT, "ui", relCss), "utf8");
    const hardcoded = css.match(/#[0-9a-fA-F]{3,8}|rgba?\(/g) || [];
    assert.equal(hardcoded.length, 0, `ui/${relCss} must have 0 hardcoded colors (found: ${hardcoded.join(", ")})`);
    assert.equal(/transition\s*:[^;]*\b(width|height|top|left|margin|padding)\b/.test(css), false, `ui/${relCss} must not transition layout-thrashing properties`);
  }

  const indexHtml = fs.readFileSync(path.join(ROOT, "ui", "index.html"), "utf8");
  assert.equal(/style="/.test(indexHtml), false, "ui/index.html must not contain inline style attributes");

  const mainJs = fs.readFileSync(path.join(ROOT, "ui", "main.js"), "utf8");
  const nonDataInlineStyles = [...mainJs.matchAll(/style="([^"]+)"/g)].filter((m) => !/^--ratio:/.test(m[1]));
  assert.equal(nonDataInlineStyles.length, 0, `ui/main.js has non-data inline styles: ${nonDataInlineStyles.map((m) => m[1]).join("; ")}`);

  const builtWeb = fs.readFileSync(path.join(DIST_DIR, "web-app.html"), "utf8");
  for (const reqFeature of [
    "prefers-reduced-transparency",
    "prefers-contrast",
    "forced-colors",
    "prefers-reduced-motion",
    "@starting-style",
    "allow-discrete",
    "linear(",
    "scaleX(",
    "tabular-nums",
    "backdrop-filter",
  ]) {
    assert.ok(builtWeb.includes(reqFeature), `built web-app.html missing required Apple HIG feature: ${reqFeature}`);
  }
});

test("2.5 前端体验状态机、统一文案、动态筛选与请求超时兜底", async () => {
  // Smart context initial tab inference
  assert.equal(inferInitialTab({ sessions: [], sniper: { running: false } }), "snipe");
  assert.equal(inferInitialTab({ sessions: [{ name: "gpu-hub-1", active: true }], sniper: { running: false } }), "sessions");
  assert.equal(inferInitialTab({ sessions: [{ name: "gpu-hub-1", active: true }], sniper: { running: true } }), "snipe");
  assert.equal(inferInitialTab({ defaultTab: "tasks", sessions: [{ name: "gpu-hub-1", active: true }] }), "tasks");

  // Store state machine & non-overwriting manual tab selection
  const hub = createHubStore();
  assert.equal(hub.state.bootStatus, "loading");
  hub.setBootError("网络超时");
  assert.equal(hub.state.bootStatus, "error");
  assert.equal(hub.state.connStatus, "offline");

  hub.receiveServerState({
    sessions: [
      {
        name: "gpu-hub-1",
        active: true,
        locked: true,
        lockInfo: { heartbeatIntervalSec: 120, maxHours: 24, maxCu: 400, reason: "测试保活", autoRegrab: true },
      },
    ],
    sniper: { running: false, queue: ["G4", "H100"] },
    tasks: [],
  });
  assert.equal(hub.state.bootStatus, "ready");
  assert.equal(hub.state.connStatus, "connected");
  assert.equal(hub.state.activeTab, "sessions");

  // Manual tab switch survives later server state ticks
  hub.setTab("tasks", { manual: true });
  hub.receiveServerState({
    sessions: [
      {
        name: "gpu-hub-1",
        active: true,
        locked: true,
        lockInfo: { heartbeatIntervalSec: 120, maxHours: 24, maxCu: 400, reason: "测试保活", autoRegrab: true },
      },
    ],
    sniper: { running: false },
  });
  assert.equal(hub.state.activeTab, "tasks");

  // Pending action deduplication (anti double-click)
  assert.equal(hub.beginPending("sess:probe:gpu-hub-1"), true);
  assert.equal(hub.beginPending("sess:probe:gpu-hub-1"), false);
  hub.endPending("sess:probe:gpu-hub-1");
  assert.equal(hub.isPending("sess:probe:gpu-hub-1"), false);

  // Unlock undo snapshot & Esc transient overlay clearing
  const snap = hub.captureUnlockUndoSnapshot("gpu-hub-1");
  assert.equal(snap.maxHours, 24);
  assert.equal(snap.maxCu, 400);
  assert.equal(snap.autoRegrab, true);

  hub.requestConfirm("stop:gpu-hub-1", { kind: "stop", targetId: "gpu-hub-1" });
  hub.state.openLockEditors.add("gpu-hub-1");
  assert.equal(hub.clearTransientOverlays(), true);
  assert.equal(hub.state.confirmations.size, 0);
  assert.equal(hub.state.openLockEditors.size, 0);

  // Sniper presets, pace presets, clamping & budget estimation
  const clamped = clampSnipeInput({ intervalSec: 1, maxRounds: 999, maxHours: 8, maxCu: 120 });
  assert.equal(clamped.intervalSec, 2);
  assert.equal(clamped.maxRounds, 500);
  assert.equal(clamped.notices.length, 2);

  const turboPace = hub.applySnipePace("turbo");
  assert.equal(turboPace.intervalSec, 3);
  assert.equal(hub.detectMatchingPace(3), "turbo");
  assert.equal(hub.detectMatchingPace(8), "balanced");
  assert.equal(hub.detectMatchingPace(13), "custom");

  const budget = estimateSnipeBudget([{ id: "G4", shortName: "G4 · RTX PRO 6000", cuEstimate: 12.35 }], ["G4"], {
    autoLock: true,
    maxHours: 8,
    maxCu: 120,
  });
  assert.equal(budget.level, "ok");
  assert.match(budget.text, /98\.8 CU/);

  const noLockBudget = estimateSnipeBudget([{ id: "G4", shortName: "G4", cuEstimate: 12.35 }], ["G4"], { autoLock: false });
  assert.equal(noLockBudget.level, "warn");

  // Dynamic task source filter aggregation & default title derivation
  const filters = getTaskSourceFilters([
    { status: "running", sourceAi: "Antigravity" },
    { status: "succeeded", sourceAi: "Claude Code" },
    { status: "failed", sourceAi: "Claude Code" },
  ]);
  assert.equal(filters.totalCount, 3);
  assert.equal(filters.runningCount, 1);
  assert.equal(filters.finishedCount, 2);
  assert.equal(filters.sources[0].value, "Claude Code");
  assert.equal(filters.sources[0].count, 2);

  assert.equal(deriveDefaultTaskTitle("python3 -u train_ppo.py --epochs 10"), "运行 train_ppo.py");
  assert.match(normalizeErrorMessage(Object.assign(new Error("timed out"), { name: "AbortError" })), /请求超时/);
  assert.equal(actionSuccessMessage("extend_4h", "gpu-hub-1").includes("extend_4h"), false);

  // API client: web mode reload_daemon safely degrades, timeout aborts cleanly, non-JSON 502 never throws
  const webApi = createApiClient({
    isMcp: false,
    fetchImpl: async (_url, opts) => new Promise((_res, rej) => {
      opts.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
  });
  assert.equal(webApi.canHotReloadDaemon(), false);
  const reloadRes = await webApi.callAction("reload_daemon", {});
  assert.equal(reloadRes.ok, false);
  assert.equal(reloadRes.unsupportedInWeb, true);

  const timeoutRes = await webApi.callAction("get_state", {}, { timeoutMs: 40 });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /超时/);

  const badRespApi = createApiClient({
    isMcp: false,
    fetchImpl: async () => ({ ok: false, status: 502, text: async () => "<html>Bad Gateway</html>" }),
  });
  const badRes = await badRespApi.callAction("get_state", {});
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 502);

  // Reduced-motion JS fallback branches (ensures animations skip cleanly & scroll uses 'auto')
  const prevWin = globalThis.window;
  try {
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    assert.equal(prefersReducedMotion(), true);
    let scrollArg = null;
    smoothScrollIntoView({ scrollIntoView: (opts) => { scrollArg = opts; } });
    assert.equal(scrollArg?.behavior, "auto");
    const fakeContainer = { querySelectorAll: () => [{ dataset: { qcard: "G4" }, getBoundingClientRect: () => ({ left: 0, top: 0 }) }] };
    assert.equal(captureChipRects(fakeContainer).size, 0);

    globalThis.window = { matchMedia: () => ({ matches: false }) };
    assert.equal(prefersReducedMotion(), false);
    smoothScrollIntoView({ scrollIntoView: (opts) => { scrollArg = opts; } });
    assert.equal(scrollArg?.behavior, "smooth");
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test("3. 守护进程全链路 E2E（零算力 Mock：瘦身、扁平协议、单卡安全阀、瞬态重试、纯 HTTP 轮询、抢卡与热重启）", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "colab-hub-e2e-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mock = createMockColab(tmpDir);

  // Pre-seed a bloated v1.0-style state.json (> 80KB) with two locked G4 sessions
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const giantError = ("╭── Traceback ──╮\n│ colab_cli/runtime.py:305 │\n".repeat(1200)) + "RuntimeError: Connection was lost.";
  const seededState = {
    version: "1.0.0",
    usage: { balance: 2000.5, ratePerHr: 24.7, activeAssignments: 2, updatedAt: tenMinAgo, error: null },
    sessions: {
      "gpu-hub-1": {
        name: "gpu-hub-1",
        endpoint: "gpu-g4-s-mock1",
        hardware: "G4",
        shape: "Standard",
        variant: "GPU",
        status: "IDLE",
        cardId: "G4",
        active: true,
        acquiredAt: twoHoursAgo,
        lastSeenAt: tenMinAgo,
        locked: true,
        lockInfo: {
          lockedAt: twoHoursAgo,
          lockedBy: "Antigravity",
          reason: "E2E long run",
          maxHours: 24,
          maxCu: 400,
          heartbeatIntervalSec: 30,
          lastHeartbeatAt: tenMinAgo,
          heartbeatCount: 148,
          lastHeartbeatError: giantError,
        },
      },
      "gpu-hub-2": {
        name: "gpu-hub-2",
        endpoint: "gpu-g4-s-mock2",
        hardware: "G4",
        shape: "Standard",
        variant: "GPU",
        status: "IDLE",
        cardId: "G4",
        active: true,
        acquiredAt: twoHoursAgo,
        lastSeenAt: tenMinAgo,
        locked: true,
        lockInfo: {
          lockedAt: twoHoursAgo,
          lockedBy: "Codex",
          reason: "E2E secondary card",
          maxHours: 0,
          maxCu: 120,
          heartbeatIntervalSec: 300,
          lastHeartbeatAt: new Date().toISOString(),
          heartbeatCount: 42,
          lastHeartbeatError: null,
        },
      },
    },
    tasks: [],
    observedSpecs: {},
    events: Array.from({ length: 40 }, (_, i) => ({
      id: `old-${i}`,
      ts: tenMinAgo,
      level: "warn",
      message: giantError,
      meta: null,
    })),
  };
  const statePath = path.join(dataDir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify(seededState, null, 2), "utf8");
  const initialDiskBytes = fs.statSync(statePath).size;
  assert.ok(initialDiskBytes > 500_000, `pre-seeded state.json should be bloated (>500KB), got ${initialDiskBytes}`);

  // Spawn actual built dist/server/daemon.mjs
  const daemonProc = spawn(process.execPath, [path.join(DIST_DIR, "server", "daemon.mjs")], {
    env: {
      ...process.env,
      COLAB_HUB_DATA_DIR: dataDir,
      COLAB_HUB_PORT: String(port),
      COLAB_HUB_SUPERVISOR_MS: "2000",
      COLAB_HUB_SKIP_BOOT_REFRESH: "1",
      COLAB_HUB_DISABLE_NOTIFY: "1",
      COLAB_BIN: mock.binPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  t.after(() => {
    try { daemonProc.kill("SIGTERM"); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // Wait for /api/health
  const health = await waitFor(async () => {
    try {
      const r = await fetchJson(`${baseUrl}/api/health`);
      return r.ok && r.json?.ok ? r.json : null;
    } catch {
      return null;
    }
  }, 10000);

  assert.equal(health.version, "1.1.0");
  assert.ok(health.buildId, "health.buildId should be populated");
  assert.ok(fs.existsSync(health.cliPath), `cliPath must exist on disk: ${health.cliPath}`);
  assert.ok(fs.existsSync(health.mcpEntryPath), `mcpEntryPath must exist on disk: ${health.mcpEntryPath}`);

  // A. Verify slimmed state.json & /api/state (events omitted by default)
  const stRes = await fetchJson(`${baseUrl}/api/state`);
  assert.equal(stRes.status, 200);
  assert.ok(stRes.rawLength < 25_000, `/api/state should be slim (<25KB), got ${stRes.rawLength}`);
  assert.equal(stRes.json.state.events, undefined, "/api/state must omit events by default");
  assert.equal(stRes.json.state.suggestedSessionName, "gpu-hub-3");

  const compactedDiskBytes = fs.statSync(statePath).size;
  assert.ok(compactedDiskBytes < 35_000, `compacted state.json should be <35KB, got ${compactedDiskBytes}`);

  const s1Before = stRes.json.state.sessions.find((s) => s.name === "gpu-hub-1");
  assert.ok(s1Before.lockInfo.lastHeartbeatError.length <= 220, "historical heartbeat error must be truncated");
  assert.ok(s1Before.lockInfo.heartbeatCount >= 148, "heartbeatCount preserved");

  const stWithEv = await fetchJson(`${baseUrl}/api/state?includeEvents=1`);
  assert.ok(Array.isArray(stWithEv.json.state.events) && stWithEv.json.state.events.length <= 30);
  for (const ev of stWithEv.json.state.events) {
    assert.ok(ev.message.length <= 220, `event message must be <=220 chars, got ${ev.message.length}`);
  }

  // B. Verify flat + nested POST /api/action & HTTP status codes
  const badJson = await fetch(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not-json",
  });
  assert.equal(badJson.status, 400);

  const lockedStop = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "stop_session", sessionName: "gpu-hub-1" }),
  });
  assert.equal(lockedStop.status, 409);
  assert.equal(lockedStop.json.code, "SESSION_LOCKED");

  const regRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "register_task",
      params: { sessionName: "gpu-hub-1", sourceAi: "Codex", title: "Flat JSON test" },
    }),
  });
  assert.equal(regRes.status, 200);
  const flatTaskId = regRes.json.task.id;

  const flatUpd = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "update_task",
      taskId: flatTaskId,
      status: "succeeded",
      progressText: "updated-via-flat-body",
    }),
  });
  assert.equal(flatUpd.status, 200);
  assert.equal(flatUpd.json.task.progressText, "updated-via-flat-body");
  assert.equal(flatUpd.json.task.status, "succeeded");

  const missingUpd = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "update_task", taskId: "task-does-not-exist", progressText: "x" }),
  });
  assert.equal(missingUpd.status, 404);

  // C & D. Live update_lock + heartbeat transient retry (SSLEOFError auto-heals) + independent single-card maxCu valve
  const updLock1 = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "update_lock", sessionName: "gpu-hub-1", extendHours: 4, maxCu: 300 }),
  });
  assert.equal(updLock1.status, 200);
  assert.equal(updLock1.json.session.lockInfo.maxHours, 28);
  assert.equal(updLock1.json.session.lockInfo.maxCu, 300);
  assert.ok(updLock1.json.session.lockInfo.heartbeatCount >= 148, "update_lock must preserve heartbeatCount");

  // Lower gpu-hub-2's maxCu below its already-accrued ~24.7 CU (2h * 12.35) so ONLY gpu-hub-2 trips its valve
  const updLock2 = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "update_lock", sessionName: "gpu-hub-2", maxCu: 5 }),
  });
  assert.equal(updLock2.status, 200);

  // Wait for supervisor tick to: (1) auto-stop gpu-hub-2 only, (2) heal gpu-hub-1's transient SSLEOFError heartbeat via retry
  const afterSupervisor = await waitFor(async () => {
    const r = await fetchJson(`${baseUrl}/api/state`);
    const s1 = r.json.state.sessions.find((x) => x.name === "gpu-hub-1");
    const s2 = r.json.state.sessions.find((x) => x.name === "gpu-hub-2");
    if (s1 && s1.lockInfo?.heartbeatCount >= 149 && s2 && !s2.active) {
      return { s1, s2 };
    }
    return null;
  }, 12000, 300);

  assert.equal(afterSupervisor.s2.active, false, "gpu-hub-2 should trip its own single-card maxCu valve");
  assert.equal(afterSupervisor.s1.active, true, "gpu-hub-1 must NOT be cross-killed by gpu-hub-2 valve");
  assert.equal(afterSupervisor.s1.locked, true, "gpu-hub-1 must stay locked");
  assert.equal(afterSupervisor.s1.lockInfo.lastHeartbeatError, null, "transient SSLEOFError should self-heal on retry");
  assert.equal(afterSupervisor.s1.lockInfo.consecutiveHeartbeatErrors, 0);

  // E. dispatch_task + pure-HTTP download poll_task + clear_finished_tasks
  const dispRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "dispatch_task",
      sessionName: "gpu-hub-1",
      sourceAi: "Antigravity",
      title: "Pure HTTP poll check",
      command: "python train.py",
    }),
  });
  assert.equal(dispRes.status, 200);
  const dispTask = dispRes.json.task;
  assert.equal(dispTask.pollMode, "download");
  assert.equal(dispTask.remotePid, 778899);

  // Seed mock remote log & rc files, record call count before poll_task
  const callsBeforePoll = mock.readCalls().length;
  const mockBefore = JSON.parse(fs.readFileSync(mock.stateFile, "utf8"));
  mockBefore.remoteFiles[`gpu-hub-1:${dispTask.logPath}`] = "epoch 1/2 loss=0.42\nepoch 2/2 loss=0.05 done\n";
  mockBefore.remoteFiles[`gpu-hub-1:${dispTask.rcPath}`] = "0\n";
  fs.writeFileSync(mock.stateFile, JSON.stringify(mockBefore, null, 2), "utf8");

  const pollRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "poll_task", taskId: dispTask.id }),
  });
  assert.equal(pollRes.status, 200);
  assert.equal(pollRes.json.task.status, "succeeded");
  assert.equal(pollRes.json.task.exitCode, 0);
  assert.match(pollRes.json.task.progressText, /epoch 2\/2 loss=0\.05 done/);

  const pollCalls = mock.readCalls().slice(callsBeforePoll).map((c) => c.cmd);
  assert.ok(pollCalls.includes("download"), `poll_task must use colab download, saw ${JSON.stringify(pollCalls)}`);
  assert.ok(!pollCalls.includes("exec"), `download-mode poll_task must NOT call colab exec, saw ${JSON.stringify(pollCalls)}`);

  const clearRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "clear_finished_tasks" }),
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.removed, 2);
  assert.equal(clearRes.json.remaining, 0);

  // F. Sniper: auto-suggested session name + 429 handling + fallback to H100 + auto-lock
  const snipeRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "start_snipe",
      queue: ["G4", "H100"],
      intervalSec: 5,
      maxRounds: 2,
      autoLock: true,
      lockMaxHours: 6,
      lockMaxCu: 80,
      sourceAi: "E2E",
    }),
  });
  assert.equal(snipeRes.status, 200);
  // gpu-hub-2 was stopped earlier, so auto-suggested next free name is gpu-hub-2
  assert.equal(snipeRes.json.sniper.sessionName, "gpu-hub-2");

  const sniped = await waitFor(async () => {
    const r = await fetchJson(`${baseUrl}/api/state`);
    const s = r.json.state.sessions.find((x) => x.name === "gpu-hub-2");
    if (!r.json.state.sniper.running && s?.active && s?.locked) {
      return { sniper: r.json.state.sniper, session: s };
    }
    return null;
  }, 12000, 300);

  assert.equal(sniped.session.hardware, "H100");
  assert.equal(sniped.session.locked, true);
  assert.equal(sniped.session.lockInfo.maxHours, 6);
  assert.ok(sniped.sniper.logs.some((l) => /429|限流/.test(l.msg)), "sniper logs should record 429 on G4");
  const newCalls = mock.readCalls().filter((c) => c.cmd === "new");
  assert.ok(newCalls.length >= 2, "expected at least 2 colab new calls during fallback");
  for (const nc of newCalls) {
    assert.equal(nc.assignRetries, "0", "colab new must disable built-in 70s retry loop (COLAB_CLI_ASSIGN_RETRIES=0)");
    assert.equal(nc.retryBackoff, "0", "colab new must disable built-in backoff (COLAB_CLI_RETRY_BACKOFF=0)");
    assert.ok(Number(nc.reqTimeout) > 0 && Number(nc.reqTimeout) <= 60, `colab new must bound HTTP read timeout, got ${nc.reqTimeout}`);
  }

  // F2. Verify built Web UI serves on GET / and portable dist/colab-hub.cmd works against daemon
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /Colab GPU Hub/);
  assert.match(htmlBody, /window\.__COLAB_HUB_MODE__ = "web"/);

  if (process.platform === "win32") {
    const cliOut = await new Promise((resolve, reject) => {
      const c = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", path.join(DIST_DIR, "colab-hub.cmd"), "health"], {
        env: { ...process.env, COLAB_HUB_PORT: String(port), COLAB_HUB_DATA_DIR: dataDir },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => { out += d.toString("utf8"); });
      c.stderr.on("data", (d) => { err += d.toString("utf8"); });
      c.on("error", reject);
      c.on("close", (code) => resolve({ code, out, err }));
    });
    assert.equal(cliOut.code, 0, `dist/colab-hub.cmd health failed: ${cliOut.err}`);
    const parsedHealth = JSON.parse(cliOut.out);
    assert.equal(parsedHealth.version, "1.1.0");
    assert.equal(parsedHealth.port, port);
  }

  // G. Graceful shutdown preserves state.json cleanly
  const exitPromise = new Promise((resolve) => daemonProc.once("exit", (code) => resolve(code)));
  const shutRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "shutdown" }),
  });
  assert.equal(shutRes.status, 200);
  const exitCode = await exitPromise;
  assert.equal(exitCode, 0, `daemon should exit cleanly with 0, got ${exitCode}`);

  const finalDisk = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(finalDisk.sessions["gpu-hub-1"].locked, true);
  assert.ok(finalDisk.sessions["gpu-hub-1"].lockInfo.heartbeatCount >= 149);
  assert.equal(finalDisk.sessions["gpu-hub-2"].locked, true);
});


test("4. 24h 硬回收倒计时、满 22.5h 自动接力与手动一键接力 E2E（零算力 Mock）", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "colab-hub-relay-e2e-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mock = createMockColab(tmpDir);

  // Configure mock with only gpu-hub-1 online and no 429 on G4 so relay grabs immediately
  const mockSt = JSON.parse(fs.readFileSync(mock.stateFile, "utf8"));
  delete mockSt.sessions["gpu-hub-2"];
  mockSt.failNewWith429 = {};
  mockSt.failHeartbeatOnce = {};
  fs.writeFileSync(mock.stateFile, JSON.stringify(mockSt, null, 2), "utf8");

  // Seed gpu-hub-1 acquired 22.7h ago (already past 22.5h trigger, before 23h valve and 24h hard cap!)
  const agedIso = new Date(Date.now() - 22.7 * 3600 * 1000).toISOString();
  const nowStr = new Date().toISOString();
  const seeded = {
    version: "1.1.0",
    usage: { balance: 1500, ratePerHr: 12.35, activeAssignments: 1, updatedAt: nowStr, error: null },
    sessions: {
      "gpu-hub-1": {
        name: "gpu-hub-1",
        endpoint: "gpu-g4-s-aged1",
        hardware: "G4",
        shape: "Standard",
        variant: "GPU",
        status: "ACTIVE",
        cardId: "G4",
        active: true,
        acquiredAt: agedIso,
        lastSeenAt: nowStr,
        locked: true,
        lockInfo: {
          lockedAt: agedIso,
          lockedBy: "Antigravity",
          reason: "长训防 24h 回收测试",
          maxHours: 23.5,
          maxCu: 400,
          estimatedCuSpent: 280,
          heartbeatIntervalSec: 300,
          lastHeartbeatAt: nowStr,
          heartbeatCount: 400,
          autoRelay: true,
          relayLeadHours: 1.5,
          relayTriggeredAt: null,
          relayTargetSession: null,
        },
      },
    },
    tasks: [
      {
        id: "task-aged-run",
        sessionName: "gpu-hub-1",
        sourceAi: "Antigravity",
        title: "24h 长训主任务",
        status: "running",
        remotePid: 12345,
        logPath: "/content/hub_logs/aged.log",
        rcPath: "/content/hub_logs/aged.rc",
        pollMode: "download",
        startedAt: agedIso,
        updatedAt: nowStr,
      },
    ],
    observedSpecs: {},
    events: [],
  };
  fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify(seeded, null, 2), "utf8");

  const daemonProc = spawn(process.execPath, [path.join(DIST_DIR, "server", "daemon.mjs")], {
    env: {
      ...process.env,
      COLAB_HUB_DATA_DIR: dataDir,
      COLAB_HUB_PORT: String(port),
      COLAB_HUB_SUPERVISOR_MS: "2000",
      COLAB_HUB_SKIP_BOOT_REFRESH: "1",
      COLAB_HUB_DISABLE_NOTIFY: "1",
      COLAB_BIN: mock.binPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  t.after(() => {
    try { daemonProc.kill("SIGTERM"); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await waitFor(async () => {
    try {
      const r = await fetchJson(`${baseUrl}/api/health`);
      return r.ok && r.json?.ok ? r.json : null;
    } catch {
      return null;
    }
  }, 10000);

  // 1. Verify vmLifecycle countdown & alertLevel computed accurately
  const initialSt = await fetchJson(`${baseUrl}/api/state`);
  const g1Init = initialSt.json.state.sessions.find((s) => s.name === "gpu-hub-1");
  assert.ok(g1Init.vmLifecycle, "vmLifecycle must be populated on active session");
  assert.ok(g1Init.vmLifecycle.remainingHours > 0 && g1Init.vmLifecycle.remainingHours <= 1.5);
  assert.equal(g1Init.vmLifecycle.alertLevel, "warn");
  assert.ok(g1Init.vmLifecycle.relayTriggerAt, "relayTriggerAt should be populated when autoRelay is true");

  // 2. Wait for supervisor tick to proactively trigger autoRelay -> grabs & locks gpu-hub-2 while keeping gpu-hub-1 intact!
  const relayed = await waitFor(async () => {
    const r = await fetchJson(`${baseUrl}/api/state`);
    const g1 = r.json.state.sessions.find((x) => x.name === "gpu-hub-1");
    const g2 = r.json.state.sessions.find((x) => x.name === "gpu-hub-2");
    if (g1?.lockInfo?.relayTargetSession === "gpu-hub-2" && g2?.active && g2?.locked) {
      return { g1, g2 };
    }
    return null;
  }, 14000, 300);

  assert.equal(relayed.g1.active, true, "source card gpu-hub-1 must stay active during relay");
  assert.equal(relayed.g1.locked, true, "source card gpu-hub-1 must stay locked during relay");
  assert.equal(relayed.g2.hardware, "G4", "relay card must prioritize same G4 spec");
  assert.equal(relayed.g2.locked, true, "relay card must auto-lock");
  assert.equal(relayed.g2.lockInfo.autoRelay, true, "relay card should inherit autoRelay for next 24h cycle");
  assert.ok(relayed.g1.lockInfo.relayTriggeredAt, "relayTriggeredAt must be recorded to prevent duplicate triggers");

  // 2b. Verify ready_for_handoff record, written handoff markdown file, and in-band poll_task alert
  const afterRelaySt = (await fetchJson(`${baseUrl}/api/state`)).json.state;
  const handoff = (afterRelaySt.pendingRelayHandoffs || []).find(
    (h) => h.sourceSession === "gpu-hub-1" && h.targetSession === "gpu-hub-2"
  );
  assert.ok(handoff, "daemon must emit pendingRelayHandoffs entry once new card is ready");
  assert.equal(handoff.status, "ready_for_handoff");
  assert.ok(handoff.handoffFilePath && fs.existsSync(handoff.handoffFilePath), "handoff markdown file must exist on disk");
  assert.match(handoff.handoffPrompt, /complete_gpu_relay|complete-relay/, "handoff prompt must instruct stopping old card after handoff");
  assert.match(handoff.handoffPrompt, /24h 长训主任务/, "handoff prompt must include running task on old card");

  const pollCheck = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "poll_task", taskId: "task-aged-run" }),
  });
  assert.equal(pollCheck.status, 200);
  assert.equal(pollCheck.json.pendingRelayHandoffs?.length, 1, "poll_task must surface pending relay handoff to owner AI");

  // 2c. Complete relay -> safely unlocks & stops old gpu-hub-1 while keeping new gpu-hub-2 locked & active!
  const completeRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "complete_relay", handoffId: handoff.id, stopOldSession: true }),
  });
  assert.equal(completeRes.status, 200);
  assert.equal(completeRes.json.oldStopped, true);
  assert.equal(completeRes.json.handoff.status, "completed");

  const postCompleteSt = (await fetchJson(`${baseUrl}/api/state`)).json.state;
  const g1Done = postCompleteSt.sessions.find((x) => x.name === "gpu-hub-1");
  const g2Live = postCompleteSt.sessions.find((x) => x.name === "gpu-hub-2");
  assert.equal(g1Done.active, false, "old card gpu-hub-1 must be stopped after complete_relay");
  assert.equal(g1Done.locked, false, "old card gpu-hub-1 must be unlocked after complete_relay");
  assert.equal(g2Live.active, true, "new card gpu-hub-2 must stay active");
  assert.equal(g2Live.locked, true, "new card gpu-hub-2 must stay locked");
  assert.equal(postCompleteSt.pendingRelayHandoffs.length, 0);

  // 3. Regression test: cancelling a relay snipe clears relayTriggeredAt so future autoRelay is never blocked
  const mockSt2 = JSON.parse(fs.readFileSync(mock.stateFile, "utf8"));
  mockSt2.failNewWith429 = { G4: true, H100: true, A100_HM: true };
  fs.writeFileSync(mock.stateFile, JSON.stringify(mockSt2, null, 2), "utf8");

  const manualRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "relay_session", sessionName: "gpu-hub-2", queue: ["G4"], intervalSec: 15 }),
  });
  assert.equal(manualRes.status, 200);
  assert.equal(manualRes.json.targetSession, "gpu-hub-1");

  const stopSnipeRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "stop_snipe" }),
  });
  assert.equal(stopSnipeRes.status, 200);

  const afterCancelSt = (await fetchJson(`${baseUrl}/api/state`)).json.state;
  const g2AfterCancel = afterCancelSt.sessions.find((x) => x.name === "gpu-hub-2");
  assert.equal(g2AfterCancel.lockInfo.relayTriggeredAt, null, "cancelling relay snipe must clear relayTriggeredAt");

  await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "shutdown" }),
  });
});

test("5. 统一可填写配置层、守护进程配置热更新、全自动 setup 脚本与防泄密检查", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "colab-hub-cfg-test-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // A. .env parser & normalization/clamping
  const parsedEnv = parseDotEnv(`
    # comment line
    COLAB_HUB_PORT=48001 # inline note
    export COLAB_HUB_SOURCE_AI="Claude Code"
    COLAB_HUB_DEFAULT_QUEUE='G4,L4'
  `);
  assert.equal(parsedEnv.COLAB_HUB_PORT, "48001");
  assert.equal(parsedEnv.COLAB_HUB_SOURCE_AI, "Claude Code");
  assert.equal(parsedEnv.COLAB_HUB_DEFAULT_QUEUE, "G4,L4");

  const norm = normalizeConfig({
    port: 80,
    colabAuth: "invalid-auth",
    defaultQueue: ["invalid", "l4", "G4"],
    sniper: { intervalSec: 1, maxRounds: 9999 },
    lock: { relayLeadHours: 20 },
    theme: "unknown",
  });
  assert.equal(norm.port, 1024);
  assert.equal(norm.colabAuth, "oauth2");
  assert.equal(normalizeConfig({ colabAuth: "ADC" }).colabAuth, "adc");
  assert.deepEqual(norm.defaultQueue, ["L4", "G4"]);
  assert.equal(norm.sniper.intervalSec, 2);
  assert.equal(norm.sniper.maxRounds, 500);
  assert.equal(norm.lock.relayLeadHours, 6);
  assert.equal(norm.theme, "auto");

  // Guard against deprecated/non-existent `colab login` command creeping back into docs/setup
  for (const relDoc of ["README.md", path.join("scripts", "setup.mjs")]) {
    const txt = fs.readFileSync(path.join(ROOT, relDoc), "utf8");
    assert.equal(/^\s*colab login\b/m.test(txt), false, `${relDoc} must not instruct running nonexistent 'colab login'`);
  }

  // B. saveConfig / setConfigValueByPath / env override precedence / resetConfig round-trip
  const baseEnv = { COLAB_HUB_DATA_DIR: dataDir, COLAB_HUB_NO_DOTENV: "1" };
  const saved = saveConfig(
    {
      defaultSessionPrefix: "lab-gpu",
      defaultQueue: ["G4", "L4"],
      sniper: { lockMaxHours: 12, lockMaxCu: 200 },
      lock: { autoRelay: true, relayLeadHours: 2 },
    },
    { projectRoot: tmpDir, env: baseEnv }
  );
  assert.equal(saved.restartRequired, false);
  assert.equal(saved.config.defaultSessionPrefix, "lab-gpu");
  assert.deepEqual(saved.config.defaultQueue, ["G4", "L4"]);
  assert.equal(saved.config.sniper.lockMaxHours, 12);
  assert.equal(saved.config.lock.autoRelay, true);

  const byPath = setConfigValueByPath("port", "48888", { projectRoot: tmpDir, env: baseEnv });
  assert.equal(byPath.restartRequired, true);
  assert.ok(byPath.restartFields.includes("port"));
  assert.equal(byPath.fileConfig.port, 48888);

  const withEnvOverride = loadConfigDetails({
    projectRoot: tmpDir,
    env: { ...baseEnv, COLAB_HUB_PORT: "49999", COLAB_HUB_DISABLE_NOTIFY: "1" },
  });
  assert.equal(withEnvOverride.config.port, 49999);
  assert.equal(withEnvOverride.config.notifications.desktop, false);
  assert.ok(withEnvOverride.envOverrides.some((x) => x.envVar === "COLAB_HUB_PORT"));

  const resetRes = resetConfig({ projectRoot: tmpDir, env: baseEnv });
  assert.equal(resetRes.fileConfig.port, 47920);
  assert.equal(resetRes.fileConfig.defaultSessionPrefix, "gpu-hub");

  // C. Automated setup.mjs: dry-run + isolated unattended temp-dir run
  const runNodeScript = (scriptArgs, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, scriptArgs, {
      cwd: ROOT,
      env: { ...process.env, COLAB_HUB_NO_DOTENV: "1", ...extraEnv },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });

  const setupDry = await runNodeScript([
    path.join(ROOT, "scripts", "setup.mjs"),
    "--yes",
    "--dry-run",
    "--data-dir",
    path.join(tmpDir, "dry-data"),
    "--port",
    "48123",
    "--queue",
    "G4,L4",
    "--auto-relay",
  ]);
  assert.equal(setupDry.code, 0, `setup --dry-run failed: ${setupDry.err}`);
  assert.match(setupDry.out, /"port":\s*48123/);
  assert.equal(fs.existsSync(path.join(tmpDir, "dry-data", "config.json")), false, "dry-run must not write files");

  const setupDataDir = path.join(tmpDir, "setup-data");
  const setupRun = await runNodeScript([
    path.join(ROOT, "scripts", "setup.mjs"),
    "--yes",
    "--data-dir",
    setupDataDir,
    "--port",
    "48234",
    "--queue",
    "H100,L4",
    "--session-prefix",
    "ml-node",
    "--max-hours",
    "10",
    "--max-cu",
    "180",
    "--auto-relay",
    "--no-deploy",
    "--no-start",
    "--skip-install",
    "--skip-build",
    "--skip-verify",
  ]);
  assert.equal(setupRun.code, 0, `setup --yes failed: ${setupRun.err}\n${setupRun.out}`);
  const writtenCfgPath = path.join(setupDataDir, "config.json");
  assert.ok(fs.existsSync(writtenCfgPath), "setup --yes must write config.json");
  const writtenCfg = JSON.parse(fs.readFileSync(writtenCfgPath, "utf8"));
  assert.equal(writtenCfg.port, 48234);
  assert.deepEqual(writtenCfg.defaultQueue, ["H100", "L4"]);
  assert.equal(writtenCfg.defaultSessionPrefix, "ml-node");
  assert.equal(writtenCfg.sniper.lockMaxHours, 10);
  assert.equal(writtenCfg.lock.autoRelay, true);

  // D. Daemon live config endpoints (GET /api/config + save_config hot apply + reset_config)
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mock = createMockColab(tmpDir);
  const daemonProc = spawn(process.execPath, [path.join(DIST_DIR, "server", "daemon.mjs")], {
    env: {
      ...process.env,
      COLAB_HUB_DATA_DIR: dataDir,
      COLAB_HUB_PORT: String(port),
      COLAB_HUB_NO_DOTENV: "1",
      COLAB_HUB_SKIP_BOOT_REFRESH: "1",
      COLAB_HUB_DISABLE_NOTIFY: "1",
      COLAB_BIN: mock.binPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => {
    try { daemonProc.kill("SIGTERM"); } catch { /* ignore */ }
  });

  await waitFor(async () => {
    try {
      const r = await fetchJson(`${baseUrl}/api/health`);
      return r.ok && r.json?.ok ? r.json : null;
    } catch {
      return null;
    }
  }, 10000);

  const cfgGet = await fetchJson(`${baseUrl}/api/config`);
  assert.equal(cfgGet.status, 200);
  assert.equal(cfgGet.json.config.port, port);

  const cfgSave = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "save_config",
      config: {
        defaultSessionPrefix: "train-box",
        defaultQueue: ["L4", "T4"],
        theme: "dark",
        sniper: { lockMaxHours: 6, lockMaxCu: 60 },
      },
    }),
  });
  assert.equal(cfgSave.status, 200);
  assert.equal(cfgSave.json.ok, true);
  assert.equal(cfgSave.json.restartRequired, false);
  assert.equal(cfgSave.json.state.suggestedSessionName, "train-box-1");
  assert.deepEqual(cfgSave.json.config.defaultQueue, ["L4", "T4"]);
  assert.equal(cfgSave.json.config.theme, "dark");

  const cfgReset = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "reset_config" }),
  });
  assert.equal(cfgReset.status, 200);
  assert.equal(cfgReset.json.state.suggestedSessionName, "gpu-hub-1");

  await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "shutdown" }),
  });

  // E. Automated secret scanner must pass cleanly on repository files
  const secScan = await runNodeScript([path.join(ROOT, "scripts", "check-secrets.mjs")]);
  assert.equal(secScan.code, 0, `check-secrets failed: ${secScan.err}\n${secScan.out}`);
});

test("6. 免命令行可视化 Google 账号登录、一键切号、错码容错与取消闭环 E2E（零算力 Mock）", async (t) => {
  // Unit checks for OAuth URL / whoami / auth-required output parsers
  const url = extractOAuthUrl("  https://accounts.google.com/o/oauth2/auth?response_type=code&state=xyz\nAfter approving");
  assert.equal(url, "https://accounts.google.com/o/oauth2/auth?response_type=code&state=xyz");
  assert.equal(isAuthRequiredOutput("EOFError: EOF when reading a line"), true);
  assert.equal(isAuthRequiredOutput("To authorize colab-cli, visit this URL"), true);
  const who = parseWhoami("Auth provider: oauth2\nEmail:         member@example.com\nExpires in:    58m\n");
  assert.equal(who.provider, "oauth2");
  assert.equal(who.email, "member@example.com");
  assert.equal(who.expiresIn, "58m");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "colab-hub-auth-e2e-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mock = createMockColab(tmpDir);

  const daemonProc = spawn(process.execPath, [path.join(DIST_DIR, "server", "daemon.mjs")], {
    env: {
      ...process.env,
      COLAB_HUB_DATA_DIR: dataDir,
      COLAB_HUB_PORT: String(port),
      COLAB_HUB_NO_DOTENV: "1",
      COLAB_HUB_SKIP_BOOT_REFRESH: "1",
      COLAB_HUB_DISABLE_NOTIFY: "1",
      COLAB_BIN: mock.binPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  t.after(() => {
    try { daemonProc.kill("SIGTERM"); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await waitFor(async () => {
    try {
      const r = await fetchJson(`${baseUrl}/api/health`);
      return r.ok && r.json?.ok ? r.json : null;
    } catch {
      return null;
    }
  }, 10000);

  // 1. Check initial authenticated account via whoami
  const st0 = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_status" }),
  });
  assert.equal(st0.status, 200);
  assert.equal(st0.json.auth.status, "authenticated");
  assert.equal(st0.json.auth.email, "old-member@example.com");

  // 2. One-click switch account (logout + start interactive OAuth flow -> returns real authUrl)
  const sw = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_start_login", switchAccount: true }),
  });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.auth.status, "awaiting_code");
  assert.match(sw.json.auth.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);

  // 3. Invalid code produces friendly error without hanging
  const badSub = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_submit_code", code: "BAD_CODE" }),
  });
  assert.equal(badSub.status, 400);
  assert.equal(badSub.json.ok, false);
  assert.match(badSub.json.error, /无效|过期/);

  // 4. Restart login & submit valid code -> switches to new-member@example.com & refreshes 5000 CU balance!
  const sw2 = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_start_login" }),
  });
  assert.equal(sw2.status, 200);
  assert.equal(sw2.json.auth.status, "awaiting_code");

  const okSub = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_submit_code", code: "4/0A_MOCK_VALID_CODE" }),
  });
  assert.equal(okSub.status, 200);
  assert.equal(okSub.json.ok, true);
  assert.equal(okSub.json.auth.status, "authenticated");
  assert.equal(okSub.json.auth.email, "new-member@example.com");
  assert.equal(okSub.json.auth.authUrl, null);
  assert.equal(okSub.json.state.usage.balance, 5000);

  // 5. Start switch then cancel cleanly
  const sw3 = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_start_login", switchAccount: true }),
  });
  assert.equal(sw3.json.auth.status, "awaiting_code");

  const cancelRes = await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "auth_cancel_login" }),
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.auth.status, "unauthenticated");
  assert.equal(cancelRes.json.auth.authUrl, null);

  // 6. Verify state.json on disk NEVER persists OAuth URLs or codes
  const stateDisk = fs.readFileSync(path.join(dataDir, "state.json"), "utf8");
  assert.equal(stateDisk.includes("4/0A_MOCK_VALID_CODE"), false, "state.json must never store auth codes");
  assert.equal(stateDisk.includes("accounts.google.com/o/oauth2"), false, "state.json must never persist auth URLs");

  await fetchJson(`${baseUrl}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "shutdown" }),
  });
});
