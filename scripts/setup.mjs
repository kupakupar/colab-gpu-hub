#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { detectColabBin } from "../src/colab-cli.mjs";
import {
  formatDotEnvFromConfig,
  loadConfigDetails,
  normalizeConfig,
  saveConfig,
} from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const HELP_TEXT = `Colab GPU Hub 全自动化安装与配置向导

用法：
  npm run setup                         # 交互式引导配置（一路回车即用推荐默认值）
  npm run setup -- --yes                # 全自动无人值守配置 + 安装依赖 + 构建 + 自检
  ./setup.ps1 [参数]                    # Windows 一键入口
  ./setup.sh [参数]                     # macOS / Linux 一键入口

常用参数：
  -y, --yes                   非交互全自动模式（跳过提问，使用默认值或命令行指定参数）
  --dry-run                   仅校验并预览将生成的配置，不写文件、不执行安装/部署/启动
  --host <addr>               守护进程监听地址（默认 127.0.0.1）
  --port <num>                守护进程服务端口（默认 47920）
  --data-dir <path>           数据目录（默认 ~/.colab-gpu-hub）
  --colab-bin <path>          colab CLI 可执行文件路径（留空自动探测）
  --colab-auth <oauth2|adc>   colab 认证策略（默认 oauth2，无头服务器可选 adc）
  --plugin-dir <path>         Antigravity 插件部署目录（留空使用默认目录）
  --source-ai <name>          默认来源 AI 标识（默认 Antigravity）
  --theme <auto|light|dark>   界面主题（默认 auto）
  --queue <ids>               默认抢卡优先级队列（如 G4,H100,A100_HM）
  --session-prefix <prefix>   默认会话名前缀（默认 gpu-hub）
  --interval <sec>            默认抢卡轮询间隔秒数（5–600，默认 25）
  --rounds <num>              默认最大抢卡轮次（1–500，默认 30）
  --max-hours <hours>         默认最长锁卡小时（0=不限，默认 8）
  --max-cu <cu>               默认单卡 CU 安全阀（0=不限，默认 120）
  --heartbeat <sec>           默认保活心跳周期秒数（30–3600，默认 120）
  --auto-lock / --no-auto-lock    抢到后是否默认自动锁卡（默认开）
  --auto-relay / --no-auto-relay  是否默认开启 24h 到期前自动接力抢新卡（默认关）
  --relay-lead <hours>            自动接力提前小时数（0.5–6，默认 1.5）
  --auto-regrab / --no-auto-regrab 断线是否默认自动重抢（默认关）
  --workdir <dir>             默认远端工作目录（默认 /content）
  --poll-mode <mode>          默认日志拉取模式 download|exec|push（默认 download）
  --desktop-notify / --no-notify  是否开启 24h 接力桌面通知（默认开）
  --write-env                 同时在项目根目录生成 .env 文件
  --install-colab             若未检测到 colab CLI，自动通过 uv / pip 安装 google-colab-cli
  --deploy / --no-deploy      是否部署到 Antigravity 插件目录
  --start / --no-start        完成后是否启动（或无损热重载）后台守护进程
  --skip-install              跳过 npm install
  --skip-build                跳过 npm run build
  --skip-verify               跳过 npm run verify
  -h, --help                  显示本帮助信息
`;

function parseArgs(argv) {
  const opts = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
      continue;
    }
    if (a === "-y" || a === "--yes") {
      opts.yes = true;
      continue;
    }
    if (a.startsWith("--")) {
      const rawKey = a.slice(2);
      const eq = rawKey.indexOf("=");
      if (eq > 0) {
        opts[rawKey.slice(0, eq)] = rawKey.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (!next || next.startsWith("-")) {
          opts[rawKey] = true;
        } else {
          opts[rawKey] = next;
          i++;
        }
      }
    }
  }
  return opts;
}

function parseBoolOpt(opts, posKey, negKey, fallback) {
  if (opts[negKey]) return false;
  if (opts[posKey] !== undefined) {
    if (opts[posKey] === true) return true;
    const s = String(opts[posKey]).trim().toLowerCase();
    return ["1", "true", "yes", "on", "y"].includes(s);
  }
  return fallback;
}

function runStep(cmd, args, { cwd = ROOT, env = process.env, silent = false } = {}) {
  const isWin = process.platform === "win32";
  const actualCmd = isWin && cmd === "npm" ? "npm.cmd" : cmd;
  const res = spawnSync(actualCmd, args, {
    cwd,
    env,
    stdio: silent ? "pipe" : "inherit",
    shell: isWin && /\.(cmd|bat)$/i.test(actualCmd),
    encoding: "utf8",
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? -1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error?.message || null,
  };
}

function checkCommandExists(cmd) {
  const res = runStep(cmd, ["--version"], { silent: true });
  return res.ok;
}

function checkColabAuth(colabPath, authMode = "oauth2") {
  const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(colabPath);
  const subArgs = authMode === "adc" ? ["--auth", "adc", "usage"] : ["usage"];
  const res = spawnSync(
    isBatch ? (process.env.ComSpec || "cmd.exe") : colabPath,
    isBatch ? ["/d", "/s", "/c", colabPath, ...subArgs] : subArgs,
    {
      encoding: "utf8",
      timeout: 12000,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1", NO_COLOR: "1", TERM: "dumb" },
    }
  );
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  if (res.status === 0 && /Current balance:/i.test(combined)) {
    const m = combined.match(/Current balance:\s*([0-9.]+)\s*compute units/i);
    return { ok: true, balance: m ? m[1] : null };
  }
  return { ok: false, needsLogin: /not authenticated|login|oauth|401|403/i.test(combined) };
}

function tryInstallColabCli() {
  if (checkCommandExists("uv")) {
    console.log("  -> 检测到 uv，正在执行: uv tool install google-colab-cli");
    const r = runStep("uv", ["tool", "install", "google-colab-cli"]);
    if (r.ok) return true;
  }
  const pyCmd = checkCommandExists("python3") ? "python3" : (checkCommandExists("python") ? "python" : null);
  if (pyCmd) {
    console.log(`  -> 正在执行: ${pyCmd} -m pip install --user google-colab-cli`);
    const r = runStep(pyCmd, ["-m", "pip", "install", "--user", "google-colab-cli"]);
    if (r.ok) return true;
  }
  return false;
}

async function promptLine(rl, label, defaultVal) {
  const suffix = defaultVal !== "" && defaultVal !== undefined ? ` [${defaultVal}]` : "";
  const ans = (await rl.question(`  ${label}${suffix}: `)).trim();
  return ans === "" ? String(defaultVal ?? "") : ans;
}

async function promptBool(rl, label, defaultVal) {
  const hint = defaultVal ? "Y/n" : "y/N";
  const ans = (await rl.question(`  ${label} (${hint}): `)).trim().toLowerCase();
  if (!ans) return Boolean(defaultVal);
  return ["y", "yes", "1", "true"].includes(ans);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(HELP_TEXT);
    return;
  }

  const majorNode = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(majorNode) || majorNode < 20) {
    console.error(`错误：需要 Node.js >= 20.0.0，当前版本为 v${process.versions.node}`);
    process.exit(1);
  }

  const nonInteractive = Boolean(opts.yes || opts["dry-run"] || !process.stdin.isTTY);
  const dryRun = Boolean(opts["dry-run"]);

  console.log("============================================================");
  console.log("  Colab GPU Hub · 全自动化配置与初始化向导");
  console.log("============================================================");
  console.log(`运行模式：${dryRun ? "Dry-Run 预览模式（不写盘）" : (nonInteractive ? "无人值守自动模式 (--yes)" : "交互式引导模式")}`);
  console.log(`Node.js ：v${process.versions.node} (${process.platform}/${process.arch})`);

  // 1. Load existing config (so re-runs preserve previous preferences)
  const envForLoad = { ...process.env };
  if (opts["data-dir"]) envForLoad.COLAB_HUB_DATA_DIR = String(opts["data-dir"]);
  const existing = loadConfigDetails({ projectRoot: ROOT, env: envForLoad });
  const baseCfg = existing.fileConfig;

  // 2. Detect colab CLI
  let colabCheck = detectColabBin();
  console.log(
    `colab CLI：${colabCheck.found ? `已检测到 (${colabCheck.path})` : "未检测到 google-colab-cli"}`
  );

  // 3. Build candidate config from existing + CLI flags
  const draft = normalizeConfig({
    ...baseCfg,
    host: opts.host ?? baseCfg.host,
    port: opts.port !== undefined ? Number(opts.port) : baseCfg.port,
    dataDir: opts["data-dir"] !== undefined ? String(opts["data-dir"]) : baseCfg.dataDir,
    colabBin: opts["colab-bin"] !== undefined ? String(opts["colab-bin"]) : baseCfg.colabBin,
    colabAuth: opts["colab-auth"] !== undefined ? String(opts["colab-auth"]) : baseCfg.colabAuth,
    pluginDir: opts["plugin-dir"] !== undefined ? String(opts["plugin-dir"]) : baseCfg.pluginDir,
    sourceAi: opts["source-ai"] ?? baseCfg.sourceAi,
    theme: opts.theme ?? baseCfg.theme,
    defaultQueue: opts.queue !== undefined ? String(opts.queue) : baseCfg.defaultQueue,
    defaultSessionPrefix: opts["session-prefix"] ?? baseCfg.defaultSessionPrefix,
    sniper: {
      ...baseCfg.sniper,
      intervalSec: opts.interval !== undefined ? Number(opts.interval) : baseCfg.sniper.intervalSec,
      maxRounds: opts.rounds !== undefined ? Number(opts.rounds) : baseCfg.sniper.maxRounds,
      autoLock: parseBoolOpt(opts, "auto-lock", "no-auto-lock", baseCfg.sniper.autoLock),
      lockMaxHours: opts["max-hours"] !== undefined ? Number(opts["max-hours"]) : baseCfg.sniper.lockMaxHours,
      lockMaxCu: opts["max-cu"] !== undefined ? Number(opts["max-cu"]) : baseCfg.sniper.lockMaxCu,
    },
    lock: {
      ...baseCfg.lock,
      heartbeatIntervalSec: opts.heartbeat !== undefined ? Number(opts.heartbeat) : baseCfg.lock.heartbeatIntervalSec,
      autoRegrab: parseBoolOpt(opts, "auto-regrab", "no-auto-regrab", baseCfg.lock.autoRegrab),
      autoRelay: parseBoolOpt(opts, "auto-relay", "no-auto-relay", baseCfg.lock.autoRelay),
      relayLeadHours: opts["relay-lead"] !== undefined ? Number(opts["relay-lead"]) : baseCfg.lock.relayLeadHours,
    },
    tasks: {
      ...baseCfg.tasks,
      defaultWorkdir: opts.workdir ?? baseCfg.tasks.defaultWorkdir,
      defaultPollMode: opts["poll-mode"] ?? baseCfg.tasks.defaultPollMode,
    },
    notifications: {
      ...baseCfg.notifications,
      desktop: parseBoolOpt(opts, "desktop-notify", "no-notify", baseCfg.notifications.desktop),
    },
  });

  const antigravityBaseExists = fs.existsSync(path.join(os.homedir(), ".gemini"));
  let shouldWriteEnv = Boolean(opts["write-env"]);
  let shouldInstallColab = Boolean(opts["install-colab"]);
  let shouldDeploy = parseBoolOpt(opts, "deploy", "no-deploy", antigravityBaseExists);
  let shouldStart = parseBoolOpt(opts, "start", "no-start", !dryRun);

  if (!nonInteractive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log("\n[1/3] 基础运行环境（直接回车保留中括号默认值）");
      draft.host = await promptLine(rl, "守护进程监听地址", draft.host);
      draft.port = Number(await promptLine(rl, "守护进程服务端口", draft.port));
      draft.sourceAi = await promptLine(rl, "默认来源 AI 标识", draft.sourceAi);
      draft.theme = await promptLine(rl, "界面主题 (auto/light/dark)", draft.theme);
      draft.colabBin = await promptLine(
        rl,
        "colab CLI 路径（留空自动探测）",
        draft.colabBin || ""
      );
      draft.colabAuth = await promptLine(rl, "colab 认证策略 (oauth2/adc)", draft.colabAuth);

      console.log("\n[2/3] 默认抢卡、锁卡与 24h 接力策略");
      const queueStr = await promptLine(rl, "默认优先卡种队列（逗号分隔）", draft.defaultQueue.join(","));
      draft.defaultQueue = queueStr.split(",").map((s) => s.trim()).filter(Boolean);
      draft.defaultSessionPrefix = await promptLine(rl, "默认会话名前缀", draft.defaultSessionPrefix);
      draft.sniper.lockMaxHours = Number(await promptLine(rl, "默认最长锁卡小时（0=不限）", draft.sniper.lockMaxHours));
      draft.sniper.lockMaxCu = Number(await promptLine(rl, "默认单卡 CU 安全阀（0=不限）", draft.sniper.lockMaxCu));
      draft.lock.autoRelay = await promptBool(rl, "默认开启 24h 到期前自动提前抢接力新卡", draft.lock.autoRelay);
      if (draft.lock.autoRelay) {
        draft.lock.relayLeadHours = Number(await promptLine(rl, "提前接力缓冲小时 (0.5-6)", draft.lock.relayLeadHours));
      }
      draft.notifications.desktop = await promptBool(rl, "开启 24h 接力就绪桌面通知", draft.notifications.desktop);

      console.log("\n[3/3] 自动化任务选项");
      if (!colabCheck.found) {
        shouldInstallColab = await promptBool(rl, "未检测到 colab CLI，是否尝试自动安装 google-colab-cli", true);
      }
      shouldWriteEnv = await promptBool(rl, "同时在项目根目录生成 .env 文件（已加入 .gitignore）", shouldWriteEnv);
      shouldDeploy = await promptBool(
        rl,
        `是否自动部署为 Antigravity 插件 (${existing.resolvedPluginDir})`,
        shouldDeploy
      );
      shouldStart = await promptBool(rl, "完成后自动启动 / 无损热重载本地守护进程", true);
    } finally {
      rl.close();
    }
  }

  const finalConfig = normalizeConfig(draft);

  if (dryRun) {
    console.log("\n[Dry-Run] 校验通过，计划写入的规范化配置：");
    console.log(JSON.stringify({
      ok: true,
      dryRun: true,
      configPath: existing.configPath,
      config: finalConfig,
      actions: {
        writeEnv: shouldWriteEnv,
        installColab: !colabCheck.found && shouldInstallColab,
        npmInstall: !opts["skip-install"] && !fs.existsSync(path.join(ROOT, "node_modules")),
        build: !opts["skip-build"],
        verify: !opts["skip-verify"],
        deploy: shouldDeploy,
        startDaemon: shouldStart,
      },
    }, null, 2));
    return;
  }

  // 4. Optional colab CLI installation
  if (!colabCheck.found && shouldInstallColab) {
    console.log("\n-> 正在安装 google-colab-cli...");
    if (tryInstallColabCli()) {
      colabCheck = detectColabBin();
      console.log(`  安装完成：${colabCheck.found ? colabCheck.path : "请重新打开终端以刷新 PATH"}`);
    } else {
      console.warn("  警告：未能自动安装 google-colab-cli，请手动执行 `uv tool install google-colab-cli` 或 `pip install google-colab-cli`。");
    }
  }

  // 5. Save config.json (and optional .env)
  console.log(`\n-> 正在保存配置至 ${existing.configPath} ...`);
  const saved = saveConfig(finalConfig, { projectRoot: ROOT, env: envForLoad });
  console.log("  配置已原子写入（未触碰现有 state.json 与在线锁卡）。");

  if (shouldWriteEnv) {
    const envPath = path.join(ROOT, ".env");
    fs.writeFileSync(envPath, formatDotEnvFromConfig(saved.savedConfig), "utf8");
    console.log(`  已生成环境变量文件：${envPath}`);
  }

  // 6. Auto npm install if node_modules missing
  if (!opts["skip-install"] && !fs.existsSync(path.join(ROOT, "node_modules"))) {
    console.log("\n-> 检测到尚未安装依赖，正在执行 npm install ...");
    const r = runStep("npm", ["install"]);
    if (!r.ok) {
      console.error("npm install 失败，请检查网络环境后重试。");
      process.exit(1);
    }
  }

  // 7. Build bundle
  if (!opts["skip-build"]) {
    console.log("\n-> 正在构建前端与便携服务端产物 (npm run build) ...");
    const r = runStep("npm", ["run", "build"]);
    if (!r.ok) {
      console.error("构建失败。");
      process.exit(1);
    }
  }

  // 8. Automated verification (zero CU)
  if (!opts["skip-verify"]) {
    console.log("\n-> 正在运行端到端零算力自检 (npm run verify) ...");
    const r = runStep("npm", ["run", "verify"]);
    if (!r.ok) {
      console.error("自动化自检未通过，请排查上方报错信息。");
      process.exit(1);
    }
  }

  // 9. Optional Antigravity plugin deploy
  if (shouldDeploy) {
    console.log("\n-> 正在部署至 Antigravity 插件目录 (npm run deploy) ...");
    const r = runStep("npm", ["run", "deploy"], {
      env: { ...process.env, ...(opts["data-dir"] ? { COLAB_HUB_DATA_DIR: String(opts["data-dir"]) } : {}) },
    });
    if (!r.ok) {
      console.error("插件部署失败。");
      process.exit(1);
    }
  }

  // 10. Optional start / lossless reload daemon
  if (shouldStart) {
    console.log("\n-> 正在启动或无损热重载本地共享守护进程 ...");
    const cliEntry = fs.existsSync(path.join(ROOT, "dist", "server", "cli.mjs"))
      ? path.join(ROOT, "dist", "server", "cli.mjs")
      : path.join(ROOT, "src", "cli.mjs");
    const healthRes = runStep(process.execPath, [cliEntry, "health"], { silent: true });
    if (healthRes.ok) {
      console.log("  检测到守护进程已在运行，执行无损热重载（保留全部在线锁卡）...");
      runStep(process.execPath, [cliEntry, "reload"], { silent: true });
    } else {
      runStep(process.execPath, [cliEntry, "web"], { silent: true });
    }
  }

  // 11. Check Colab OAuth / ADC status (read-only)
  let authNote = "尚未安装 colab CLI，请先运行 `uv tool install google-colab-cli`，然后执行 `colab usage` 触发首次浏览器 OAuth2 授权（或使用 `--auth=adc`）";
  if (colabCheck.found) {
    const auth = checkColabAuth(colabCheck.path, finalConfig.colabAuth);
    if (auth.ok) {
      authNote = `Colab 认证已就绪 [${finalConfig.colabAuth}]${auth.balance ? `（当前余额 ${auth.balance} CU）` : ""}`;
    } else if (finalConfig.colabAuth === "adc") {
      authNote = "已检测到 colab CLI（ADC 模式），请先运行 `gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory` 后用 `colab --auth=adc whoami` 核验";
    } else {
      authNote = "已检测到 colab CLI，但尚未登录或凭证过期：运行 `colab usage`（或 `colab sessions`）即可触发浏览器 OAuth2 授权；切换账号先 `colab logout`，排查权限用 `colab whoami`";
    }
  }

  const publicHost = finalConfig.host === "0.0.0.0" || finalConfig.host === "::" ? "127.0.0.1" : finalConfig.host;
  const webUrl = `http://${publicHost}:${finalConfig.port}`;
  const cliCmd = process.platform === "win32" ? ".\\colab-hub.cmd" : "./colab-hub";

  console.log("\n============================================================");
  console.log("  初始化完成！Colab GPU Hub 已就绪");
  console.log("============================================================");
  console.log(`- 独立网页控制台：${webUrl}`);
  console.log(`- 配置文件路径  ：${saved.configPath}`);
  console.log(`- Colab 认证状态：${authNote}`);
  console.log(`- 常用 CLI 命令 ：`);
  console.log(`    ${cliCmd} status --refresh       # 同步云端算力与在线显卡`);
  console.log(`    ${cliCmd} config show            # 查看当前生效配置`);
  console.log(`    ${cliCmd} config set port 47920  # 修改任意配置项`);
  console.log(`    ${cliCmd} reload                 # 无损热重载守护进程`);
  console.log("- 跨 AI 接入    ：打开控制台点击右上角「复制 AI 接入文案」，粘贴给 Codex / Claude Code 即可免改配置接入。");
}

main().catch((err) => {
  console.error("初始化失败：", err?.message || err);
  process.exit(1);
});
