// 自维护层测试：健康自检、外部快照、派生数据安全修复、RULES 篡改不自动改核心、显式快照恢复。
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initPersona } from "../src/init.ts";
import { saveAffect, loadAffect, makeAffect } from "../src/affect.ts";
import { verifyRules } from "../src/governance.ts";
import {
  CORE_PERSONA_FILES,
  STALE_LOCK_MS,
  createSnapshot,
  healthCheck,
  latestSnapshot,
  listSnapshots,
  restoreSnapshot,
  runStartupMaintenance,
  safeRepair,
} from "../src/maintenance.ts";

const SEED = path.resolve(import.meta.dir, "../persona-seed");
let proj = "";
let home = "";
let backupDir = "";

beforeEach(() => {
  proj = fs.mkdtempSync(path.join(os.tmpdir(), "alyx-dsh-maint-"));
  home = path.join(proj, ".alyx");
  backupDir = path.join(proj, "backups");
  initPersona(home, SEED, { force: true });
  saveAffect(home, { ...makeAffect(new Date()), valence: 0.25, arousal: 0.4 });
});
afterEach(() => {
  fs.rmSync(proj, { recursive: true, force: true });
});

describe("Alyx 自维护：自检、快照与安全修复", () => {
  test("健康自检：全新人格为 healthy，核心文件与 RULES 封印均通过", () => {
    const h = healthCheck(home, { backupDir });
    expect(h.status).toBe("healthy");
    expect(h.rules.ok).toBe(true);
    expect(h.git.available).toBe(true);
    expect(h.issues.every((i) => i.severity !== "error")).toBe(true);
    expect(h.issues.some((i) => i.code === "no_snapshot")).toBe(true);
  });

  test("快照：写入人格目录之外的备份目录，带 manifest 与文件哈希", () => {
    const r = createSnapshot(home, { reason: "unit-test", backupDir });
    expect(r.created).toBe(true);
    expect(r.snapshot!.files).toContain("RULES.md");
    expect(r.snapshot!.files).toContain("IDENTITY.md");
    expect(r.snapshot!.files).not.toContain(".git/config");
    expect(r.snapshot!.rulesOk).toBe(true);
    expect(r.snapshot!.fileHashes["RULES.md"]).toMatch(/^[0-9a-f]{64}$/);
    expect(listSnapshots(home, { backupDir })).toHaveLength(1);
    const h = healthCheck(home, { backupDir });
    expect(h.backup.latest?.id).toBe(r.snapshot!.id);
    expect(h.status).toBe("healthy");
  });

  test("派生 state.json 损坏：自检报 degraded，安全修复从最近快照恢复", () => {
    const snap = createSnapshot(home, { reason: "before-corrupt", backupDir });
    expect(snap.created).toBe(true);
    const before = loadAffect(home);
    fs.writeFileSync(path.join(home, "state.json"), "{ broken", "utf8");

    const bad = healthCheck(home, { backupDir });
    expect(bad.status).toBe("degraded");
    expect(bad.issues.some((i) => i.code === "derived_json_corrupt" && i.file === "state.json")).toBe(true);

    const r = safeRepair(home, { backupDir });
    expect(r.actions.some((a) => a.startsWith("restore_from_snapshot:state.json:"))).toBe(true);
    expect(r.health.status).toBe("healthy");
    expect(loadAffect(home).valence).toBe(before.valence);
  });

  test("无快照时派生 JSON 损坏：隔离到 archive 让加载器回退默认，不阻塞运行", () => {
    fs.writeFileSync(path.join(home, "workbenches.json"), "{ nope", "utf8");
    fs.writeFileSync(path.join(home, "session.json"), "{ nope", "utf8");
    const r = safeRepair(home, { backupDir });
    expect(r.actions.some((a) => a.startsWith("quarantine:workbenches.json->archive/"))).toBe(true);
    expect(r.actions.some((a) => a.startsWith("quarantine:session.json->archive/"))).toBe(true);
    expect(fs.existsSync(path.join(home, "workbenches.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, "session.json"))).toBe(false);
    expect(fs.readdirSync(path.join(home, "archive")).length).toBeGreaterThanOrEqual(2);
    expect(r.health.status).toBe("healthy");
  });

  test("RULES.md 被篡改：自检 unhealthy；安全修复不改核心；owner 显式恢复快照可还原", () => {
    const good = createSnapshot(home, { reason: "known-good", backupDir });
    const original = fs.readFileSync(path.join(home, "RULES.md"), "utf8");
    const tampered = original + "\n- 被注入的规则\n";
    fs.writeFileSync(path.join(home, "RULES.md"), tampered, "utf8");

    const bad = healthCheck(home, { backupDir });
    expect(bad.status).toBe("unhealthy");
    expect(bad.issues.some((i) => i.code === "rules_mismatch")).toBe(true);

    const r = safeRepair(home, { backupDir });
    expect(r.actions).toHaveLength(0);
    expect(r.blocked.some((b) => b.startsWith("rules_mismatch"))).toBe(true);
    expect(fs.readFileSync(path.join(home, "RULES.md"), "utf8")).toBe(tampered);
    expect(r.health.status).toBe("unhealthy");

    const restored = restoreSnapshot(home, { backupDir, snapshot: "latest" });
    expect(restored.snapshot).toBe(good.snapshot!.id);
    expect(restored.restored).toContain("RULES.md");
    expect(restored.restored).toContain("RULES.sha256");
    expect(restored.safetySnapshot).toBeTruthy();
    expect(fs.readFileSync(path.join(home, "RULES.md"), "utf8")).toBe(original);
    expect(verifyRules(home).ok).toBe(true);
    expect(restored.health.status).toBe("healthy");
    // 默认 latest 跳过 pre-restore 安全副本，避免把篡改现场当成恢复目标
    expect(latestSnapshot(home, { backupDir })?.manifest.id).toBe(good.snapshot!.id);
  });

  test("快照恢复默认只恢复核心文件，不覆盖较新的分事件记忆", () => {
    createSnapshot(home, { reason: "before-new-memory", backupDir });
    const episodes = path.join(home, "memory", "episodes.jsonl");
    const newer = JSON.stringify({ id: "m-new", ts: new Date().toISOString(), text: "快照之后的新记忆", hits: 0 }) + "\n";
    fs.writeFileSync(episodes, newer, "utf8");
    fs.writeFileSync(path.join(home, "state.json"), "{ broken", "utf8");

    const restored = restoreSnapshot(home, { backupDir, snapshot: "latest" });
    expect(restored.restored).toContain("state.json");
    expect(restored.restored).not.toContain("memory/episodes.jsonl");
    expect(CORE_PERSONA_FILES).toContain("state.json");
    expect(fs.readFileSync(episodes, "utf8")).toBe(newer);
    expect(restored.health.status).toBe("healthy");
  });

  test("陈旧写锁自动清理；新的锁只报告为持有中，不误删", () => {
    const lock = path.join(home, ".alyx.lock");
    fs.writeFileSync(lock, `${process.pid}\nold\n`, "utf8");
    const old = new Date(Date.now() - STALE_LOCK_MS - 5000);
    fs.utimesSync(lock, old, old);

    const before = healthCheck(home, { backupDir });
    expect(before.issues.some((i) => i.code === "stale_lock")).toBe(true);

    const r = safeRepair(home, { backupDir });
    expect(r.actions).toContain("remove_stale_lock");
    expect(fs.existsSync(lock)).toBe(false);

    fs.writeFileSync(lock, `${process.pid}\nfresh\n`, "utf8");
    const active = healthCheck(home, { backupDir });
    expect(active.issues.some((i) => i.code === "lock_active" && i.severity === "info")).toBe(true);
    fs.rmSync(lock, { force: true });
  });

  test("记忆 JSONL 坏行：隔离原始副本并只保留合法行，不丢好数据", () => {
    const file = path.join(home, "memory", "episodes.jsonl");
    const goodA = JSON.stringify({ id: "m-a", ts: new Date().toISOString(), text: "有效事件 A", hits: 1 });
    const goodB = JSON.stringify({ id: "m-b", ts: new Date().toISOString(), text: "有效事件 B", hits: 2 });
    fs.writeFileSync(file, `${goodA}\n{坏行\n[1,2,3]\n${goodB}\n`, "utf8");

    const bad = healthCheck(home, { backupDir });
    expect(bad.issues.some((i) => i.code === "memory_jsonl_corrupt" && i.file === "memory/episodes.jsonl")).toBe(true);

    const r = safeRepair(home, { backupDir });
    expect(r.actions.some((a) => a.startsWith("quarantine_bad_lines:memory/episodes.jsonl:2"))).toBe(true);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toEqual([goodA, goodB]);
    const archived = fs.readdirSync(path.join(home, "archive")).filter((f) => f.startsWith("corrupt-memory__episodes.jsonl-"));
    expect(archived).toHaveLength(1);
    expect(fs.readFileSync(path.join(home, "archive", archived[0]), "utf8")).toContain("{坏行");
    expect(r.health.status).toBe("healthy");
  });

  test("启动自维护：自动修复坏 session、写入审计并按间隔节流快照", () => {
    fs.writeFileSync(path.join(home, "session.json"), "{ bad", "utf8");
    const first = runStartupMaintenance(home, { backupDir, reason: "unit-startup", snapshotIntervalMs: 3600_000 });
    expect(first.error).toBeUndefined();
    expect(first.repair?.actions.some((a) => a.startsWith("quarantine:session.json->archive/"))).toBe(true);
    expect(first.snapshot?.created).toBe(true);
    expect(first.health.status).toBe("healthy");

    const second = runStartupMaintenance(home, { backupDir, reason: "unit-startup-2", snapshotIntervalMs: 3600_000 });
    expect(second.snapshot?.created).toBe(false);
    expect(second.snapshot?.skipped).toMatch(/^throttled:/);
    expect(listSnapshots(home, { backupDir })).toHaveLength(1);

    const audit = fs.readFileSync(path.join(home, "audit.log"), "utf8");
    expect(audit).toContain('"event":"maintenance.repair"');
    expect(audit).toContain('"event":"maintenance.startup"');
    expect(audit).toContain('"event":"maintenance.snapshot"');
  });
});