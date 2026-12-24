// 崩溃恢复实测：守护一个会“上线→被杀→重启”的子进程，测量恢复耗时；并确认人格文件在重启后完好
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = path.join(ROOT, ".alice");
const PORT = 4198;
const LOG = path.join(ROOT, "verify", "supervisor.log");
fs.writeFileSync(LOG, "");

// 子进程：一个极小的健康检查服务
fs.writeFileSync(
  path.join(ROOT, "verify", "flaky-child.mjs"),
  `import http from "node:http";\nhttp.createServer((q,s)=>{s.end("ok")}).listen(${PORT}, "127.0.0.1", ()=>console.log("CHILD_UP"));\n`,
);

const healthy = () =>
  new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(300, () => {
      req.destroy();
      resolve(false);
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealthy(timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await healthy()) return Date.now() - t0;
    await sleep(40);
  }
  return -1;
}
function childPids() {
  const out = fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8") : "";
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.event === "child.start")
    .map((e) => e.pid);
}

const before = fs.existsSync(path.join(HOME, "traits.json")) ? fs.readFileSync(path.join(HOME, "traits.json"), "utf8") : "";
const sup = spawn("node", ["ops/alice-supervisor.mjs", "--", "node", "verify/flaky-child.mjs"], {
  cwd: ROOT,
  env: { ...process.env, SUPERVISOR_LOG: LOG },
  stdio: ["ignore", "ignore", "inherit"],
});

const results = [];
try {
  const t1 = await waitHealthy();
  results.push({ id: "S1", name: "守护器拉起子进程并就绪", pass: t1 >= 0, detail: `${t1}ms` });
  // 模拟崩溃：杀掉当前子进程
  const pids = childPids();
  const victim = pids[pids.length - 1];
  const killAt = Date.now();
  process.kill(victim, "SIGKILL");
  const t2 = await waitHealthy();
  const recovery = Date.now() - killAt;
  results.push({ id: "S2", name: "子进程被 SIGKILL 后自动重启并恢复健康", pass: t2 >= 0 && recovery < 3000, detail: `recovery=${recovery}ms (重启后健康耗时 ${t2}ms)` });
  const events = fs.readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  results.push({ id: "S3", name: "重启事件写入守护日志（exit→start）", pass: events.some((e) => e.event === "child.exit") && events.filter((e) => e.event === "child.start").length >= 2, detail: `starts=${events.filter((e) => e.event === "child.start").length}` });
  const after = fs.existsSync(path.join(HOME, "traits.json")) ? fs.readFileSync(path.join(HOME, "traits.json"), "utf8") : "";
  results.push({ id: "S4", name: "进程重启后人格文件完好（traits.json 未被触碰）", pass: before === after, detail: `sha≈${(after.length ? after.length : 0)} chars` });
} finally {
  sup.kill("SIGTERM");
  for (const pid of childPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id}  ${r.name}  — ${r.detail}`);
fs.writeFileSync(path.join(ROOT, "verify", "supervisor-results.json"), JSON.stringify({ ts: new Date().toISOString(), results }, null, 2));
process.exitCode = results.every((r) => r.pass) ? 0 : 1;