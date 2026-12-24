#!/usr/bin/env node
// 自有“持续存在”守护器（替代 DSH 生态的第三方 dsh-autostart / dsh-launch）
// 用法：node ops/alice-supervisor.mjs -- opencode serve --port 4199 --hostname 127.0.0.1
// 行为：拉起子进程；发现退出则立即重启（带 0.5s 退避）；记录恢复耗时到 ops/supervisor.log
import { spawn } from "node:child_process";
import fs from "node:fs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const cmd = sep >= 0 ? argv.slice(sep + 1) : argv;
if (cmd.length === 0) {
  console.error("usage: alice-supervisor.mjs -- <command> [args...]");
  process.exit(2);
}
const LOG = process.env.SUPERVISOR_LOG || "ops/supervisor.log";
const BACKOFF_MS = Number(process.env.SUPERVISOR_BACKOFF_MS || 500);

function log(obj) {
  fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
}

let child = null;
let shuttingDown = false;
let restarts = 0;
let lastStart = 0;

function start() {
  lastStart = Date.now();
  child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
  log({ event: "child.start", pid: child.pid, cmd: cmd.join(" ") });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    restarts++;
    log({ event: "child.exit", code, signal, restarts, uptimeMs: Date.now() - lastStart });
    setTimeout(start, BACKOFF_MS);
  });
}

process.on("SIGTERM", () => {
  shuttingDown = true;
  child?.kill("SIGTERM");
  log({ event: "supervisor.stop" });
  setTimeout(() => process.exit(0), 300);
});
process.on("SIGINT", () => process.emit("SIGTERM"));

start();