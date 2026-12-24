// 压力测试：topP 代理吞吐/延迟/并发、记忆规模召回、并发 DSH 真实进程
// 运行：node test/stress.mjs
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startTopPProxy } from "../src/top-p-proxy.ts";
import { audit } from "../src/store.ts";
import { initPersona } from "../src/init.ts";
import { listTier, recall, addMemory, selectWithinBudget, TIER_CONFIG } from "../src/memory.ts";
import { buildCapsule } from "../src/capsule.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const VERIFY = path.join(ROOT, "verify");
const RUN = path.join(VERIFY, "stress-run");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "alice-stress-"));
const DSH_BIN = process.env.DSH_BIN || "/home/user/.dsh-runtime/bin/dsh";
const DSH_HOME = process.env.DSH_HOME || "/home/user/.dsh-home";
const EXTRA_PATH = process.env.DSH_PATH || "/home/user/.dsh-runtime/bin:/opt/nodejs/24/bin";
const results = [];
const metrics = {};
function check(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail: String(detail).slice(0, 700) });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + String(detail).slice(0, 180) : ""}`);
}
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return Math.round(a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] * 100) / 100;
};
const summary = (arr) => ({ n: arr.length, p50: pct(arr, 0.5), p95: pct(arr, 0.95), p99: pct(arr, 0.99), max: arr.length ? Math.round(Math.max(...arr) * 100) / 100 : 0 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function httpReq(port, body, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const t0 = performance.now();
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/chat/completions", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-alice-session-id": body.__sid || "default" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, ms: performance.now() - t0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(timeout, () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e) => reject(Object.assign(e, { ms: performance.now() - t0 })));
    req.end(raw);
  });
}

fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(RUN, { recursive: true });

// ───────────── 1. topP 代理压力：1000 请求 / 并发 50 ─────────────
const upLog = [];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    upLog.push({ top_p: body.top_p, tag: body.tag, delay: body.delay, len: raw.length, model: body.model });
    const respond = () => {
      if (body.delay) setTimeout(() => respond0(), body.delay);
      else respond0();
    };
    const respond0 = () => {
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ST:" + body.tag } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "OK:" + body.tag } }], len: raw.length }));
      }
    };
    respond();
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UP = upstream.address().port;

const auditHome = path.join(TMP, "audit");
fs.mkdirSync(auditHome, { recursive: true });
const proxy = await startTopPProxy({
  port: 0,
  upstream: `http://127.0.0.1:${UP}`,
  timeoutMs: 20000,
  onInject: (info) => audit(auditHome, "stress.top_p.inject", info),
});
const SESSIONS = Array.from({ length: 32 }, (_, i) => ({ id: `stress-${i}`, topP: Math.round((0.50 + i * 0.01) * 100) / 100 }));
for (const s of SESSIONS) proxy.setTopP(s.id, s.topP);

async function runPool(jobs, concurrency) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (true) {
      const i = next++;
      if (i >= jobs.length) return;
      try { out[i] = await jobs[i](); } catch (e) { out[i] = { error: e.code || e.message, ms: e.ms || 0 }; }
    }
  }));
  return out;
}

{
  const N = 1000, C = 50;
  const rss0 = process.memoryUsage().rss;
  const t0 = performance.now();
  const jobs = Array.from({ length: N }, (_, i) => {
    const s = SESSIONS[i % SESSIONS.length];
    const noise = i % 50 === 0 ? "x".repeat(64 * 1024) : "";
    const tag = `${s.id}|${i}`;
    return () => httpReq(proxy.port, { __sid: s.id, model: "stress-model", stream: i % 3 === 0, tag, noise, messages: [{ role: "user", content: "stress " + i }] });
  });
  const out = await runPool(jobs, C);
  const elapsed = performance.now() - t0;
  const rss1 = process.memoryUsage().rss;
  const ok = out.filter((r) => r.status === 200 && String(r.body).includes("OK:") || String(r.body).includes("ST:")).length;
  const errors = out.filter((r) => r.error || r.status !== 200);
  const lat = out.filter((r) => r.ms > 0).map((r) => r.ms);
  let mismatch = 0;
  const perTag = new Map(upLog.map((u) => [u.tag, u]));
  for (let i = 0; i < N; i++) {
    const s = SESSIONS[i % SESSIONS.length];
    const tag = `${s.id}|${i}`;
    const u = perTag.get(tag);
    if (!u || u.top_p !== s.topP) mismatch++;
  }
  metrics.proxyLoad = { requests: N, concurrency: C, elapsedMs: Math.round(elapsed), rps: Math.round((N / elapsed) * 1000), ok, errors: errors.length, topPMismatch: mismatch, latencyMs: summary(lat), rssMB: { before: Math.round(rss0 / 1048576), after: Math.round(rss1 / 1048576), delta: Math.round((rss1 - rss0) / 1048576) } };
  console.log("  proxy load metrics:", JSON.stringify(metrics.proxyLoad));
  check("S1.1 1000 请求/并发 50 全部成功无错误", ok === N && errors.length === 0, `ok=${ok}/${N} errors=${errors.length} sample=${errors[0]?.error || errors[0]?.status || ""}`);
  check("S1.2 压测下 top_p 按会话零错配", mismatch === 0 && upLog.length === N, `mismatch=${mismatch} upstream=${upLog.length}`);
  check("S1.3 吞吐与 p95 延迟达标", metrics.proxyLoad.rps >= 20 && metrics.proxyLoad.latencyMs.p95 < 2000, `rps=${metrics.proxyLoad.rps} p50=${metrics.proxyLoad.latencyMs.p50}ms p95=${metrics.proxyLoad.latencyMs.p95}ms p99=${metrics.proxyLoad.latencyMs.p99}ms`);
  check("S1.4 压测期间审计日志逐条落盘", fs.readFileSync(path.join(auditHome, "audit.log"), "utf8").split("\n").filter(Boolean).length === N, `lines=${fs.readFileSync(path.join(auditHome, "audit.log"), "utf8").split("\n").filter(Boolean).length}`);
}

// 上游延迟 150ms × 并发 40：验证代理真并发而非串行
{
  const N = 40;
  const t0 = performance.now();
  const out = await runPool(Array.from({ length: N }, (_, i) => {
    const s = SESSIONS[i % SESSIONS.length];
    return () => httpReq(proxy.port, { __sid: s.id, model: "stress-model", stream: false, delay: 150, tag: `slow-${i}` });
  }), 40);
  const elapsed = performance.now() - t0;
  metrics.slowConcurrency = { requests: N, concurrency: 40, upstreamDelayMs: 150, elapsedMs: Math.round(elapsed), ok: out.filter((r) => r.status === 200).length };
  console.log("  slow upstream metrics:", JSON.stringify(metrics.slowConcurrency));
  check("S2.1 40 路慢上游请求真并发（非串行 40×150ms）", out.every((r) => r.status === 200) && elapsed < 2500, `elapsed=${Math.round(elapsed)}ms ok=${metrics.slowConcurrency.ok}/${N}`);
}

// 大请求体并发
{
  const N = 40;
  const out = await runPool(Array.from({ length: N }, (_, i) => {
    const s = SESSIONS[i % SESSIONS.length];
    return () => httpReq(proxy.port, { __sid: s.id, model: "stress-model", stream: false, tag: `big-${i}`, input: "y".repeat(128 * 1024) }, 20000);
  }), 20);
  const lat = out.map((r) => r.ms);
  metrics.largePayload = { requests: N, payloadKB: 128, concurrency: 20, ok: out.filter((r) => r.status === 200).length, latencyMs: summary(lat) };
  console.log("  large payload metrics:", JSON.stringify(metrics.largePayload));
  check("S3.1 40×128KB 并发请求全部成功", out.every((r) => r.status === 200) && metrics.largePayload.ok === N, `ok=${metrics.largePayload.ok}/${N} p95=${metrics.largePayload.latencyMs.p95}ms`);
}
proxy.close();

// ───────────── 2. 记忆规模压力 ─────────────
{
  const H = path.join(TMP, "scale");
  initPersona(H, path.join(ROOT, "persona-seed"));
  const topics = ["咖啡", "茶饮", "季度报告", "会议纪要", "旅行计划", "代码评审", "猫咪", "音乐", "预算", "项目进度", "设计稿", "测试用例"];
  const now = Date.now();
  const tiers = { M1: 500, M2: 500, M3: 2000, M4: 2000 };
  const files = { M1: "memory/preferences.jsonl", M2: "memory/project.jsonl", M3: "memory/episodes.jsonl", M4: "memory/semantic.jsonl" };
  let seq = 0;
  for (const [tier, count] of Object.entries(tiers)) {
    const lines = [];
    for (let i = 0; i < count; i++) {
      const topic = topics[seq % topics.length];
      lines.push(JSON.stringify({ id: `s-${tier}-${i}`, ts: new Date(now - (seq % 45) * 86400000).toISOString(), text: `${topic} 压力记忆 主题${seq % 30} 条目${seq} 内容说明`, kind: "fact", hits: 0 }));
      seq++;
    }
    fs.writeFileSync(path.join(H, files[tier]), lines.join("\n") + "\n", "utf8");
  }
  metrics.memoryScale = { totalItems: seq, tierCounts: tiers };

  // 胶囊组装 100 次
  const capLat = [];
  let capTokens = 0, capRules = false, capErr = "";
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    try {
      const cap = buildCapsule(H);
      capLat.push(performance.now() - t0);
      capTokens = cap.tokens;
      capRules = cap.rulesOk;
    } catch (e) { capErr = e.message; break; }
  }
  metrics.memoryScale.capsule = { runs: capLat.length, tokens: capTokens, rulesOk: capRules, latencyMs: summary(capLat) };

  // 召回 100 次（不同主题）
  const recLat = [];
  let recOk = 0, recErr = "";
  for (let i = 0; i < 100; i++) {
    const q = `${topics[i % topics.length]} 主题${i % 30}`;
    const t0 = performance.now();
    try {
      const r = recall(H, q, { k: 5 });
      recLat.push(performance.now() - t0);
      if (Array.isArray(r.hits) && r.hits.length > 0) recOk++;
    } catch (e) { recErr = e.message; break; }
  }
  const mdPromoted = fs.readFileSync(path.join(H, "MEMORY.md"), "utf8").split("\n").filter((l) => l.startsWith("- ")).length;
  metrics.memoryScale.capsule = { runs: capLat.length, tokens: capTokens, rulesOk: capRules, latencyMs: summary(capLat) };
  metrics.memoryScale.recall = { runs: recLat.length, ok: recOk, nonEmptyRate: recOk / Math.max(1, recLat.length), latencyMs: summary(recLat), promotedLines: mdPromoted };
  console.log("  memory scale metrics:", JSON.stringify(metrics.memoryScale));
  check("S4.1 5000 条记忆胶囊组装 100 次无错误", capLat.length === 100 && !capErr && capRules && capTokens > 0, `err=${capErr} tokens=${capTokens} p95=${metrics.memoryScale.capsule.latencyMs.p95}ms`);
  check("S4.2 5000 条记忆召回 100 次全部命中", recLat.length === 100 && recOk === 100 && !recErr, `ok=${recOk}/100 err=${recErr} p50=${metrics.memoryScale.recall.latencyMs.p50}ms p95=${metrics.memoryScale.recall.latencyMs.p95}ms`);
  check("S4.3 召回 p95 延迟 < 500ms", metrics.memoryScale.recall.latencyMs.p95 < 500, `p95=${metrics.memoryScale.recall.latencyMs.p95}ms p99=${metrics.memoryScale.recall.latencyMs.p99}ms`);

  // 预算与长度边界
  const H2 = path.join(TMP, "budget");
  initPersona(H2, path.join(ROOT, "persona-seed"));
  let tooLongRejected = false;
  try { addMemory(H2, { tier: "M1", text: "长".repeat(4001) }); } catch { tooLongRejected = true; }
  addMemory(H2, { tier: "M1", text: "长".repeat(4000) });
  for (let i = 0; i < 30; i++) addMemory(H2, { tier: "M1", text: `偏好条目 ${i} ` + "内容".repeat(20) });
  const sel = selectWithinBudget(listTier(H2, "M1"), "M1", new Date());
  const budget = TIER_CONFIG.M1.budget;
  metrics.memoryScale.m1Budget = { tokens: sel.tokens, budget, picked: sel.picked.length, dropped: sel.dropped };
  check("S5.1 记忆文本 4000/4001 字边界校验", tooLongRejected, `4001Rejected=${tooLongRejected}`);
  check("S5.2 M1 注入严格不超 400 token 预算", sel.tokens <= budget && sel.dropped > 0 && sel.picked.length > 0, `tokens=${sel.tokens}/${budget} picked=${sel.picked.length} dropped=${sel.dropped}`);

  // 审计吞吐
  const H3 = path.join(TMP, "audit-bench");
  fs.mkdirSync(H3, { recursive: true });
  const t0 = performance.now();
  for (let i = 0; i < 3000; i++) audit(H3, "bench.audit", { i });
  const el = performance.now() - t0;
  const lines = fs.readFileSync(path.join(H3, "audit.log"), "utf8").split("\n").filter(Boolean);
  let good = 0; for (const l of lines) { try { JSON.parse(l); good++; } catch {} }
  metrics.auditBench = { lines: 3000, elapsedMs: Math.round(el), perSec: Math.round(3000 / el * 1000), parsed: good };
  console.log("  audit bench:", JSON.stringify(metrics.auditBench));
  check("S6.1 3000 条审计写入完整可解析", good === 3000, `elapsed=${Math.round(el)}ms parse=${good}/3000`);
}

// ───────────── 3. 真实 DSH 并发会话（6 路） ─────────────
{
  const H = path.join(RUN, "alice");
  initPersona(H, path.join(ROOT, "persona-seed"));
  const WORKERS = 6;
  const procs = [];
  for (let i = 0; i < WORKERS; i++) {
    const mockPort = await freePort();
    const proxyPort = await freePort();
    const dir = path.join(RUN, `w${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const scriptFile = path.join(dir, "script.json");
    const logFile = path.join(dir, "mock.jsonl");
    const overlay = path.join(dir, "overlay.yml");
    fs.writeFileSync(scriptFile, JSON.stringify({ scenario: `STRESS_W${i}`, steps: [
      { type: "tool", name: "alice_remember", args: { tier: "M3", kind: "episode", text: `压力测试并发会话-${i}` } },
      { type: "text", text: `STRESS_OK_${i}` },
    ] }));
    fs.writeFileSync(overlay, `- id: llm-pi-ai
  config:
    providers:
      mock:
        displayName: Mock
        apiKeyEnv: MOCK_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${proxyPort}/v1
        models:
          - id: alice-test
            name: Alice Test
- id: agent-default-model
  config:
    provider: mock
    model: alice-test
`);
    const mock = spawn(process.execPath, [path.join(__dirname, "mock-llm.mjs")], {
      cwd: ROOT,
      env: { ...process.env, PATH: `${EXTRA_PATH}:${process.env.PATH || ""}`, MOCK_PORT: String(mockPort), MOCK_SCRIPT: scriptFile, MOCK_LOG: logFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`mock ${i} start timeout`)), 10000);
      mock.stdout.on("data", (d) => { if (String(d).includes("MOCK_READY")) { clearTimeout(timer); resolve(); } });
      mock.on("exit", (c) => reject(new Error(`mock ${i} exited ${c}`)));
    });
    const t0 = performance.now();
    const dsh = spawn(DSH_BIN, ["--profile", "headless", "--patch", overlay, "--approval-policy", "never", "--json", `请记住压力测试并发会话-${i}，然后回复 STRESS_OK_${i}`], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${EXTRA_PATH}:${process.env.PATH || ""}`,
        DSH_HOME,
        ALICE_HOME: H,
        MOCK_API_KEY: "local-test-key",
        ALICE_TOP_P_PORT: String(proxyPort),
        ALICE_TOP_P_UPSTREAM: `http://127.0.0.1:${mockPort}`,
        ALICE_TOP_P_TIMEOUT_MS: "10000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    dsh.stdout.on("data", (d) => (out += d));
    dsh.stderr.on("data", (d) => (err += d));
    const done = new Promise((resolve) => {
      const timer = setTimeout(() => { try { dsh.kill("SIGKILL"); } catch {} resolve({ status: -9, timedOut: true }); }, 180000);
      dsh.on("close", (status) => { clearTimeout(timer); resolve({ status, timedOut: false }); });
    });
    procs.push({ i, mock, mockPort, proxyPort, dir, logFile, overlay, done, t0, getOut: () => out, getErr: () => err });
  }
  const settled = await Promise.all(procs.map(async (w) => ({ ...w, res: await w.done, ms: Math.round(performance.now() - w.t0) })));
  for (const w of settled) try { w.mock.kill(); } catch {}
  // 保存每个 worker 输出
  for (const w of settled) {
    fs.writeFileSync(path.join(w.dir, "dsh.jsonl"), w.getOut());
    fs.writeFileSync(path.join(w.dir, "dsh.err"), w.getErr());
  }
  const allExit0 = settled.every((w) => w.res.status === 0 && !w.res.timedOut);
  const allFinal = settled.every((w) => w.getOut().includes(`STRESS_OK_${w.i}`));
  const mem = listTier(H, "M3");
  const allMem = Array.from({ length: WORKERS }, (_, i) => `压力测试并发会话-${i}`).every((t) => mem.some((m) => m.text === t));
  const m3Count = mem.length;
  // 每个 worker 的 mock 请求应有 2 次主请求，且都带 top_p 与 temperature
  const reqStats = settled.map((w) => {
    const lines = fs.existsSync(w.logFile) ? fs.readFileSync(w.logFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
    const main = lines.filter((r) => r.main);
    return { i: w.i, ms: w.ms, exit: w.res.status, main: main.length, topP: main.map((r) => r.top_p), temp: main.map((r) => r.temperature) };
  });
  const allProxy = reqStats.every((s) => s.main >= 2 && s.topP.length >= 2 && s.topP.every((v) => typeof v === "number" && v > 0.7 && v < 0.95) && s.temp.every((v) => typeof v === "number" && v > 0.2 && v < 1.1));
  const auditLines = fs.existsSync(path.join(H, "audit.log")) ? fs.readFileSync(path.join(H, "audit.log"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  const paramsEvents = auditLines.filter((e) => e.event === "plugin.params").length;
  const injectEvents = auditLines.filter((e) => e.event === "plugin.top_p.inject").length;
  const curateEvents = auditLines.filter((e) => e.event === "plugin.session_idle.curated").length;
  const gitOk = fs.existsSync(path.join(H, ".git"));
  metrics.dshConcurrent = { workers: WORKERS, elapsedWallMs: Math.max(...settled.map((w) => w.ms)), workerMs: reqStats.map((s) => s.ms), allExit0, allFinal, allMem, m3Count, allProxy, paramsEvents, injectEvents, curateEvents, reqStats };
  console.log("  dsh concurrent metrics:", JSON.stringify({ ...metrics.dshConcurrent, reqStats: undefined, workerMs: metrics.dshConcurrent.workerMs }));
  check("S7.1 6 路 DSH 并发全部正常退出并完成回复", allExit0 && allFinal, `exit0=${settled.filter((w) => w.res.status === 0).length}/${WORKERS} final=${settled.filter((w) => w.getOut().includes("STRESS_OK_" + w.i)).length}/${WORKERS} err=${settled.find((w) => w.getErr())?.getErr()?.slice(0, 140) || ""}`);
  check("S7.2 并发 alice_remember 6 条全部持久化（无丢失）", allMem && m3Count >= WORKERS, `found=${mem.filter((m) => m.text.startsWith("压力测试并发会话-")).length}/${WORKERS} m3Total=${m3Count}`);
  check("S7.3 每路会话 top_p 与 temperature 均注入且一致", allProxy, JSON.stringify(reqStats.map((s) => [s.i, s.topP, s.temp])));
  check("S7.4 审计与自动复盘在并发下完整", paramsEvents >= WORKERS && injectEvents >= WORKERS * 2 && curateEvents >= 1, `params=${paramsEvents} inject=${injectEvents} curate=${curateEvents}`);
  check("S7.5 并发自动复盘完成后 git 仓库仍可读", gitOk, `git=${gitOk}`);
}

upstream.closeAllConnections?.();
upstream.close();
const failed = results.filter((r) => !r.pass);
const out = { ts: new Date().toISOString(), total: results.length, passed: results.length - failed.length, failed: failed.length, metrics, results };
fs.mkdirSync(VERIFY, { recursive: true });
fs.writeFileSync(path.join(VERIFY, "stress-results.json"), JSON.stringify(out, null, 2));
console.log(`\nSTRESS RESULT: ${out.passed}/${out.total} passed`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(failed.length ? 1 : 0);
