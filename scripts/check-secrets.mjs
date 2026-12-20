#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "体检报告", ".colab-gpu-hub"]);
const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".zip", ".pdf"]);
const SAFE_USER_PLACEHOLDERS = new Set([
  "test",
  "dev",
  "user",
  "username",
  "yourname",
  "your-user",
  "example",
  "runner",
  "ubuntu",
  "colab",
  "alice",
  "bob",
  "root",
  "admin",
  "administrator",
  "public",
  "default",
]);
const SAFE_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "users.noreply.github.com",
]);

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getCurrentUsername() {
  try {
    const u = os.userInfo().username || "";
    if (u.length >= 3 && !SAFE_USER_PLACEHOLDERS.has(u.toLowerCase())) {
      return u;
    }
  } catch {
    // ignore
  }
  return null;
}

function buildRules() {
  const rules = [
    {
      name: "google-api-key",
      re: new RegExp("AI" + "za[0-9A-Za-z_-]{35}", "g"),
    },
    {
      name: "google-oauth-token",
      re: new RegExp("(?:ya" + "29\\.[0-9A-Za-z._-]{15,}|4/0A[A-Za-z0-9_-]{20,})", "g"),
    },
    {
      name: "github-token",
      re: new RegExp("(?:gh" + "p_[0-9A-Za-z]{36}|github_" + "pat_[0-9A-Za-z_]{20,}|gh" + "o_[0-9A-Za-z]{36})", "g"),
    },
    {
      name: "api-secret-key",
      re: new RegExp("\\bsk-[A-Za-z0-9_-]{24,}\\b", "g"),
    },
    {
      name: "private-key-block",
      re: new RegExp("-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRI" + "VATE KEY-----", "g"),
    },
    {
      name: "real-colab-endpoint",
      re: /\bgpu-(?:g4|h100|a100|l4|t4)-s-([a-z0-9]{10,})\b/gi,
      filter: (m) => !/(mock|demo|example|aged|test)/i.test(m[1]),
    },
    {
      name: "personal-win-user-path",
      re: /[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)/g,
      filter: (m) => !SAFE_USER_PLACEHOLDERS.has(m[1].toLowerCase()),
    },
    {
      name: "personal-posix-home-path",
      re: /(?:^|[\s"'`(])\/(?:Users|home)\/([A-Za-z0-9._-]+)/g,
      filter: (m) => !SAFE_USER_PLACEHOLDERS.has(m[1].toLowerCase()),
    },
    {
      name: "personal-workspace-path",
      re: /[D-Z]:\\(?:Gemini|Projects|Private)\\/gi,
    },
    {
      name: "private-project-ref",
      re: new RegExp("\\b(?:" + ["spire" + "net", "spire" + "advisor", "spire" + "tactician", "spire-" + "bench"].join("|") + ")\\b", "gi"),
    },
    {
      name: "email-address",
      re: /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
      filter: (m) => !SAFE_EMAIL_DOMAINS.has(m[1].toLowerCase()),
    },
  ];

  const curUser = getCurrentUsername();
  if (curUser) {
    rules.push({
      name: "current-os-username",
      re: new RegExp(`(?<![A-Za-z0-9])${escapeRegex(curUser)}(?![A-Za-z0-9])`, "gi"),
    });
  }
  return rules;
}

function listCandidateFiles() {
  const gitRes = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (gitRes.status === 0 && gitRes.stdout) {
    return gitRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((rel) => {
        const parts = rel.split(/[\\/]/);
        return !parts.some((p) => SKIP_DIRS.has(p));
      });
  }

  const out = [];
  function walk(dir, prefix = "") {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
      else out.push(rel);
    }
  }
  walk(ROOT);
  return out;
}

function scanText(label, content, rules) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 50_000) continue; // skip embedded base64 data URI blobs
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (rule.filter && !rule.filter(m)) continue;
        findings.push({
          location: `${label}:${i + 1}`,
          rule: rule.name,
          sample: m[0].slice(0, 60),
        });
      }
    }
  }
  return findings;
}

function scanGitHistory(branchRef, rules) {
  const findings = [];
  const logArgs = branchRef
    ? ["log", branchRef, "--format=COMMIT %H %an <%ae>", "-p"]
    : ["log", "--format=COMMIT %H %an <%ae>", "-p"];
  const res = spawnSync("git", logArgs, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git log 扫描失败: ${res.stderr || res.status}`);
  }
  const extraRules = [
    ...rules,
    { name: "local-author-email", re: /<[^>\s]+@local>/gi },
  ];
  let currentCommit = "HEAD";
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    if (line.startsWith("COMMIT ")) {
      currentCommit = line.slice(7, 15);
    }
    if (line.length > 50_000) continue;
    for (const rule of extraRules) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (rule.filter && !rule.filter(m)) continue;
        findings.push({
          location: `git:${currentCommit}`,
          rule: rule.name,
          sample: m[0].slice(0, 60),
        });
      }
    }
  }
  return findings;
}

function main() {
  const args = process.argv.slice(2);
  const checkHistory = args.includes("--history");
  const refIdx = args.indexOf("--ref");
  const branchRef = refIdx >= 0 ? args[refIdx + 1] : null;
  const rules = buildRules();

  const files = listCandidateFiles();
  const findings = [];
  let scannedCount = 0;

  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const content = fs.readFileSync(full, "utf8");
    scannedCount++;
    findings.push(...scanText(rel, content, rules));
  }

  if (checkHistory) {
    findings.push(...scanGitHistory(branchRef, rules));
  }

  if (findings.length > 0) {
    console.error(`发现 ${findings.length} 处潜在敏感或个人信息泄露：`);
    for (const f of findings.slice(0, 50)) {
      console.error(`  - [${f.rule}] ${f.location} -> ${f.sample}`);
    }
    if (findings.length > 50) {
      console.error(`  ... 其余 ${findings.length - 50} 条已省略`);
    }
    process.exit(1);
  }

  console.log(
    `防泄密扫描通过：已检查 ${scannedCount} 个仓库文件${checkHistory ? ` 及 Git 历史 (${branchRef || "当前分支"})` : ""}，0 处敏感信息泄露。`
  );
}

main();
