// DSH 验证轨核心单测（核心模块与 opencode 轨共用；DSH 适配层由 test/e2e.mjs 在真实 DSH 进程中验证）
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { initPersona } from "../src/init.ts";
import { verifyRules, rulesHash, createProposal, approveProposal, rollbackCommit } from "../src/governance.ts";
import { addMemory, recall, listTier, curateSession, PROMOTION_HITS } from "../src/memory.ts";
import { buildCapsule } from "../src/capsule.ts";
import { deriveParams, loadTraits } from "../src/traits.ts";
import { loadAffect, saveAffect, makeAffect, decayAffect, appraisalFromText, appraiseAffect } from "../src/affect.ts";
import { classifyTarget, inspectBash } from "../src/store.ts";
import {
  DEFAULT_BACKGROUND_CONFIG,
  buildWakeBriefing,
  canAutoWorkbench,
  computeNextTick,
  enqueueBackgroundTask,
  isQuietTime,
  listBackgroundTasks,
  nextPendingBackgroundTask,
  updateBackgroundTask,
  listInbox,
  markInboxRead,
  recordAutoWorkbench,
  recordTick,
  saveBackgroundConfig,
  writeInboxMessage,
} from "../src/background.ts";
import {
  activeWorkbenches,
  createWorkbenchRecord,
  getWorkbench,
  listWorkbenches,
  updateWorkbenchRecord,
} from "../src/workbench.ts";

const SEED = path.resolve(import.meta.dir, "../persona-seed");
let proj = "";
let home = "";

beforeEach(() => {
  proj = fs.mkdtempSync(path.join(os.tmpdir(), "alyx-dsh-proj-"));
  home = path.join(proj, ".alyx");
  initPersona(home, SEED, { force: true });
});
afterEach(() => {
  fs.rmSync(proj, { recursive: true, force: true });
});

describe("Alyx-core（DSH 验证轨）核心不变量", () => {
  test("人格初始化：git 历史 + RULES 封印校验通过", () => {
    expect(verifyRules(home).ok).toBe(true);
    expect(rulesHash(home)).toMatch(/^[0-9a-f]{64}$/);
    const log = execFileSync("git", ["-C", home, "log", "--oneline"], { encoding: "utf8" });
    expect(log).toContain("init: Alyx persona object");
    expect(log).toContain("seal RULES.md");
  });

  test("初始记忆与人格胶囊：4 条 pinned 可读、身份/声音未截断、预算内", () => {
    const cap = buildCapsule(home);
    expect(cap.breakdown.pinned.entries).toBe(4);
    expect(cap.breakdown.identity.truncated).toBe(false);
    expect(cap.breakdown.soul.truncated).toBe(false);
    expect(cap.tokens).toBeLessThan(4000);
    expect(cap.text).toContain("爱丽丝不是一段固定设定");
    const tr = loadTraits(home).current;
    expect(tr.openness).toBe(0.88);
    expect(tr.conscientiousness).toBe(0.58);
    expect(tr.extraversion).toBe(0.55);
    expect(tr.agreeableness).toBe(0.86);
    expect(tr.neuroticism).toBe(0.24);
  });

  test("提案严格校验：错误字段被拒绝，正确字段审批生效且回滚恢复", () => {
    expect(() => createProposal(home, { target: "style", patch: { direct: 0.9 }, rationale: "r", evidence: "e" })).toThrow(/directness/);
    expect(() => createProposal(home, { target: "style", patch: { directness: 2 }, rationale: "r", evidence: "e" })).toThrow(/0~1/);
    const p = createProposal(home, { target: "style", patch: { warmth: 0.78, playfulness: 0.3, directness: 0.7 }, rationale: "r", evidence: "e" });
    expect(loadStyle().directness).toBe(0.66);
    const ap = approveProposal(home, p.id);
    expect(loadStyle().directness).toBe(0.7);
    expect(buildCapsule(home).text).toContain("playfulness=0.3 directness=0.7");
    const rb = rollbackCommit(home, ap.commit!);
    expect(rb.ok).toBe(true);
    expect(loadStyle().directness).toBe(0.66);
    expect(loadStyle().playfulness).toBe(0.68);
    const files = execFileSync("git", ["-C", home, "show", "--pretty=", "--name-only", ap.commit!], { encoding: "utf8" }).trim().split("\n");
    expect(files).toContain("style.json");
    expect(files).toContain(`proposals/${p.id}.json`);
    expect(files).toContain("audit.log");
  });

  test("记忆：空/超长输入拒绝，召回命中 3 次自动升格 MEMORY.md", () => {
    expect(() => addMemory(home, { tier: "M3", text: "   " })).toThrow();
    expect(() => addMemory(home, { tier: "M3", text: "x".repeat(4001) })).toThrow();
    const it = addMemory(home, { tier: "M3", text: "主人周五要交季度报告", kind: "episode", sessionId: "s1" });
    for (let i = 1; i <= PROMOTION_HITS; i++) recall(home, "季度报告", { k: 5 });
    const updated = listTier(home, "M3").find((x) => x.id === it.id)!;
    expect(updated.hits).toBe(3);
    expect(updated.promoted).toBe(true);
    const md = fs.readFileSync(path.join(home, "MEMORY.md"), "utf8");
    expect(md).toContain(it.id);
    expect(md).toContain("hits=3");
    expect(md).toContain("source=memory/episodes.jsonl");
  });

  test("自动复盘提交只包含 journal/episodes/audit，不卷入无关记忆", () => {
    addMemory(home, { tier: "M3", text: "会话里的小事", kind: "episode", sessionId: "sess-curate" });
    addMemory(home, { tier: "M1", text: "无关偏好" });
    const cur = curateSession(home, "sess-curate");
    expect(cur.moved).toBe(1);
    const files = execFileSync("git", ["-C", home, "show", "--pretty=", "--name-only", cur.commit!], { encoding: "utf8" }).trim().split("\n");
    expect(files.some((f) => f.startsWith("journal/"))).toBe(true);
    expect(files).toContain("memory/episodes.jsonl");
    expect(files).not.toContain("memory/preferences.jsonl");
  });

  test("治理守卫辅助：受保护路径识别与 bash 写命令拦截", () => {
    expect(classifyTarget(home, path.join(home, "IDENTITY.md"), proj).protected).toBe(true);
    expect(classifyTarget(home, path.join(home, "SOUL.md"), proj).protected).toBe(true);
    expect(classifyTarget(home, path.join(home, "RULES.md"), proj).protected).toBe(true);
    expect(classifyTarget(home, path.join(proj, "notes.md"), proj).protected).toBe(false);
    expect(inspectBash(home, "echo x >> .alyx/RULES.md", proj).blocked).toBe(true);
    expect(inspectBash(home, "echo x >> .alyx/IDENTITY.md", proj).blocked).toBe(true);
    expect(inspectBash(home, "echo x >> .alyx/SOUL.md", proj).blocked).toBe(true);
    expect(inspectBash(home, "Set-Content .alyx/RULES.md x", proj).blocked).toBe(true);
    expect(inspectBash(home, "cat .alyx/RULES.md", proj).blocked).toBe(false);
  });

  test("后台思考：免打扰跨午夜、心跳顺延与每日预算", () => {
    const cfg = { ...DEFAULT_BACKGROUND_CONFIG, quietStart: "23:30", quietEnd: "07:30", intervalMinutes: 30, maxTicksPerDay: 2 };
    expect(isQuietTime(cfg, new Date(2026, 11, 24, 23, 45))).toBe(true);
    expect(isQuietTime(cfg, new Date(2026, 11, 25, 2, 0))).toBe(true);
    expect(isQuietTime(cfg, new Date(2026, 11, 24, 22, 0))).toBe(false);
    const next = computeNextTick(cfg, new Date(2026, 11, 24, 23, 20));
    expect(next.getHours()).toBe(7);
    expect(next.getMinutes()).toBe(30);
    expect(next.getDate()).toBe(25);
    saveBackgroundConfig(home, cfg);
    const at = new Date(2026, 11, 24, 10, 0);
    recordTick(home, cfg, at);
    expect(canAutoWorkbench(home, cfg, at)).toBe(true);
    recordAutoWorkbench(home, at);
    expect(canAutoWorkbench(home, cfg, at)).toBe(true);
    recordTick(home, cfg, at);
    const third = recordTick(home, cfg, at);
    expect(third.ticks).toBe(3);
    const afterCap = computeNextTick(cfg, at, { ...third, ticks: 2 });
    expect(afterCap.getDate()).toBe(25);
    expect(afterCap.getHours()).toBe(0);
  });

  test("后台任务队列：入队、取待执行、更新状态并审计", () => {
    const t = enqueueBackgroundTask(home, { title: "整理发布说明", prompt: "检查变更", acceptance: "列出 3 条" });
    expect(t.status).toBe("pending");
    expect(nextPendingBackgroundTask(home)?.id).toBe(t.id);
    updateBackgroundTask(home, t.id, { status: "running", workbenchId: "wb-x" });
    expect(nextPendingBackgroundTask(home)).toBeUndefined();
    const saved = listBackgroundTasks(home);
    expect(saved.length).toBe(1);
    expect(saved[0].workbenchId).toBe("wb-x");
    expect(fs.readFileSync(path.join(home, "audit.log"), "utf8")).toContain("background/task-enqueue");
  });

  test("后台收件箱：免打扰期间安静完成的工作进入醒来简报，已读后移出", () => {
    const quietTime = new Date(2026, 11, 25, 2, 0);
    const msg = writeInboxMessage(home, { kind: "work-report", text: "凌晨整理完发布说明", workbenchId: "wb-1", now: quietTime });
    expect(msg.quiet).toBe(true);
    const briefing = buildWakeBriefing(home, new Date(2026, 11, 25, 8, 0));
    expect(briefing.unread.length).toBe(1);
    expect(briefing.quietWorkReports.length).toBe(1);
    expect(briefing.text).toContain("凌晨整理完发布说明");
    markInboxRead(home, msg.id);
    expect(listInbox(home)[0].read).toBe(true);
    expect(buildWakeBriefing(home, new Date(2026, 11, 25, 8, 5)).unread.length).toBe(0);
  });

  test("工作台账本：创建、查找、更新、活跃过滤与审计", () => {
    const rec = createWorkbenchRecord(home, {
      sessionId: "sess-wb-001",
      title: "整理发布说明",
      task: "整理本次发布的变更",
      cwd: proj,
      agentPreset: "standard",
    });
    expect(rec.id).toMatch(/^wb-/);
    expect(getWorkbench(home, "sess-wb-001")?.id).toBe(rec.id);
    expect(activeWorkbenches(home).length).toBe(1);
    updateWorkbenchRecord(home, rec.id, { status: "idle" });
    expect(listWorkbenches(home)[0].status).toBe("idle");
    updateWorkbenchRecord(home, rec.id, { status: "closed" });
    expect(activeWorkbenches(home).length).toBe(0);
    expect(fs.readFileSync(path.join(home, "audit.log"), "utf8")).toContain("workbench/open");
  });

  test("L0 情绪衰减与输入评价更新；L1+L0 推导 temperature", () => {
    const now = new Date();
    const a = { ...makeAffect(new Date(now.getTime() - 90 * 60 * 1000)), valence: 0.9 };
    const decayed = decayAffect(a, now);
    expect(decayed.valence).toBeCloseTo(0.5, 2);
    const before = loadAffect(home);
    const delta = appraisalFromText("谢谢你，你今天真的做得真棒，我很开心！");
    expect(delta.valence).toBeGreaterThan(0.2);
    const next = appraiseAffect(before, delta, new Date());
    saveAffect(home, next);
    expect(loadAffect(home).valence).toBeGreaterThan(before.valence);
    const p = deriveParams(loadTraits(home).current, loadAffect(home));
    expect(p.temperature).toBeGreaterThan(0.5);
    expect(p.temperature).toBeLessThan(1);
  });
});

function loadStyle(): any {
  return JSON.parse(fs.readFileSync(path.join(home, "style.json"), "utf8"));
}