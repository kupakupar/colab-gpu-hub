#!/usr/bin/env node
import { loadConfigDetails, resetConfig, setConfigValueByPath } from "./config.mjs";
import { callDaemon, DAEMON_BASE, ensureDaemon, getDaemonHealth, isDaemonAlive, reloadDaemon } from "./daemon-client.mjs";

function parseArgs(argv) {
  const cmd = argv[2] || "status";
  const opts = {};
  const pos = [];
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        opts[k] = true;
      } else {
        opts[k] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd, opts, pos };
}

async function main() {
  const { cmd, opts, pos } = parseArgs(process.argv);
  const cfgDetails = loadConfigDetails();
  const cfg = cfgDetails.config;
  const sourceAi = opts["source-ai"] || process.env.COLAB_HUB_SOURCE_AI || cfg.sourceAi || "Local CLI";

  if (cmd === "config") {
    const sub = pos[0] || "show";
    if (sub === "path") {
      console.log(cfgDetails.configPath);
      return;
    }
    if (sub === "show") {
      console.log(JSON.stringify({
        ok: true,
        configPath: cfgDetails.configPath,
        fileExists: cfgDetails.fileExists,
        config: cfgDetails.config,
        fileConfig: cfgDetails.fileConfig,
        envOverrides: cfgDetails.envOverrides,
      }, null, 2));
      return;
    }
    if (sub === "set") {
      const key = pos[1];
      const val = pos.slice(2).join(" ");
      if (!key || pos.length < 3) {
        console.error("用法：colab-hub config set <key> <value>（例如 colab-hub config set sniper.lockMaxHours 12）");
        process.exit(1);
      }
      const saved = setConfigValueByPath(key, val);
      if (await isDaemonAlive()) {
        await callDaemon("get_config", {});
      }
      console.log(JSON.stringify({
        ok: true,
        configPath: saved.configPath,
        config: saved.config,
        restartRequired: saved.restartRequired,
        restartFields: saved.restartFields,
      }, null, 2));
      return;
    }
    if (sub === "reset") {
      const res = resetConfig();
      if (await isDaemonAlive()) {
        await callDaemon("get_config", {});
      }
      console.log(JSON.stringify({
        ok: true,
        configPath: res.configPath,
        config: res.config,
        restartRequired: res.restartRequired,
        restartFields: res.restartFields,
      }, null, 2));
      return;
    }
    console.error(`未知 config 子命令 '${sub}'，可用：show | path | set <key> <value> | reset`);
    process.exit(1);
  }

  if (cmd === "web" || cmd === "url") {
    await ensureDaemon();
    console.log(DAEMON_BASE);
    return;
  }

  if (cmd === "health") {
    const h = await getDaemonHealth();
    console.log(JSON.stringify(h || { ok: false, error: "守护进程未运行" }, null, 2));
    if (!h) process.exit(1);
    return;
  }

  if (cmd === "reload") {
    const res = await reloadDaemon();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  let res;
  switch (cmd) {
    case "status":
      res = await callDaemon(opts.refresh ? "refresh" : "get_state", {
        probeNew: Boolean(opts.refresh),
        includeEvents: Boolean(opts.events),
      });
      break;
    case "probe":
      res = await callDaemon("probe_session", {
        sessionName: opts.session || pos[0],
      });
      break;
    case "snipe":
      res = await callDaemon("start_snipe", {
        queue: (opts.queue || pos[0] || cfg.defaultQueue.join(",")).split(",").map((x) => x.trim()).filter(Boolean),
        sessionName: opts.session || undefined,
        intervalSec: opts.interval ? Number(opts.interval) : cfg.sniper.intervalSec,
        maxRounds: opts.rounds ? Number(opts.rounds) : cfg.sniper.maxRounds,
        autoLock: opts["no-lock"] ? false : cfg.sniper.autoLock,
        lockMaxHours: opts["max-hours"] !== undefined ? Number(opts["max-hours"]) : cfg.sniper.lockMaxHours,
        lockMaxCu: opts["max-cu"] !== undefined ? Number(opts["max-cu"]) : cfg.sniper.lockMaxCu,
        sourceAi,
        taskHint: opts.hint || "",
      });
      break;
    case "stop-snipe":
      res = await callDaemon("stop_snipe", { sourceAi });
      break;
    case "lock":
      res = await callDaemon("lock_session", {
        sessionName: opts.session || pos[0],
        reason: opts.reason || "CLI 锁卡保活",
        heartbeatIntervalSec: opts.heartbeat ? Number(opts.heartbeat) : cfg.lock.heartbeatIntervalSec,
        maxHours: opts["max-hours"] !== undefined ? Number(opts["max-hours"]) : 0,
        maxCu: opts["max-cu"] !== undefined ? Number(opts["max-cu"]) : 0,
        extendHours: opts["extend-hours"] ? Number(opts["extend-hours"]) : undefined,
        autoRegrab: opts["auto-regrab"] !== undefined ? (opts["auto-regrab"] !== "false") : undefined,
        autoRelay: opts["no-auto-relay"] ? false : (opts["auto-relay"] !== undefined ? (opts["auto-relay"] !== "false") : undefined),
        relayLeadHours: opts["relay-lead"] !== undefined ? Number(opts["relay-lead"]) : undefined,
        sourceAi,
      });
      break;
    case "update-lock":
      res = await callDaemon("update_lock", {
        sessionName: opts.session || pos[0],
        reason: opts.reason,
        heartbeatIntervalSec: opts.heartbeat ? Number(opts.heartbeat) : undefined,
        maxHours: opts["max-hours"] !== undefined ? Number(opts["max-hours"]) : undefined,
        maxCu: opts["max-cu"] !== undefined ? Number(opts["max-cu"]) : undefined,
        extendHours: opts["extend-hours"] ? Number(opts["extend-hours"]) : undefined,
        autoRegrab: opts["auto-regrab"] !== undefined ? (opts["auto-regrab"] !== "false") : undefined,
        autoRelay: opts["no-auto-relay"] ? false : (opts["auto-relay"] !== undefined ? (opts["auto-relay"] !== "false") : undefined),
        relayLeadHours: opts["relay-lead"] !== undefined ? Number(opts["relay-lead"]) : undefined,
        sourceAi,
      });
      break;
    case "relay":
      res = await callDaemon("relay_session", {
        sessionName: opts.session || pos[0],
        targetSessionName: opts.target || undefined,
        queue: opts.queue ? opts.queue.split(",").map((x) => x.trim()).filter(Boolean) : undefined,
        maxHours: opts["max-hours"] !== undefined ? Number(opts["max-hours"]) : undefined,
        maxCu: opts["max-cu"] !== undefined ? Number(opts["max-cu"]) : undefined,
        sourceAi,
      });
      break;
    case "handoffs":
      res = await callDaemon("get_handoffs", {});
      break;
    case "complete-relay":
      res = await callDaemon("complete_relay", {
        handoffId: opts.id || pos[0] || undefined,
        sourceSession: opts.from || opts.session || undefined,
        stopOldSession: opts["keep-old"] ? false : true,
        forceWithoutTarget: Boolean(opts.force),
        sourceAi,
      });
      break;
    case "unlock":
      res = await callDaemon("unlock_session", {
        sessionName: opts.session || pos[0],
        sourceAi,
      });
      break;
    case "stop":
      res = await callDaemon("stop_session", {
        sessionName: opts.session || pos[0],
        force: Boolean(opts.force),
        sourceAi,
      });
      break;
    case "dispatch":
      res = await callDaemon("dispatch_task", {
        sessionName: opts.session || pos[0],
        title: opts.title || "CLI 派发任务",
        description: opts.desc || "",
        command: opts.cmd || pos.slice(1).join(" "),
        workdir: opts.workdir || cfg.tasks.defaultWorkdir || "/content",
        pollMode: opts["poll-mode"] || cfg.tasks.defaultPollMode || "download",
        sourceAi,
      });
      break;
    case "register-task":
      res = await callDaemon("register_task", {
        id: opts.id,
        sessionName: opts.session || "",
        title: opts.title || "外部任务",
        description: opts.desc || "",
        command: opts.cmd || "",
        status: opts.status || "running",
        progressText: opts.progress || "",
        logPath: opts["log-path"],
        rcPath: opts["rc-path"],
        pollMode: opts["poll-mode"],
        sourceAi,
      });
      break;
    case "update-task":
      res = await callDaemon("update_task", {
        taskId: opts.id || pos[0],
        status: opts.status,
        progressText: opts.progress,
        logTail: opts.log,
      });
      break;
    case "poll-task":
      res = await callDaemon("poll_task", { taskId: opts.id || pos[0] });
      break;
    case "cancel-task":
      res = await callDaemon("cancel_task", {
        taskId: opts.id || pos[0],
        sourceAi,
      });
      break;
    case "delete-task":
      res = await callDaemon("delete_task", { taskId: opts.id || pos[0] });
      break;
    case "clear-tasks":
      res = await callDaemon("clear_finished_tasks", {});
      break;
    default:
      console.log(`Colab GPU Hub CLI v1.1.0 (${DAEMON_BASE})
用法：
  colab-hub status [--refresh] [--events]
  colab-hub health | reload | web
  colab-hub config [show | path | set <key> <value> | reset]
  colab-hub probe <session>
  colab-hub snipe --queue G4,H100,A100_HM [--session gpu-hub-2] [--interval 25] [--rounds 30] [--max-hours 8] [--max-cu 120] [--source-ai Codex]
  colab-hub stop-snipe
  colab-hub lock <session> [--max-hours 23] [--max-cu 120] [--auto-regrab] [--auto-relay] [--relay-lead 1.5] [--source-ai Codex]
  colab-hub update-lock <session> [--extend-hours 4] [--max-hours 23] [--max-cu 400] [--heartbeat 120] [--auto-relay|--no-auto-relay] [--relay-lead 1.5]
  colab-hub relay <session> [--target gpu-hub-2] [--queue G4,H100] [--max-hours 23] [--max-cu 240]
  colab-hub handoffs | complete-relay [handoffId] [--from gpu-hub-1] [--keep-old]
  colab-hub unlock <session>
  colab-hub stop <session> [--force]
  colab-hub dispatch --session <name> --title "任务名" --cmd "python3 train.py" [--poll-mode download|exec|push] [--source-ai Codex]
  colab-hub register-task --session <name> --title "任务名" [--log-path /content/a.log] [--rc-path /content/a.rc] [--source-ai Codex]
  colab-hub update-task <taskId> --status succeeded|failed|running [--progress "..."]
  colab-hub poll-task <taskId> | cancel-task <taskId> | delete-task <taskId> | clear-tasks`);
      return;
  }
  console.log(JSON.stringify(res, null, 2));
  if (res && res.ok === false) process.exit(1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
