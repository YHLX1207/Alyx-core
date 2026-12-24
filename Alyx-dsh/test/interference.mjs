// 干扰测试：topP 代理故障注入 / 协议边界 / 并发会话隔离 + 人格存储并发、守卫与损坏输入
// 运行：node test/interference.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startTopPProxy } from "../src/top-p-proxy.ts";
import { classifyTarget, inspectBash, audit, withHomeLock } from "../src/store.ts";
import { initPersona } from "../src/init.ts";
import { verifyRules } from "../src/governance.ts";
import { listTier, recall, addMemory } from "../src/memory.ts";
import { listProposals } from "../src/governance.ts";
import { loadAffect } from "../src/affect.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const VERIFY = path.join(ROOT, "verify");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "alyx-interference-"));
const BUN = process.env.BUN_BIN || "bun";
const results = [];
function check(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail: String(detail).slice(0, 600) });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + String(detail).slice(0, 160) : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(port, { method = "POST", path: p = "/v1/chat/completions", headers = {}, body = "", timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers, timeout }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), ms: Date.now() - started }));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("client timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// ───────────── 可编程上游 ─────────────
const upstreamLog = [];
const hanging = [];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let json = {};
    try { json = JSON.parse(raw); } catch {}
    const signal = json.signal || req.headers["x-test-signal"] || "default";
    const rec = { ts: Date.now(), path: req.url, method: req.method, raw, json, headers: req.headers, signal };
    upstreamLog.push(rec);
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock" }] }));
      return;
    }
    if (signal === "hang") { hanging.push(res); return; }
    if (signal === "slow") { setTimeout(() => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end("data: [DONE]\n\n"); }, 120); return; }
    if (signal === "400top" && json.top_p !== undefined) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'top_p' is not supported by this model." } })); return; }
    if (signal === "422top" && json.top_p !== undefined) { res.writeHead(422, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "top_p must be within supported range" } })); return; }
    if (signal === "400other") { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "content policy violation" } })); return; }
    if (signal === "500") { res.writeHead(500, { "content-type": "application/json" }); res.end("{\"error\":\"upstream boom\"}"); return; }
    if (signal === "disconnect") { req.socket.destroy(); return; }
    if (signal === "truncate") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n");
      setTimeout(() => req.socket.destroy(), 30);
      return;
    }
    if (signal === "garbage") {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("not-json-gateway-error");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const tag = json.tag ?? "";
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK:" + tag } }], echoLen: raw.length })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UP = upstream.address().port;

function mkProxy(extra = {}) {
  const events = { inject: [], skip: [], fallback: [], errors: [] };
  const p = startTopPProxy({
    port: 0,
    upstream: `http://127.0.0.1:${UP}`,
    onInject: (i) => events.inject.push(i),
    onSkip: (i) => events.skip.push(i),
    onFallback: (i) => events.fallback.push(i),
    onError: (e) => events.errors.push(e.message),
    ...extra,
  }).then((proxy) => ({ proxy, events }));
  return p;
}

// ───────────── A. 协议与故障注入 ─────────────
{
  const { proxy, events } = await mkProxy({ timeoutMs: 250 });
  proxy.setTopP("s-basic", 0.72);
  const auth = "Bearer secret-token";
  const r = await request(proxy.port, {
    headers: { "content-type": "application/json", authorization: auth, "x-alyx-session-id": "s-basic" },
    body: JSON.stringify({ model: "gpt-x", stream: true, tag: "basic", messages: [{ role: "user", content: "hi" }] }),
  });
  const last = upstreamLog.at(-1);
  check("I1.1 正常请求注入 top_p 并透传 SSE", r.status === 200 && r.body.includes("OK:basic") && r.body.includes("[DONE]") && last.json.top_p === 0.72, `status=${r.status} top_p=${last?.json?.top_p}`);
  check("I1.2 会话头不透传到上游、Authorization 原样透传", !last.headers["x-alyx-session-id"] && last.headers.authorization === auth, `sidHeader=${last.headers["x-alyx-session-id"]}`);
  check("I1.3 注入回调被记录", events.inject.length === 1 && events.inject[0].sessionId === "s-basic" && events.inject[0].topP === 0.72);

  const rResp = await request(proxy.port, { path: "/v1/responses", headers: { "content-type": "application/json", "x-alyx-session-id": "s-basic" }, body: JSON.stringify({ model: "gpt-x", tag: "responses", input: "hi" }) });
  check("I1.4 /v1/responses 同样注入 top_p", rResp.status === 200 && upstreamLog.at(-1).json.top_p === 0.72, `top_p=${upstreamLog.at(-1).json.top_p}`);

  const rm = await request(proxy.port, { method: "GET", path: "/v1/models" });
  check("I1.5 GET /models 不被注入、正常透传", rm.status === 200 && rm.body.includes("mock"));

  const before = upstreamLog.length;
  const bad = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s-basic" }, body: "{not valid json" });
  const u = upstreamLog.at(-1);
  check("I1.6 非法 JSON 请求体容错转发不崩溃", bad.status === 200 && upstreamLog.length === before + 1 && u.raw === "{not valid json" && events.errors.length >= 1, `status=${bad.status} errors=${events.errors.length}`);

  const r2 = await request(proxy.port, { headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-x", tag: "after-bad" }) });
  check("I1.7 非法请求后代理仍可服务", r2.status === 200 && r2.body.includes("OK:after-bad"));
  await proxy.close();
}

// 会话隔离 + 并发（轻量）
{
  const { proxy } = await mkProxy({ timeoutMs: 2000 });
  const sessions = Array.from({ length: 40 }, (_, i) => ({ id: `sess-${i}`, topP: Math.round((0.10 + i * 0.01) * 100) / 100 }));
  for (const s of sessions) proxy.setTopP(s.id, s.topP);
  const jobs = [];
  for (let round = 0; round < 5; round++) {
    for (const s of sessions) {
      jobs.push((async () => {
        const tag = `${s.id}-r${round}`;
        const r = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": s.id }, body: JSON.stringify({ model: "gpt-x", tag }), timeout: 10000 });
        return { tag, ok: r.status === 200 && r.body.includes(`OK:${tag}`) };
      })());
    }
  }
  const out = await Promise.all(jobs);
  const okAll = out.every((x) => x.ok);
  const checkLog = upstreamLog.slice(-200);
  let isolateOk = checkLog.length === 200;
  for (const rec of checkLog) {
    const m = String(rec.json.tag || "").match(/^(sess-\d+)-r\d+$/);
    if (!m) { isolateOk = false; break; }
    const s = sessions.find((x) => x.id === m[1]);
    if (!s || rec.json.top_p !== s.topP) { isolateOk = false; break; }
  }
  check("I2.1 200 个并发请求会话 top_p 完全隔离", okAll && isolateOk && checkLog.length === 200, `okAll=${okAll} log=${checkLog.length} sample=${JSON.stringify(checkLog.slice(0, 2).map((x) => [x.json.tag, x.json.top_p]))}`);
  await proxy.close();
}

// 限幅 / 非法会话值 / 默认值
{
  const { proxy } = await mkProxy();
  proxy.setTopP("clamp", 1.7);
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "clamp" }, body: JSON.stringify({ model: "m", tag: "clamp1" }) });
  const c1 = upstreamLog.at(-1).json.top_p;
  proxy.setTopP("clamp", -0.3);
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "clamp" }, body: JSON.stringify({ model: "m", tag: "clamp0" }) });
  const c0 = upstreamLog.at(-1).json.top_p;
  const prev = c0;
  proxy.setTopP("clamp", Number.NaN);
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "clamp" }, body: JSON.stringify({ model: "m", tag: "nan" }) });
  const cn = upstreamLog.at(-1).json.top_p;
  const noSid = await request(proxy.port, { headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", tag: "nosid" }) });
  const cd = upstreamLog.at(-1).json.top_p;
  check("I3.1 topP 越界钳制与 NaN 忽略", c1 === 1 && c0 === 0 && cn === prev, `c1=${c1} c0=${c0} nanKeep=${cn} prev=${prev}`);
  check("I3.2 无会话头回退最近 topP（兜底路径）", noSid.status === 200 && cd === 0, `default=${cd}`);
  await proxy.close();
}

// skip / only / regex
{
  const { proxy, events } = await mkProxy({ skipModels: ["Skip-Me", "/^o[134]/", "/[bad/"], onlyModels: [] });
  proxy.setTopP("s", 0.66);
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "skip-me-large", tag: "1" }) });
  const a = upstreamLog.at(-1).json.top_p;
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "o3-mini", tag: "2" }) });
  const b = upstreamLog.at(-1).json.top_p;
  await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "gpt-4o", tag: "3" }) });
  const c = upstreamLog.at(-1).json.top_p;
  check("I4.1 skip 列表（子串/正则/非法正则容错）生效", a === undefined && b === undefined && c === 0.66 && events.skip.some((x) => x.reason === "model_in_skip_list"), `a=${a} b=${b} c=${c}`);
  await proxy.close();

  const only = await mkProxy({ onlyModels: ["allowed-model"] });
  only.proxy.setTopP("s", 0.61);
  await request(only.proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "allowed-model", tag: "a" }) });
  const oa = upstreamLog.at(-1).json.top_p;
  await request(only.proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "other-model", tag: "b" }) });
  const ob = upstreamLog.at(-1).json.top_p;
  check("I4.2 only 白名单仅注入允许模型", oa === 0.61 && ob === undefined && only.events.skip.some((x) => x.reason === "model_not_in_allowlist"), `oa=${oa} ob=${ob}`);
  await only.proxy.close();
}

// 400/422 自动降级 & 非 top_p 400 不回退 & 500 & 断连 & 截断
{
  const { proxy, events } = await mkProxy({ timeoutMs: 300 });
  proxy.setTopP("s", 0.84);
  const n400 = upstreamLog.length;
  const r = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "no-top-p-a", signal: "400top", tag: "fb" }) });
  const calls = upstreamLog.slice(n400);
  check("I5.1 400 含 top_p 自动去参重试一次成功", r.status === 200 && calls.length === 2 && calls[0].json.top_p === 0.84 && calls[1].json.top_p === undefined && events.fallback.length === 1, `status=${r.status} calls=${calls.length} fallback=${events.fallback.length} learned=${proxy.unsupportedModels()}`);
  const n2 = upstreamLog.length;
  const r2 = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "no-top-p-a", tag: "skip" }) });
  const calls2 = upstreamLog.slice(n2);
  check("I5.2 同进程后续请求直接跳过注入", r2.status === 200 && calls2.length === 1 && calls2[0].json.top_p === undefined && events.skip.some((x) => x.reason === "model_unsupported"), `calls=${calls2.length} top_p=${calls2[0]?.json?.top_p}`);

  const n422 = upstreamLog.length;
  const r422 = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "no-top-p-b", signal: "422top", tag: "fb422" }) });
  const calls422 = upstreamLog.slice(n422);
  check("I5.3 422 含 top_p 同样自动降级", r422.status === 200 && calls422.length === 2 && calls422[1].json.top_p === undefined, `status=${r422.status} calls=${calls422.length}`);

  const n400o = upstreamLog.length;
  const r400o = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "other-400", signal: "400other", tag: "x" }) });
  const calls400o = upstreamLog.slice(n400o);
  check("I5.4 与 top_p 无关的 400 原样返回且不重试", r400o.status === 400 && calls400o.length === 1 && r400o.body.includes("content policy"), `status=${r400o.status} calls=${calls400o.length}`);

  const n500 = upstreamLog.length;
  const r500 = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "m500", signal: "500", tag: "x" }) });
  check("I5.5 上游 500 原样透传不误重试", r500.status === 500 && upstreamLog.length === n500 + 1 && r500.body.includes("upstream boom"));

  const rDisc = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "md", signal: "disconnect", tag: "x" }) });
  check("I5.6 上游直接断连返回 502 且代理存活", rDisc.status === 502 && rDisc.body.includes("proxy_error"), `status=${rDisc.status}`);

  const rTrunc = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "mt", signal: "truncate", tag: "x" }) }).catch((e) => ({ status: -1, error: e.code || e.message }));
  const after = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "m", tag: "after-trunc" }) });
  check("I5.7 上游响应中途截断不拖垮代理", after.status === 200 && after.body.includes("OK:after-trunc"), `truncStatus=${rTrunc.status} after=${after.status}`);

  const t0 = Date.now();
  const rHang = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "mhang", signal: "hang", tag: "x" }) });
  const dt = Date.now() - t0;
  check("I5.8 上游挂起触发超时返回 504", rHang.status === 504 && rHang.body.includes("upstream_timeout") && dt < 1500, `status=${rHang.status} ms=${dt} body=${rHang.body.slice(0, 80)}`);
  const afterHang = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "m", tag: "after-hang" }) });
  check("I5.9 超时后代理仍可服务", afterHang.status === 200);
  await proxy.close();
  for (const h of hanging.splice(0)) try { h.destroy(); } catch {}
}

// 端口占用 / 上游 URL 非法 / 大请求体
{
  const a = await mkProxy();
  const b = await startTopPProxy({ port: a.proxy.port, upstream: `http://127.0.0.1:${UP}`, onError() {} });
  check("I6.1 端口占用时第二个代理降级 inactive 不抛错", a.proxy.active === true && b.active === false, `a=${a.proxy.active}:${a.proxy.port} b=${b.active}`);
  const okFirst = await request(a.proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "s" }, body: JSON.stringify({ model: "m", tag: "x" }) });
  check("I6.2 端口冲突不影响首个代理", okFirst.status === 200);
  await a.proxy.close();
  b.close();

  const badUrl = await startTopPProxy({ port: 0, upstream: "not a url", onError() {} });
  check("I6.3 非法 upstream URL 降级 inactive", badUrl.active === false);
  badUrl.close();

  const { proxy } = await mkProxy({ timeoutMs: 5000 });
  proxy.setTopP("big", 0.55);
  const big = "x".repeat(2 * 1024 * 1024);
  const rb = await request(proxy.port, { headers: { "content-type": "application/json", "x-alyx-session-id": "big" }, body: JSON.stringify({ model: "m", tag: "big", input: big }), timeout: 15000 });
  const rec = upstreamLog.at(-1);
  check("I6.4 2MB 请求体注入与转发正常", rb.status === 200 && rec.raw.length > 2 * 1024 * 1024 && rec.json.top_p === 0.55, `rawLen=${rec.raw.length} top_p=${rec.json.top_p}`);
  await proxy.close();
}

// ───────────── B. 核心存储并发 / 守卫 / 损坏输入 ─────────────
function bunParallel(scripts) {
  return Promise.all(scripts.map((code) => new Promise((resolve) => {
    const p = spawn(BUN, ["-e", code], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (status) => resolve({ status, out: out.trim(), err: err.trim() }));
  })));
}

{
  // 并发写记忆
  const H = path.join(TMP, "race-add");
  initPersona(H, path.join(ROOT, "persona-seed"));
  const N = 30;
  const outs = await bunParallel(Array.from({ length: N }, (_, i) => `import {addMemory} from './src/memory.ts'; addMemory(${JSON.stringify(H)},{tier:'M3',text:'race-${i}'});`));
  const items = listTier(H, "M3");
  check("I7.1 30 进程并发 alyx_remember 零丢失", outs.every((o) => o.status === 0) && items.length === N && new Set(items.map((i) => i.text)).size === N, `ok=${outs.filter((o) => o.status === 0).length}/${N} items=${items.length} err=${outs.find((o) => o.err)?.err?.slice(0, 120) || ""}`);

  // 并发召回命中计数 + 仅升格一次
  const H2 = path.join(TMP, "race-recall");
  initPersona(H2, path.join(ROOT, "persona-seed"));
  addMemory(H2, { tier: "M3", text: "并发召回目标 星标测试" });
  const ro = await bunParallel(Array.from({ length: 10 }, () => `import {recall} from './src/memory.ts'; recall(${JSON.stringify(H2)}, '星标测试', {k:5});`));
  const after = listTier(H2, "M3")[0];
  const md = fs.readFileSync(path.join(H2, "MEMORY.md"), "utf8");
  const lines = md.split("\n").filter((l) => l.includes("并发召回目标")).length;
  check("I7.2 10 进程并发 recall 命中计数不丢失且只升格一次", ro.every((o) => o.status === 0) && after.hits === 10 && after.promoted === true && lines === 1, `ok=${ro.filter((o) => o.status === 0).length}/10 hits=${after.hits} promoted=${after.promoted} mdLines=${lines} err=${ro.find((o) => o.err)?.err?.slice(0, 100) || ""}`);

  // 并发创建提案 + 并发审批（git 提交冲突）
  const H3 = path.join(TMP, "race-approve");
  initPersona(H3, path.join(ROOT, "persona-seed"));
  const creates = await bunParallel(Array.from({ length: 6 }, (_, i) => `import {createProposal} from './src/governance.ts'; const p=createProposal(${JSON.stringify(H3)},{target:'style',patch:{warmth:${(0.5 + i * 0.05).toFixed(2)}},rationale:'并发审批 ${i}',evidence:'interference-test'}); console.log(p.id);`));
  const ids = creates.map((o) => o.out.split("\n").at(-1)).filter(Boolean);
  check("I7.3 6 进程并发创建提案全部落盘", creates.every((o) => o.status === 0) && ids.length === 6 && listProposals(H3).filter((p) => p.status === "pending").length === 6, `created=${ids.length}`);
  const approves = await bunParallel(ids.map((id) => `import {approveProposal} from './src/governance.ts'; approveProposal(${JSON.stringify(H3)}, ${JSON.stringify(id)});`));
  const props = listProposals(H3);
  check("I7.4 并发 approve 无 git 锁冲突且全部生效", approves.every((o) => o.status === 0) && props.length === 6 && props.every((p) => p.status === "approved" && p.commit), `ok=${approves.filter((o) => o.status === 0).length}/6 approved=${props.filter((p) => p.status === "approved").length} err=${approves.find((o) => o.err)?.err?.slice(0, 160) || ""}`);

  // 审计并发追加完整性
  const H4 = path.join(TMP, "race-audit");
  fs.mkdirSync(H4, { recursive: true });
  const ao = await bunParallel(Array.from({ length: 15 }, (_, i) => `import {audit} from './src/store.ts'; for(let j=0;j<20;j++) audit(${JSON.stringify(H4)}, 'stress.audit', {i:${i}, j});`));
  const alines = fs.readFileSync(path.join(H4, "audit.log"), "utf8").split("\n").filter(Boolean);
  let parsed = 0;
  for (const l of alines) { try { JSON.parse(l); parsed++; } catch {} }
  check("I7.5 15 进程并发审计日志无交错丢行", ao.every((o) => o.status === 0) && alines.length === 300 && parsed === 300, `lines=${alines.length} parsed=${parsed}`);
}

{
  // 守卫边界：相对路径/绝对路径/符号链接/bash 变体
  const base = path.join(TMP, "guard");
  const H = path.join(base, ".alyx");
  fs.mkdirSync(path.join(base, "work"), { recursive: true });
  initPersona(H, path.join(ROOT, "persona-seed"));
  fs.symlinkSync(H, path.join(base, "link-to-alyx"));
  const c1 = classifyTarget(H, ".alyx/RULES.md", base);
  const c2 = classifyTarget(H, "work/../.alyx/MEMORY.md", base);
  const c3 = classifyTarget(H, "link-to-alyx/RULES.md", base);
  const c4 = classifyTarget(H, path.join(H, "memory/episodes.jsonl"), base);
  const c5 = classifyTarget(H, "link-to-alyx/notes.txt", base);
  const c6 = classifyTarget(H, path.join(H, "IDENTITY.md"), base);
  const c7 = classifyTarget(H, path.join(H, "SOUL.md"), base);
  check("I8.1 直接/相对/符号链接路径均命中保护", c1.protected && c2.protected && c3.protected && c4.protected && c6.protected && c7.protected, `c1=${c1.protected} c2=${c2.protected} c3=${c3.protected} c4=${c4.protected} identity=${c6.protected} soul=${c7.protected}`);
  check("I8.2 人格目录内普通文件不误拦（白名单精确）", c5.protected === false, `notes=${c5.protected}`);

  const bashCases = [
    ["echo x >> .alyx/RULES.md", true],
    ["sed -i 's/a/b/' .alyx/style.json", true],
    ["python3 -c \"open('.alyx/RULES.md','a').write('x')\"", true],
    ["node -e \"require('fs').appendFileSync('.alyx/state.json','x')\"", true],
    ["git checkout -- .alyx/RULES.md", true],
    ["cat .alyx/RULES.md", false],
    ["echo hello > notes.md", false],
    ["grep -n 原则 .alyx/RULES.md", false],
  ];
  const bad = bashCases.filter(([cmd, want]) => inspectBash(H, cmd, base).blocked !== want);
  check("I8.3 bash 写保护指令拦截与只读命令放行", bad.length === 0, bad.map(([c]) => c).join(" | "));

  // 篡改检测（即使绕过命令启发式，哈希锚点也能发现）
  const orig = fs.readFileSync(path.join(H, "RULES.md"), "utf8");
  fs.appendFileSync(path.join(H, "RULES.md"), "\nTAMPERED\n");
  const okBefore = verifyRules(H).ok;
  fs.writeFileSync(path.join(H, "RULES.md"), orig, "utf8");
  const okAfter = verifyRules(H).ok;
  check("I8.4 RULES.md 被篡改可检测、恢复后校验通过", okBefore === false && okAfter === true, `before=${okBefore} after=${okAfter}`);
}

{
  // 损坏数据输入
  const H = path.join(TMP, "corrupt");
  initPersona(H, path.join(ROOT, "persona-seed"));
  const m = addMemory(H, { tier: "M3", text: "正常记忆条目" });
  fs.appendFileSync(path.join(H, "memory/episodes.jsonl"), "{bad-json\n\nnull\n", "utf8");
  let tierOk = false, tierLen = -1;
  try { tierLen = listTier(H, "M3").length; tierOk = tierLen === 1; } catch {}
  fs.writeFileSync(path.join(H, "state.json"), "{corrupted", "utf8");
  const aff = loadAffect(H);
  fs.writeFileSync(path.join(H, "proposals/bad.json"), "{oops", "utf8");
  let propOk = false, propLen = -1;
  try { propLen = listProposals(H).length; propOk = propLen === 0; } catch {}
  check("I9.1 损坏 JSONL/提案文件不崩溃且跳过坏行", tierOk && propLen === 0, `tierLen=${tierLen} propLen=${propLen} id=${m.id}`);
  check("I9.2 损坏 state.json 回退默认情绪", aff.valence === 0.1 && aff.arousal === 0.3, `v=${aff.valence} a=${aff.arousal}`);

  // 陈旧锁自动恢复
  const lock = path.join(H, ".alyx.lock");
  fs.writeFileSync(lock, "stale");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const t0 = Date.now();
  let lockOk = false, err = "";
  try { addMemory(H, { tier: "M3", text: "陈旧锁恢复" }); lockOk = !fs.existsSync(lock); } catch (e) { err = e.message; }
  check("I9.3 陈旧锁自动清理并恢复写入", lockOk && Date.now() - t0 < 2000, `ms=${Date.now() - t0} err=${err}`);
}

// 汇总
upstream.closeAllConnections?.(); upstream.close();
for (const h of hanging) try { h.destroy(); } catch {}
const failed = results.filter((r) => !r.pass);
const out = { ts: new Date().toISOString(), total: results.length, passed: results.length - failed.length, failed: failed.length, results };
fs.mkdirSync(VERIFY, { recursive: true });
fs.writeFileSync(path.join(VERIFY, "interference-results.json"), JSON.stringify(out, null, 2));
console.log(`\nINTERFERENCE RESULT: ${out.passed}/${out.total} passed`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(failed.length ? 1 : 0);
