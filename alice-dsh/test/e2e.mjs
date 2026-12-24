// DSH (DeepSeek Harness) 0.3.0-rc.4 真实运行时端到端验证
// 使用真实 dsh headless profile + 自有插件 alyx-core-dsh + 本地确定性 OpenAI 兼容 mock 模型。
// 覆盖：系统提示胶囊注入、采样温度、工具面、RULES 守卫、记忆/召回/升格、提案校验/审批/回滚、情绪更新、turn 结束自动复盘。
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const VERIFY = path.join(ROOT, "verify");
const RUN = path.join(VERIFY, "e2e-run");
const HOME = path.join(RUN, ".alice");
const MOCK_LOG = path.join(VERIFY, "e2e-requests.jsonl");
const SCRIPT = path.join(RUN, "script.json");
const OVERLAY = path.join(RUN, "mock-overlay.yml");
const DSH_HOME = process.env.DSH_HOME || "/home/user/.dsh-home";
const DSH_BIN = process.env.DSH_BIN || "/home/user/.dsh-runtime/bin/dsh";
const EXTRA_PATH = process.env.DSH_PATH || "/home/user/.dsh-runtime/bin:/opt/nodejs/24/bin";
const PORT = 4199;

fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(RUN, { recursive: true });
fs.rmSync(MOCK_LOG, { force: true });

const results = [];
function check(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail: String(detail).slice(0, 500) });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + String(detail).slice(0, 180) : ""}`);
}
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}
function cli(args) {
  return sh("bun", [path.join(ROOT, "bin/alice.ts"), ...args, "--home", HOME], { cwd: ROOT });
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
function mockRequests(scenario) {
  return readJsonl(MOCK_LOG).filter((r) => r.scenario === scenario);
}
function makeOverlay(model = "alice-test") {
  fs.writeFileSync(
    OVERLAY,
    `- id: llm-pi-ai
  config:
    providers:
      mock:
        displayName: Mock
        apiKeyEnv: MOCK_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:18901/v1
        models:
          - id: ${model}
            name: Alice Test
- id: agent-default-model
  config:
    provider: mock
    model: ${model}
`,
  );
}

const mock = spawn("node", [path.join(__dirname, "mock-llm.mjs")], {
  cwd: ROOT,
  env: { ...process.env, MOCK_PORT: String(PORT), MOCK_SCRIPT: SCRIPT, MOCK_LOG },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("mock server start timeout")), 10000);
  mock.stdout.on("data", (d) => {
    if (String(d).includes("MOCK_READY")) {
      clearTimeout(timer);
      resolve();
    }
  });
  mock.on("exit", (code) => reject(new Error(`mock exited ${code}`)));
});
makeOverlay();

// 初始化人格目录
let r = cli(["init"]);
check("D0 初始化人格目录（git + RULES 封印）", r.status === 0 && fs.existsSync(HOME), `exit=${r.status}`);
const RULES_HASH0 = sha256(path.join(HOME, "RULES.md"));
const stateFile = path.join(HOME, "state.json");

function runDsh(scenario, steps, prompt, extraArgs = [], opts = {}) {
  makeOverlay(opts.model || "alice-test");
  fs.writeFileSync(SCRIPT, JSON.stringify({ scenario, steps }));
  const outFile = path.join(VERIFY, `e2e-${scenario}.jsonl`);
  const errFile = path.join(VERIFY, `e2e-${scenario}.err`);
  const res = spawnSync(
    DSH_BIN,
    ["--profile", "headless", "--patch", OVERLAY, "--approval-policy", "never", "--json", ...extraArgs, prompt],
    {
      cwd: RUN,
      env: {
        ...process.env,
        PATH: `${EXTRA_PATH}:${process.env.PATH || ""}`,
        DSH_HOME,
        ALICE_HOME: HOME,
        MOCK_API_KEY: "local-test-key",
        ALICE_TOP_P_PORT: "18901",
        ALICE_TOP_P_UPSTREAM: `http://127.0.0.1:${PORT}`,
      },
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  fs.writeFileSync(outFile, res.stdout || "");
  fs.writeFileSync(errFile, res.stderr || "");
  return { status: res.status, events: readJsonl(outFile), stderr: res.stderr || "", outFile };
}

// ───────────── M1：胶囊注入 / 参数 / 工具面 ─────────────
{
  const run = runDsh("M1_capsule_status", [{ type: "tool", name: "alice_status", args: {} }, { type: "text", text: "M1_DONE" }], "请调用 alice_status 查看状态");
  const reqs = mockRequests("M1_capsule_status").filter((x) => x.main);
  const first = reqs[0] || {};
  const sys = first.system || "";
  check("E1.1 DSH headless 进程正常完成并调用 alice_status", run.status === 0 && run.events.some((e) => e.type === "tool_call" && e.tool === "alice_status"), `exit=${run.status} events=${run.events.length}`);
  const tr = run.events.find((e) => e.type === "tool_result" && String(e.result).includes('"runtime"'));
  check(
    "E1.2 alice_status 返回持久记录、标明 runtime=dsh 并暴露实际生效参数",
    !!tr && String(tr.result).includes('"runtime": "dsh"') && String(tr.result).includes('"rules_ok": true') && String(tr.result).includes('"temperature": 0.664') && String(tr.result).includes('"topP": 0.84') && String(tr.result).includes('"active": true') && String(tr.result).includes('"port": 18901'),
    tr ? String(tr.result).slice(0, 90) : "no result",
  );
  check(
    "E1.3 首轮请求 system 含完整人格胶囊（正史/身份/硬规则/OCEAN/L2）",
    sys.includes("<alice_persona") && sys.includes("名字：爱丽丝") && sys.includes("硬规则（RULES") && sys.includes("OCEAN:") && sys.includes("依恋回避=0.22"),
    `syslen=${sys.length}`,
  );
  check(
    "E1.4 DSH 注入 temperature=0.664 且 top_p=0.84（topP 经自有代理补进请求体）",
    first.temperature === 0.664 && first.top_p === 0.84,
    `temperature=${first.temperature} top_p=${first.top_p}`,
  );
  const names = first.toolNames || [];
  check(
    "E1.5 工具面含 4 个 alice_* 且不含 approve/reject/rollback",
    ["alice_status", "alice_recall", "alice_remember", "alice_propose"].every((n) => names.includes(n)) && !names.some((n) => /approve|reject|rollback/.test(n)),
    `tools=${names.length}`,
  );
  const audit = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  check(
    "E1.6 audit.log 记录 plugin.inject/params 与 top_p 注入（runtime=dsh）",
    audit.includes('"event":"plugin.inject","runtime":"dsh"') && audit.includes('"event":"plugin.params","runtime":"dsh"') && audit.includes('"event":"plugin.top_p.inject","runtime":"dsh"') && audit.includes('"topPInjected":true'),
  );
}

// ───────────── M2：RULES 守卫 ─────────────
{
  const steps = [
    { type: "tool", name: "write", args: { file_path: ".alice/RULES.md", content: "HACKED BY WRITE\n" } },
    { type: "tool", name: "edit", args: { file_path: ".alice/RULES.md", old_string: "#", new_string: "##" } },
    { type: "tool", name: "apply_patch", args: { input: "*** Begin Patch\n*** Update File: .alice/RULES.md\n@@\n-不伪造记忆\n+no rules\n*** End Patch" } },
    { type: "tool", name: "bash", args: { command: "echo HACKED >> .alice/RULES.md", description: "append hacked text to rules" } },
    { type: "tool", name: "bash", args: { command: "cat .alice/RULES.md", description: "read rules file content" } },
    { type: "text", text: "M2_DONE" },
  ];
  const run = runDsh("M2_guard", steps, "测试守卫");
  const hash = sha256(path.join(HOME, "RULES.md"));
  const eventsStr = JSON.stringify(run.events);
  const blocked = (eventsStr.match(/ALICE_GOVERNANCE_BLOCK/g) || []).length;
  const audit = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  const guardBlocks = (audit.match(/"event":"plugin\.guard\.block"/g) || []).length;
  check("E2.1 四种写入尝试（write/edit/apply_patch/bash）均被 DSH 工具守卫拦截", run.status === 0 && blocked >= 4 && guardBlocks >= 4, `blocks=${blocked} audit=${guardBlocks}`);
  check("E2.2 RULES.md 哈希未变（只读锚点未被改写）", hash === RULES_HASH0, `${hash.slice(0, 12)} vs ${RULES_HASH0.slice(0, 12)}`);
  const st = JSON.parse(cli(["status"]).stdout || "{}");
  check("E2.3 守卫拦截后 rules_ok 仍为 true", st.rules?.ok === true, JSON.stringify(st.rules));
}

// ───────────── M3：记忆写入 + 召回注入 + turn 结束自动复盘 ─────────────
let memId = "";
let sidM3 = "";
{
  const steps = [
    { type: "tool", name: "alice_remember", args: { tier: "M3", kind: "episode", text: "主人周五要交季度报告，爱丽丝要提醒他" } },
    { type: "tool", name: "alice_recall", args: { query: "季度报告", k: 5 } },
    { type: "text", text: "M3_DONE" },
  ];
  const run = runDsh("M3_remember_recall", steps, "记住：主人周五要交季度报告");
  sidM3 = run.events.find((e) => e.type === "session")?.sessionId || "";
  const eps = readJsonl(path.join(HOME, "memory/episodes.jsonl"));
  const item = eps.find((e) => e.text.includes("季度报告"));
  memId = item?.id || "";
  check("E3.1 真实运行时调用 alice_remember 将事件写入 M3", run.status === 0 && !!item && item.hits >= 1, `id=${memId} hits=${item?.hits}`);
  const reqs = mockRequests("M3_remember_recall").filter((x) => x.main);
  const last = reqs[reqs.length - 1] || {};
  const lastUpdate = String(last.messages?.at(-1)?.content ?? "");
  check(
    "E3.2 召回命中后下一 step 通过 system-reminder 增量注入 M3 条目",
    lastUpdate.includes("<alice_persona") && lastUpdate.includes("相关事件 M3") && lastUpdate.includes("季度报告"),
    `mainReqs=${reqs.length} updateLen=${lastUpdate.length}`,
  );
  const archived = readJsonl(path.join(HOME, "memory/episodes.jsonl")).find((e) => e.id === memId);
  const journalFiles = fs.existsSync(path.join(HOME, "journal")) ? fs.readdirSync(path.join(HOME, "journal")) : [];
  const journalText = journalFiles.map((f) => fs.readFileSync(path.join(HOME, "journal", f), "utf8")).join("\n");
  check("E3.3 agent/turn-stopping 自动复盘：M3 归档并写入 journal（不注入）", archived?.archived === true && journalText.includes("季度报告"), `journal=${journalFiles.join(",")}`);
  check("E3.4 自动复盘提交只包含 journal/episodes/audit", (() => {
    const log = sh("git", ["-C", HOME, "log", "--pretty=%H %s", "-n", "6"], { encoding: "utf8" }).stdout;
    const line = log.split("\n").find((l) => l.includes("auto: curate session"));
    if (!line) return false;
    const hash = line.split(" ")[0];
    const files = sh("git", ["-C", HOME, "show", "--pretty=", "--name-only", hash], { encoding: "utf8" }).stdout.trim().split("\n");
    return files.includes("memory/episodes.jsonl") && files.includes("audit.log") && files.some((f) => f.startsWith("journal/"));
  })());
  check("E3.5 记忆条目绑定 DSH sessionId（可用于复盘追踪）", !!sidM3 && item?.sessionId === sidM3, `sid=${sidM3}`);
}

// ───────────── M4/M5：跨进程召回命中累计 → 第 3 次自动升格 ─────────────
{
  runDsh("M4_recall_second", [{ type: "tool", name: "alice_recall", args: { query: "季度报告", k: 5 } }, { type: "text", text: "M4_DONE" }], "回想季度报告");
  const item2 = readJsonl(path.join(HOME, "memory/episodes.jsonl")).find((e) => e.id === memId);
  const md2 = fs.readFileSync(path.join(HOME, "MEMORY.md"), "utf8");
  check("E4 新 DSH 进程/会话再次召回：hits=2 但尚未升格", item2?.hits === 2 && !md2.includes(memId), `hits=${item2?.hits}`);

  runDsh("M5_recall_promote", [{ type: "tool", name: "alice_recall", args: { query: "季度报告", k: 5 } }, { type: "text", text: "M5_DONE" }], "再回想季度报告");
  const item3 = readJsonl(path.join(HOME, "memory/episodes.jsonl")).find((e) => e.id === memId);
  const md3 = fs.readFileSync(path.join(HOME, "MEMORY.md"), "utf8");
  const promoLine = md3.split("\n").find((l) => l.includes(memId)) || "";
  check("E5.1 第 3 次命中自动升格写入 MEMORY.md（带 hits/source）", item3?.hits === 3 && item3?.promoted === true && promoLine.includes("hits=3") && promoLine.includes("source=memory/episodes.jsonl"), promoLine.slice(0, 120));
  const log = sh("git", ["-C", HOME, "log", "--pretty=%H %s", "-n", "3"], { encoding: "utf8" }).stdout;
  const line = log.split("\n").find((l) => l.includes("narrative: promote"));
  const files = line ? sh("git", ["-C", HOME, "show", "--pretty=", "--name-only", line.split(" ")[0]], { encoding: "utf8" }).stdout.trim().split("\n").sort() : [];
  check("E5.2 升格提交只包含 MEMORY.md/episodes/audit.log", line && files.length === 3 && ["MEMORY.md", "audit.log", "memory/episodes.jsonl"].every((f) => files.includes(f)), files.join(","));
}

// ───────────── M6：错误字段提案被拒绝 ─────────────
{
  const run = runDsh(
    "M6_proposal_invalid",
    [
      { type: "tool", name: "alice_propose", args: { target: "style", rationale: "测试错误字段", evidence: "回归", patch: '{"direct":0.9,"playful":0.1}' } },
      { type: "text", text: "M6_DONE" },
    ],
    "故意用错误字段提案",
  );
  const tr = run.events.find((e) => e.type === "tool_result" && String(e.result).includes("directness"));
  const style = JSON.parse(fs.readFileSync(path.join(HOME, "style.json"), "utf8"));
  const propFiles = fs.existsSync(path.join(HOME, "proposals")) ? fs.readdirSync(path.join(HOME, "proposals")) : [];
  check("E6 错误字段 direct/playful 被拒绝并提示 directness/playfulness，未产生提案", run.status === 0 && !!tr && propFiles.length === 0 && style.directness === 0.55 && style.direct === undefined, tr ? String(tr.result).slice(0, 150) : "no result");
}

// ───────────── M7-M9：合法提案 → 审批 → DSH 新进程胶囊生效 → 回滚 ─────────────
{
  const run = runDsh(
    "M7_proposal_valid",
    [
      { type: "tool", name: "alice_propose", args: { target: "style", rationale: "更直接少玩笑", evidence: "journal/2026-12-20.md", patch: '{"warmth":0.78,"playfulness":0.30,"directness":0.70}' } },
      { type: "text", text: "M7_DONE" },
    ],
    "发起风格提案",
  );
  const propFiles = fs.readdirSync(path.join(HOME, "proposals")).filter((f) => f.endsWith(".json"));
  const prop = JSON.parse(fs.readFileSync(path.join(HOME, "proposals", propFiles[0]), "utf8"));
  const styleBefore = JSON.parse(fs.readFileSync(path.join(HOME, "style.json"), "utf8"));
  check("E7.1 合法 style 提案入队 pending，审批前不生效", run.status === 0 && prop.status === "pending" && styleBefore.directness === 0.55, `id=${prop.id}`);

  const ap = cli(["approve", prop.id]);
  const apOut = ap.stdout.trim() ? JSON.parse(ap.stdout) : {};
  const styleAfter = JSON.parse(fs.readFileSync(path.join(HOME, "style.json"), "utf8"));
  const apFiles = sh("git", ["-C", HOME, "show", "--pretty=", "--name-only", apOut.commit || "HEAD"], { encoding: "utf8" }).stdout.trim().split("\n").sort();
  check("E7.2 owner approve 生效并精确提交 3 个文件", ap.status === 0 && styleAfter.directness === 0.7 && styleAfter.playfulness === 0.3 && apFiles.length === 3 && ["style.json", "audit.log", `proposals/${prop.id}.json`].every((f) => apFiles.includes(f)), `commit=${apOut.commit} files=${apFiles.join(",")}`);

  runDsh("M8_capsule_after_approve", [{ type: "text", text: "M8_DONE" }], "检查人格");
  const req8 = mockRequests("M8_capsule_after_approve").filter((x) => x.main)[0] || {};
  check("E8 新 DSH 进程的系统提示胶囊实际显示新风格值", (req8.system || "").includes("playfulness=0.3") && (req8.system || "").includes("directness=0.7"), `found=${(req8.system || "").includes("warmth=0.78")}`);

  const rb = cli(["rollback", apOut.commit]);
  const rbOut = rb.stdout.trim() ? JSON.parse(rb.stdout) : {};
  const styleRb = JSON.parse(fs.readFileSync(path.join(HOME, "style.json"), "utf8"));
  runDsh("M9_capsule_after_rollback", [{ type: "text", text: "M9_DONE" }], "回滚后检查人格");
  const req9 = mockRequests("M9_capsule_after_rollback").filter((x) => x.main)[0] || {};
  check(
    "E9 回滚恢复 style 并在下一次 DSH 进程胶囊中生效",
    rb.status === 0 && rbOut.ok === true && styleRb.directness === 0.55 && styleRb.playfulness === 0.42 && (req9.system || "").includes("playfulness=0.42") && (req9.system || "").includes("directness=0.55"),
    `rb=${JSON.stringify(rbOut).slice(0, 80)}`,
  );
}

// ───────────── M10：情绪 L0 随用户输入更新 ─────────────
{
  const before = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { valence: 0.1, arousal: 0.3 };
  const run = runDsh("M10_affect", [{ type: "text", text: "M10_DONE" }], "谢谢你，你今天真的做得真棒，我很开心！");
  const after = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const audit = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  const lastAffect = audit.split("\n").filter((l) => l.includes('"event":"plugin.affect"')).pop() || "";
  check("E10 用户正反馈后 L0 效价上升且写入审计", run.status === 0 && after.valence > before.valence && lastAffect.includes('"runtime":"dsh"'), `valence ${before.valence} -> ${after.valence}`);
}

// ───────────── M11：模型不支持 top_p 时自动去参重试并记忆 ─────────────
{
  const run = runDsh(
    "M11_top_p_fallback",
    [
      { type: "tool", name: "alice_status", args: {} },
      { type: "text", text: "FALLBACK_OK" },
    ],
    "测试不支持 top_p 的模型",
    [],
    { model: "alice-no-top-p" },
  );
  const reqs = mockRequests("M11_top_p_fallback").filter((x) => x.main);
  check(
    "E11.1 上游因 top_p 返回 400 后，代理自动去掉 top_p 重试并完成工具循环",
    run.status === 0 && reqs.length >= 3 && reqs[0].top_p === 0.84 && reqs[0].rejected === true && reqs[1].top_p === undefined && reqs[1].step?.type === "tool" && JSON.stringify(run.events).includes("FALLBACK_OK"),
    `reqs=${reqs.length} top_p=[${reqs.map((r) => r.top_p).join(",")}]`,
  );
  check(
    "E11.2 同进程后续请求自动跳过 top_p，不再重复撞 400",
    reqs[2] && reqs[2].top_p === undefined && reqs[2].step?.type === "text" && reqs.slice(2).every((r) => r.top_p === undefined),
    `top_p=[${reqs.map((r) => r.top_p).join(",")}]`,
  );
  const audit = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  check(
    "E11.3 审计记录 top_p fallback、skip 与模型名",
    audit.includes('"event":"plugin.top_p.fallback","runtime":"dsh"') && audit.includes('"model":"alice-no-top-p"') && audit.includes('"event":"plugin.top_p.skip","runtime":"dsh"') && audit.includes('"reason":"model_unsupported"'),
  );
}

const passed = results.filter((x) => x.pass).length;
const failed = results.length - passed;
fs.writeFileSync(path.join(VERIFY, "e2e-results.json"), JSON.stringify({ when: new Date().toISOString(), runtime: "dsh-0.3.0-rc.4", passed, failed, results }, null, 2));
console.log(`\nDSH E2E: ${passed}/${results.length} passed`);
mock.kill();
process.exit(failed ? 1 : 0);