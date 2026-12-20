import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

import { loadConfigDetails } from "./src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, "dist");
const DIST_SERVER_DIR = path.join(DIST_DIR, "server");
const configDetails = loadConfigDetails({ projectRoot: __dirname });
const PLUGIN_DIR = configDetails.resolvedPluginDir;
const SHOULD_DEPLOY = process.argv.includes("--deploy");

fs.mkdirSync(DIST_DIR, { recursive: true });
fs.mkdirSync(DIST_SERVER_DIR, { recursive: true });

// 1. Bundle UI JS (includes @modelcontextprotocol/ext-apps for MCP App mode, auto-falls back to HTTP in Web mode)
const jsBuild = await esbuild.build({
  entryPoints: [path.join(__dirname, "ui", "main.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const bundledJs = jsBuild.outputFiles[0].text;
const tokensCss = fs.readFileSync(path.join(__dirname, "ui", "styles", "tokens.css"), "utf8");
const motionCss = fs.readFileSync(path.join(__dirname, "ui", "styles", "motion.css"), "utf8");
const stylesCss = fs.readFileSync(path.join(__dirname, "ui", "styles.css"), "utf8");
const cssText = `${tokensCss}\n${stylesCss}\n${motionCss}`;
const templateHtml = fs.readFileSync(path.join(__dirname, "ui", "index.html"), "utf8");
const logoSvg = fs.readFileSync(path.join(__dirname, "assets", "logo.svg"), "utf8");
const logoDataMatch = logoSvg.match(/href="(data:image\/[^"]+)"/);
const logoDataUri = logoDataMatch
  ? logoDataMatch[1]
  : `data:image/svg+xml;base64,${Buffer.from(logoSvg, "utf8").toString("base64")}`;

const uiHash = crypto
  .createHash("sha256")
  .update(cssText)
  .update(bundledJs)
  .update(templateHtml)
  .digest("hex")
  .slice(0, 6);

function makeSingleFileHtml(mode) {
  return templateHtml
    .replace("/*__INLINE_CSS__*/", () => cssText)
    .replaceAll("__LOGO_DATA_URI__", () => logoDataUri)
    .replace("/*__APP_MODE__*/", () => `window.__COLAB_HUB_MODE__ = ${JSON.stringify(mode)}; window.__COLAB_HUB_UI_HASH__ = ${JSON.stringify(uiHash)};`)
    .replace("/*__INLINE_JS__*/", () => bundledJs);
}

const mcpHtml = makeSingleFileHtml("mcp");
const webHtml = makeSingleFileHtml("web");

fs.writeFileSync(path.join(DIST_DIR, "mcp-app.html"), mcpHtml, "utf8");
fs.writeFileSync(path.join(DIST_DIR, "web-app.html"), webHtml, "utf8");

console.log(`Built dist/mcp-app.html (${(Buffer.byteLength(mcpHtml) / 1024).toFixed(1)} KB)`);
console.log(`Built dist/web-app.html (${(Buffer.byteLength(webHtml) / 1024).toFixed(1)} KB)`);

// 2. Bundle self-contained Node ESM runtime into dist/server/ (zero node_modules dependency)
await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "mcp-server.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  minify: true,
  banner: {
    js: 'import { createRequire as __colabCreateRequire } from "node:module"; const require = __colabCreateRequire(import.meta.url);',
  },
  outfile: path.join(DIST_SERVER_DIR, "mcp-server.mjs"),
});

await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "daemon.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  minify: true,
  outfile: path.join(DIST_SERVER_DIR, "daemon.mjs"),
});

await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "cli.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  minify: true,
  outfile: path.join(DIST_SERVER_DIR, "cli.mjs"),
});

function makeGenericCmdWrapper(relativeEntry) {
  return [
    "@echo off",
    "setlocal",
    'if defined COLAB_HUB_NODE_EXE if exist "%COLAB_HUB_NODE_EXE%" (',
    `  "%COLAB_HUB_NODE_EXE%" "%~dp0${relativeEntry}" %*`,
    "  exit /b %ERRORLEVEL%",
    ")",
    `node "%~dp0${relativeEntry}" %*`,
    "",
  ].join("\r\n");
}

function makeLocalPluginCmdWrapper(relativeEntry) {
  return [
    "@echo off",
    "setlocal",
    'if defined COLAB_HUB_NODE_EXE if exist "%COLAB_HUB_NODE_EXE%" (',
    `  "%COLAB_HUB_NODE_EXE%" "%~dp0${relativeEntry}" %*`,
    "  exit /b %ERRORLEVEL%",
    ")",
    "where node >nul 2>nul",
    "if %ERRORLEVEL%==0 (",
    `  node "%~dp0${relativeEntry}" %*`,
    "  exit /b %ERRORLEVEL%",
    ")",
    `if exist "${process.execPath}" (`,
    `  "${process.execPath}" "%~dp0${relativeEntry}" %*`,
    ") else (",
    `  node "%~dp0${relativeEntry}" %*`,
    ")",
    "",
  ].join("\r\n");
}

function makeGenericPosixWrapper(relativeEntry) {
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'NODE_BIN="${COLAB_HUB_NODE_EXE:-node}"',
    `exec "$NODE_BIN" "$DIR/${relativeEntry}" "$@"`,
    "",
  ].join("\n");
}

// Generic portable wrappers inside dist/ (self-contained, zero personal paths)
fs.writeFileSync(path.join(DIST_DIR, "colab-hub.cmd"), makeGenericCmdWrapper("server\\cli.mjs"), "utf8");
const distPosixCli = path.join(DIST_DIR, "colab-hub");
fs.writeFileSync(distPosixCli, makeGenericPosixWrapper("server/cli.mjs"), "utf8");
try { fs.chmodSync(distPosixCli, 0o755); } catch { /* ignore on Windows */ }
console.log(`Built dist/server/{mcp-server,daemon,cli}.mjs + dist/colab-hub(.cmd)`);

if (!SHOULD_DEPLOY) {
  console.log("Local build complete (global plugin dir untouched). Run `npm run deploy` to deploy.");
  process.exit(0);
}

// 3. Deploy self-contained portable plugin bundle to configured Antigravity plugin dir
function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

const PLUGIN_SERVER_DIR = path.join(PLUGIN_DIR, "server");
const PLUGIN_DIST_DIR = path.join(PLUGIN_DIR, "dist");
fs.mkdirSync(PLUGIN_SERVER_DIR, { recursive: true });
fs.mkdirSync(PLUGIN_DIST_DIR, { recursive: true });

const pluginSrc = path.join(__dirname, "plugin-files");
const deployedMcpConfig = {
  mcpServers: {
    "colab-gpu-hub": {
      command: "node",
      args: [
        "${PLUGIN_ROOT}/server/mcp-server.mjs",
        "--source-ai",
        configDetails.config.sourceAi || "Antigravity",
      ],
      env: {
        COLAB_HUB_PORT: String(configDetails.config.port || 47920),
      },
    },
  },
};

copyFileEnsure(path.join(pluginSrc, "plugin.json"), path.join(PLUGIN_DIR, "plugin.json"));
fs.writeFileSync(path.join(PLUGIN_DIR, "mcp_config.json"), JSON.stringify(deployedMcpConfig, null, 2) + "\n", "utf8");
copyFileEnsure(path.join(pluginSrc, "README.md"), path.join(PLUGIN_DIR, "README.md"));
copyFileEnsure(path.join(pluginSrc, "rules", "AGENTS.md"), path.join(PLUGIN_DIR, "rules", "AGENTS.md"));
copyFileEnsure(path.join(pluginSrc, "skills", "colab-gpu-hub", "SKILL.md"), path.join(PLUGIN_DIR, "skills", "colab-gpu-hub", "SKILL.md"));
copyFileEnsure(path.join(__dirname, "assets", "logo.svg"), path.join(PLUGIN_DIR, "assets", "logo.svg"));
copyFileEnsure(path.join(DIST_DIR, "mcp-app.html"), path.join(PLUGIN_DIST_DIR, "mcp-app.html"));
copyFileEnsure(path.join(DIST_DIR, "web-app.html"), path.join(PLUGIN_DIST_DIR, "web-app.html"));
copyFileEnsure(path.join(DIST_SERVER_DIR, "mcp-server.mjs"), path.join(PLUGIN_SERVER_DIR, "mcp-server.mjs"));
copyFileEnsure(path.join(DIST_SERVER_DIR, "daemon.mjs"), path.join(PLUGIN_SERVER_DIR, "daemon.mjs"));
copyFileEnsure(path.join(DIST_SERVER_DIR, "cli.mjs"), path.join(PLUGIN_SERVER_DIR, "cli.mjs"));
fs.writeFileSync(path.join(PLUGIN_DIR, "colab-hub.cmd"), makeLocalPluginCmdWrapper("server\\cli.mjs"), "utf8");
const pluginPosixCli = path.join(PLUGIN_DIR, "colab-hub");
copyFileEnsure(distPosixCli, pluginPosixCli);
try { fs.chmodSync(pluginPosixCli, 0o755); } catch { /* ignore on Windows */ }

const cliHint = process.platform === "win32"
  ? `"${path.join(PLUGIN_DIR, "colab-hub.cmd")}" reload`
  : `"${pluginPosixCli}" reload`;
console.log(`Deployed portable Antigravity plugin to ${PLUGIN_DIR}`);
console.log(`Next: run ${cliHint} to hot-reload the running daemon losslessly.`);
