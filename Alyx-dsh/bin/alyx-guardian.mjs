#!/usr/bin/env node
// Alyx 外部守护进程（独立于 DSH 运行；DSH 起不来时仍能工作）。
// 能力：启动并守护 DSH 进程、HTTP 健康探测、失败重启、profile 配置快照/恢复、外部告警（飞书 Webhook / 自定义命令）。
// 用法：
//   node bin/alyx-guardian.mjs run
//   node bin/alyx-guardian.mjs check
//   node bin/alyx-guardian.mjs backup-profile
//   node bin/alyx-guardian.mjs restore-profile [latest|<backupId>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const CLI = path.join(HERE, "alyx.ts");

function argValue(name, fallback) {
  const argv = process.argv.slice(2);
  const pref = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(pref));
  if (hit) return hit.slice(pref.length);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function guardianConfig(overrides = {}) {
  const base = {
    home: path.resolve(argValue("home", process.env.ALYX_HOME || path.join(os.homedir(), ".alyx", "home"))),
    dshHome: path.resolve(argValue("dsh-home", process.env.DSH_HOME || path.join(os.homedir(), ".dsh-home"))),
    profile: argValue("profile", process.env.DSH_PROFILE || "web"),
    dshCmd: argValue("cmd", process.env.ALYX_DSH_CMD || "dsh web"),
    healthUrl: argValue("health-url", process.env.ALYX_DSH_HEALTH_URL ?? "http://127.0.0.1:18799/"),
    stateDir: path.resolve(argValue("state-dir", process.env.ALYX_GUARDIAN_STATE_DIR || path.join(os.homedir(), ".alyx-guardian"))),
    intervalMs: num(argValue("interval", process.env.ALYX_GUARDIAN_INTERVAL_MS), 15000),
    startupGraceMs: num(argValue("startup-grace", process.env.ALYX_GUARDIAN_STARTUP_GRACE_MS), 60000),
    restartDelayMs: num(argValue("restart-delay", process.env.ALYX_GUARDIAN_RESTART_DELAY_MS), 3000),
    maxRestarts: num(argValue("max-restarts", process.env.ALYX_GUARDIAN_MAX_RESTARTS), 5),
    restartWindowMs: num(argValue("restart-window", process.env.ALYX_GUARDIAN_RESTART_WINDOW_MS), 10 * 60 * 1000),
    healthFailThreshold: Math.max(1, num(argValue("health-fails", process.env.ALYX_GUARDIAN_HEALTH_FAILS), 3)),
    feishuWebhook: process.env.ALYX_FEISHU_WEBHOOK || "",
    notifyCmd: process.env.ALYX_GUARDIAN_NOTIFY_CMD || "",
    bun: process.env.ALYX_BUN || "bun",
    noHealth: hasFlag("no-health") || process.env.ALYX_GUARDIAN_NO_HEALTH === "1",
  };
  return { ...base, ...overrides };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function nowStamp() {
  return new Date().toISOString().replace(/[-:.]/g, "");
}

export function guardianLog(cfg, event, data = {}) {
  try {
    ensureDir(cfg.stateDir);
    fs.appendFileSync(path.join(cfg.stateDir, "guardian.log"), JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + "\n", "utf8");
  } catch {
    /* 日志失败不影响守护 */
  }
}

export async function notifyOwner(cfg, message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.error(`[alyx-guardian] ${line}`);
  try {
    ensureDir(cfg.stateDir);
    fs.appendFileSync(path.join(cfg.stateDir, "alerts.log"), line + "\n", "utf8");
  } catch {
    /* ignore */
  }
  guardianLog(cfg, "guardian.alert", { message });
  if (cfg.feishuWebhook) {
    try {
      await fetch(cfg.feishuWebhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ msg_type: "text", content: { text: `Alyx 守护提醒：${message}` } }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (e) {
      guardianLog(cfg, "guardian.alert.feishu_error", { message: String(e?.message ?? e) });
    }
  }
  if (cfg.notifyCmd) {
    try {
      const child = spawn(cfg.notifyCmd, {
        shell: true,
        stdio: "ignore",
        env: { ...process.env, ALYX_GUARDIAN_MESSAGE: message },
      });
      child.unref();
    } catch (e) {
      guardianLog(cfg, "guardian.alert.cmd_error", { message: String(e?.message ?? e) });
    }
  }
}

export function profileDir(cfg) {
  return path.join(cfg.dshHome, "profiles", cfg.profile);
}

function profileBackupsRoot(cfg) {
  return path.join(cfg.stateDir, "profile-backups");
}

export function listProfileBackups(cfg) {
  const root = profileBackupsRoot(cfg);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    } catch {
      /* 跳过不完整备份 */
    }
    if (meta?.id) out.push({ ...meta, dir });
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** 只备份 profile 顶层配置文件（package.json / cordis.patch.yml 等），不拷贝 node_modules。 */
export function backupProfile(cfg, reason = "manual") {
  const src = profileDir(cfg);
  if (!fs.existsSync(src)) return null;
  const root = profileBackupsRoot(cfg);
  ensureDir(root);
  let id = `profile-${nowStamp()}-${String(reason).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24)}`;
  if (fs.existsSync(path.join(root, id))) id += `-${Math.random().toString(36).slice(2, 6)}`;
  const tmp = path.join(root, `.tmp-${id}-${process.pid}`);
  const finalDir = path.join(root, id);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const files = [];
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (!ent.isFile() && !ent.isSymbolicLink()) continue;
    const from = path.join(src, ent.name);
    let st;
    try {
      st = fs.statSync(from);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    fs.copyFileSync(from, path.join(tmp, ent.name));
    files.push(ent.name);
  }
  const meta = { id, createdAt: new Date().toISOString(), reason, source: src, files };
  fs.writeFileSync(path.join(tmp, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, finalDir);
  const all = listProfileBackups(cfg);
  for (const old of all.slice(10)) {
    if (old.dir !== finalDir) fs.rmSync(old.dir, { recursive: true, force: true });
  }
  guardianLog(cfg, "guardian.profile.backup", { id, files: files.length, reason });
  return { ...meta, dir: finalDir };
}

export function restoreProfile(cfg, backupId = "latest") {
  const backups = listProfileBackups(cfg);
  if (backups.length === 0) throw new Error("PROFILE_BACKUP_NOT_FOUND: 没有可用的 profile 备份");
  const target = backupId === "latest" ? backups[0] : backups.find((b) => b.id === backupId);
  if (!target) throw new Error(`PROFILE_BACKUP_NOT_FOUND: ${backupId}`);
  const payload = new Map();
  for (const file of target.files || []) {
    const from = path.join(target.dir, file);
    if (fs.existsSync(from)) payload.set(file, fs.readFileSync(from));
  }
  if (payload.size === 0) throw new Error(`PROFILE_BACKUP_EMPTY: ${target.id}`);
  const safety = backupProfile(cfg, "pre-restore");
  const dst = profileDir(cfg);
  ensureDir(dst);
  for (const [file, buf] of payload) {
    const out = path.join(dst, file);
    const tmp = `${out}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, out);
  }
  guardianLog(cfg, "guardian.profile.restore", { backup: target.id, safety: safety?.id || "", files: [...payload.keys()] });
  return { restored: [...payload.keys()].sort(), backupId: target.id, safetyBackup: safety?.id };
}

export function checkHealth(url, timeoutMs = 3000) {
  if (!url) return Promise.resolve({ ok: false, skipped: true, reason: "no health url" });
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    return Promise.resolve({ ok: false, error: `invalid url: ${e?.message ?? e}` });
  }
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const req = mod.get(u, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: Number(res.statusCode) < 500, statusCode: res.statusCode, url });
    });
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (e) => resolve({ ok: false, error: String(e?.message ?? e), url }));
  });
}

function snapshotPersona(cfg, reason) {
  try {
    const r = spawnSync(cfg.bun, [CLI, "snapshot", "--home", cfg.home, "--reason", reason], {
      cwd: PKG_ROOT,
      encoding: "utf8",
      timeout: 20000,
    });
    if (r.status !== 0) guardianLog(cfg, "guardian.snapshot.error", { reason, code: r.status, stderr: String(r.stderr || "").slice(0, 300) });
    else guardianLog(cfg, "guardian.snapshot.ok", { reason });
  } catch (e) {
    guardianLog(cfg, "guardian.snapshot.error", { reason, message: String(e?.message ?? e) });
  }
}

function safeKill(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
}

/**
 * 常驻守护主循环：
 * - DSH 进程退出后延迟重启；窗口期内超过 maxRestarts 次则尝试恢复 profile 备份并重试一次，仍失败则告警退出。
 * - 健康检查连续失败达到阈值则终止子进程，由退出逻辑重启。
 */
export function runGuardian(cfg) {
  ensureDir(cfg.stateDir);
  fs.mkdirSync(path.dirname(cfg.home), { recursive: true });
  const stateFile = path.join(cfg.stateDir, "state.json");
  let stopping = false;
  let child = null;
  let childStartedAt = 0;
  let restarts = [];
  let healthFails = 0;
  let restoreTried = false;
  let healthTimer = null;
  let restartTimer = null;

  const persist = (extra = {}) => {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString(), restarts, ...extra }, null, 2) + "\n", "utf8");
    } catch {
      /* ignore */
    }
  };

  const backupOnce = () => {
    const existing = listProfileBackups(cfg).filter((b) => b.reason !== "pre-restore");
    if (existing.length === 0) backupProfile(cfg, "guardian-start");
    else backupProfile(cfg, "guardian-start");
    snapshotPersona(cfg, "guardian-start");
  };

  const spawnChild = () => {
    if (stopping) return;
    guardianLog(cfg, "guardian.spawn", { cmd: cfg.dshCmd, attempt: restarts.length + 1 });
    const c = spawn(cfg.dshCmd, { shell: true, stdio: "inherit", env: process.env });
    child = c;
    childStartedAt = Date.now();
    healthFails = 0;
    c.on("error", (e) => guardianLog(cfg, "guardian.spawn.error", { message: String(e?.message ?? e) }));
    c.on("exit", (code, signal) => {
      guardianLog(cfg, "guardian.exit", { code, signal, uptimeMs: Date.now() - childStartedAt });
      if (child === c) child = null;
      if (stopping) return;
      handleCrash(`exit:${code ?? signal ?? "unknown"}`);
    });
  };

  const handleCrash = (reason) => {
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < cfg.restartWindowMs);
    restarts.push(now);
    if (restarts.length > cfg.maxRestarts) {
      if (!restoreTried) {
        const backups = listProfileBackups(cfg).filter((b) => b.reason !== "pre-restore");
        const target = backups[backups.length - 1]; // 最早的一份：更接近已知可用配置
        if (target) {
          try {
            restoreProfile(cfg, target.id);
            restoreTried = true;
            restarts = [];
            notifyOwner(cfg, `DSH 连续异常（${reason}），已恢复 profile 配置备份 ${target.id} 并重试一次。`);
            restartTimer = setTimeout(spawnChild, cfg.restartDelayMs);
            return;
          } catch (e) {
            guardianLog(cfg, "guardian.profile.restore_error", { message: String(e?.message ?? e) });
          }
        }
      }
      persist({ gaveUp: true, lastFailureAt: new Date().toISOString(), reason });
      notifyOwner(cfg, `DSH 连续启动失败（${reason}），已停止自动重启，请人工检查。`);
      stopping = true;
      if (healthTimer) clearInterval(healthTimer);
      process.exitCode = 2;
      setTimeout(() => process.exit(2), 20);
      return;
    }
    persist({ lastFailureAt: new Date().toISOString(), reason });
    restartTimer = setTimeout(spawnChild, cfg.restartDelayMs);
  };

  const scheduleHealth = () => {
    if (cfg.noHealth || !cfg.healthUrl) return;
    healthTimer = setInterval(async () => {
      if (stopping || !child) return;
      if (Date.now() - childStartedAt < cfg.startupGraceMs) return;
      const r = await checkHealth(cfg.healthUrl);
      if (r.ok) {
        if (healthFails > 0) guardianLog(cfg, "guardian.healthy", { statusCode: r.statusCode });
        healthFails = 0;
        return;
      }
      healthFails++;
      guardianLog(cfg, "guardian.health.fail", { fails: healthFails, ...r });
      if (healthFails >= cfg.healthFailThreshold) {
        healthFails = 0;
        notifyOwner(cfg, `DSH 健康检查连续失败，正在重启（${r.error || `HTTP ${r.statusCode}`}）。`);
        const c = child;
        safeKill(c, "SIGTERM");
        setTimeout(() => safeKill(c, "SIGKILL"), 5000).unref?.();
      }
    }, cfg.intervalMs);
  };

  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    guardianLog(cfg, "guardian.stop", { signal });
    if (healthTimer) clearInterval(healthTimer);
    if (restartTimer) clearTimeout(restartTimer);
    safeKill(child, "SIGTERM");
    setTimeout(() => process.exit(0), 50);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  backupOnce();
  spawnChild();
  scheduleHealth();
  persist();
}

async function main() {
  const cmd = process.argv[2] || "help";
  const cfg = guardianConfig();
  if (cmd === "run") {
    runGuardian(cfg);
  } else if (cmd === "check") {
    const r = await checkHealth(cfg.healthUrl);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "backup-profile") {
    const r = backupProfile(cfg, "manual");
    console.log(JSON.stringify(r, null, 2));
    process.exit(r ? 0 : 1);
  } else if (cmd === "restore-profile") {
    const target = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "latest";
    console.log(JSON.stringify(restoreProfile(cfg, target), null, 2));
  } else if (cmd === "list-profile-backups") {
    console.log(JSON.stringify(listProfileBackups(cfg), null, 2));
  } else {
    console.log(`alyx-guardian — DSH 外部守护
  run                         启动并守护 DSH（默认 ALYX_DSH_CMD="dsh web"）
  check                       单次 HTTP 健康检查
  backup-profile              备份 $DSH_HOME/profiles/<profile> 顶层配置
  restore-profile [latest|<id>] 恢复 profile 备份（恢复前自动留安全备份）
  list-profile-backups        列出 profile 备份

环境变量：
  ALYX_HOME, DSH_HOME, DSH_PROFILE, ALYX_DSH_CMD, ALYX_DSH_HEALTH_URL,
  ALYX_GUARDIAN_STATE_DIR, ALYX_GUARDIAN_INTERVAL_MS, ALYX_GUARDIAN_STARTUP_GRACE_MS,
  ALYX_GUARDIAN_MAX_RESTARTS, ALYX_FEISHU_WEBHOOK, ALYX_GUARDIAN_NOTIFY_CMD`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("ERROR:", e?.message ?? e);
    process.exit(1);
  });
}