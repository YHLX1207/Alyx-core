// 自维护层：健康自检、快照、安全修复与 owner 恢复。
// 原则：派生数据损坏可自动修复；身份核心/RULES/插件代码绝不自动改写，必须走 owner 显式恢复或审批。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { audit, ensureHome, gitHead, readJson, readText, sha256File, withHomeLock, writeJson, writeText } from "./store.ts";
import { verifyRules } from "./governance.ts";

export type HealthIssue = {
  code: string;
  severity: "info" | "warn" | "error";
  message: string;
  file?: string;
  repairable?: boolean;
};

export type HealthReport = {
  ok: boolean;
  status: "healthy" | "degraded" | "unhealthy";
  checkedAt: string;
  home: string;
  issues: HealthIssue[];
  rules: { ok: boolean; actual: string; sealed: string };
  git: { available: boolean; head: string };
  backup: { dir: string; count: number; latest?: SnapshotSummary };
};

export type SnapshotSummary = {
  id: string;
  createdAt: string;
  reason: string;
  gitHead: string;
  rulesOk: boolean;
};

export type SnapshotManifest = SnapshotSummary & {
  formatVersion: 2;
  sourceHome: string;
  fileHashes: Record<string, string>;
  files: string[];
};

export type SnapshotInfo = { manifest: SnapshotManifest; dir: string };

const REQUIRED_FILES = ["IDENTITY.md", "SOUL.md", "RULES.md", "RULES.sha256", "traits.json", "bonds.json", "style.json", "MEMORY.md"];
export const CORE_PERSONA_FILES = [...REQUIRED_FILES, "state.json"];
const DERIVED_JSON_FILES = ["state.json", "session.json", "background/config.json", "background/state.json", "background/tasks.json", "workbenches.json"];
const MEMORY_JSONL_FILES = ["memory/preferences.jsonl", "memory/project.jsonl", "memory/episodes.jsonl", "memory/semantic.jsonl"];
const REQUIRED_DIRS = ["", "memory", "journal", "proposals", "archive"];
export const STALE_LOCK_MS = 30_000;
const DEFAULT_KEEP_SNAPSHOTS = 7;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 12 * 60 * 60 * 1000;

type MaintenanceOptions = { backupDir?: string; keep?: number };

export function backupDirOf(home: string, explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.ALYX_BACKUP_DIR) return path.resolve(process.env.ALYX_BACKUP_DIR);
  const key = crypto.createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 12);
  return path.join(os.homedir(), ".alyx-backups", key);
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function listJsonFilesRecursive(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJsonFilesRecursive(abs, base));
    else if (ent.isFile() && ent.name.endsWith(".json")) out.push(path.relative(base, abs).replace(/\\/g, "/"));
  }
  return out.sort();
}

function parseJsonFile(abs: string): { ok: boolean; value?: unknown } {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(abs, "utf8")) };
  } catch {
    return { ok: false };
  }
}

function inspectJsonl(abs: string): { badLines: number; totalLines: number; goodRaw: string[] } {
  const raw = readText(abs, "");
  const goodRaw: string[] = [];
  let badLines = 0;
  let totalLines = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    totalLines++;
    try {
      const v = JSON.parse(line);
      if (isPlainObject(v)) goodRaw.push(line);
      else badLines++;
    } catch {
      badLines++;
    }
  }
  return { badLines, totalLines, goodRaw };
}

function snapshotRoot(home: string, opts: MaintenanceOptions = {}): string {
  return backupDirOf(home, opts.backupDir);
}

/** 快照目录在人格目录之外，避免被 git/守卫误当人格数据；按人格目录哈希隔离，默认 ~/.alyx-backups/<hash>。 */
export function listSnapshots(home: string, opts: MaintenanceOptions = {}): SnapshotInfo[] {
  const root = snapshotRoot(home, opts);
  if (!fs.existsSync(root)) return [];
  const out: SnapshotInfo[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !ent.name.startsWith("snap-")) continue;
    const dir = path.join(root, ent.name);
    const manifest = readJson<SnapshotManifest | null>(path.join(dir, "manifest.json"), null);
    if (!manifest || typeof manifest.id !== "string" || typeof manifest.createdAt !== "string") continue;
    out.push({ manifest, dir });
  }
  return out.sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
}

export function latestSnapshot(home: string, opts: MaintenanceOptions = {}): SnapshotInfo | undefined {
  // pre-restore 是恢复前留的安全副本，通常包含出问题的现场；默认“最近快照”跳过它，避免再次恢复坏状态。
  return listSnapshots(home, opts).find((s) => s.manifest.reason !== "pre-restore");
}

function summarize(manifest: SnapshotManifest): SnapshotSummary {
  return { id: manifest.id, createdAt: manifest.createdAt, reason: manifest.reason, gitHead: manifest.gitHead, rulesOk: manifest.rulesOk };
}

export function healthCheck(home: string, opts: MaintenanceOptions = {}): HealthReport {
  const issues: HealthIssue[] = [];
  const checkedAt = new Date().toISOString();
  const rules = verifyRules(home);
  const gitAvailable = !!gitHead(home);
  if (!fs.existsSync(home)) {
    issues.push({ code: "home_missing", severity: "error", message: "人格目录不存在" });
  }
  for (const f of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(home, f))) {
      issues.push({ code: "missing_file", severity: "error", message: `核心文件缺失：${f}`, file: f, repairable: false });
    }
  }
  if (fs.existsSync(path.join(home, "RULES.md")) && !rules.sealed) {
    issues.push({ code: "rules_unsealed", severity: "error", message: "RULES.sha256 缺失或为空，无法验证 RULES.md 封印", file: "RULES.sha256", repairable: false });
  } else if (fs.existsSync(path.join(home, "RULES.md")) && !rules.ok) {
    issues.push({ code: "rules_mismatch", severity: "error", message: "RULES.md 与封印哈希不一致（只读锚点被改写）", file: "RULES.md", repairable: false });
  }

  for (const rel of DERIVED_JSON_FILES) {
    const abs = path.join(home, rel);
    if (!fs.existsSync(abs)) continue;
    const parsed = parseJsonFile(abs);
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      issues.push({ code: "derived_json_corrupt", severity: "warn", message: `派生 JSON 损坏：${rel}`, file: rel, repairable: true });
    }
  }
  for (const rel of listJsonFilesRecursive(path.join(home, "proposals"), path.join(home, "proposals"))) {
    const fullRel = `proposals/${rel}`;
    const parsed = parseJsonFile(path.join(home, fullRel));
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      issues.push({ code: "proposal_json_corrupt", severity: "warn", message: `提案 JSON 损坏：${fullRel}`, file: fullRel, repairable: true });
    }
  }
  for (const rel of MEMORY_JSONL_FILES) {
    const abs = path.join(home, rel);
    if (!fs.existsSync(abs)) continue;
    const r = inspectJsonl(abs);
    if (r.badLines > 0) {
      issues.push({ code: "memory_jsonl_corrupt", severity: "warn", message: `记忆文件有 ${r.badLines} 条坏行：${rel}`, file: rel, repairable: true });
    }
  }

  const lockPath = path.join(home, ".alyx.lock");
  if (fs.existsSync(lockPath)) {
    let age = 0;
    try {
      age = Date.now() - fs.statSync(lockPath).mtimeMs;
    } catch {
      /* 锁刚释放 */
    }
    if (age > STALE_LOCK_MS) {
      issues.push({ code: "stale_lock", severity: "warn", message: `发现陈旧写锁（${Math.round(age / 1000)}s）`, file: ".alyx.lock", repairable: true });
    } else {
      issues.push({ code: "lock_active", severity: "info", message: "当前有写入锁持有中", file: ".alyx.lock", repairable: false });
    }
  }
  if (!gitAvailable) {
    issues.push({ code: "git_unavailable", severity: "warn", message: "人格 git 历史不可用，无法自动回滚", repairable: false });
  }

  const snaps = listSnapshots(home, opts);
  const latest = latestSnapshot(home, opts)?.manifest;
  if (!latest) {
    issues.push({ code: "no_snapshot", severity: "info", message: "尚未创建过快照" });
  } else {
    const ageMs = Date.now() - Date.parse(latest.createdAt);
    if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      issues.push({ code: "snapshot_stale", severity: "info", message: `最近快照已超过 24 小时：${latest.id}` });
    }
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warns = issues.filter((i) => i.severity === "warn").length;
  const status: HealthReport["status"] = errors > 0 ? "unhealthy" : warns > 0 ? "degraded" : "healthy";
  return {
    ok: errors === 0,
    status,
    checkedAt,
    home,
    issues,
    rules,
    git: { available: gitAvailable, head: gitHead(home) },
    backup: { dir: snapshotRoot(home, opts), count: snaps.length, ...(latest ? { latest: summarize(latest) } : {}) },
  };
}

function walkFiles(root: string, base = root): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(abs, base));
    else if (ent.isFile()) out.push(path.relative(base, abs).replace(/\\/g, "/"));
  }
  return out.sort();
}

function copyBufferAtomic(src: string, dst: string): void {
  const buf = fs.readFileSync(src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dst);
}

function sanitizeReason(reason: string): string {
  const s = String(reason || "manual").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return s || "manual";
}

function snapshotId(reason: string): string {
  const ts = new Date().toISOString().replace(/[-:.]/g, "");
  return `snap-${ts}-${sanitizeReason(reason)}`;
}

/**
 * 创建人格目录快照（排除 .git 与临时锁）。默认节流：12 小时内已有快照则跳过。
 * 快照包含 manifest（文件哈希），恢复前会校验完整性。
 */
export function createSnapshot(
  home: string,
  opts: MaintenanceOptions & { reason?: string; minIntervalMs?: number } = {},
): { created: boolean; skipped?: string; snapshot?: SnapshotManifest; dir?: string } {
  return withHomeLock(home, () => {
    const root = snapshotRoot(home, opts);
    const existing = listSnapshots(home, opts);
    const latestGood = existing.find((s) => s.manifest.reason !== "pre-restore");
    const minInterval = opts.minIntervalMs ?? 0;
    if (minInterval > 0 && latestGood) {
      const age = Date.now() - Date.parse(latestGood.manifest.createdAt);
      if (Number.isFinite(age) && age >= 0 && age < minInterval) {
        return { created: false, skipped: `throttled:${age}ms`, snapshot: latestGood.manifest, dir: latestGood.dir };
      }
    }
    fs.mkdirSync(root, { recursive: true });
    let id = snapshotId(opts.reason || "manual");
    if (fs.existsSync(path.join(root, id))) id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    const tmp = path.join(root, `.tmp-${id}-${process.pid}`);
    const finalDir = path.join(root, id);
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
      fs.cpSync(home, tmp, {
        recursive: true,
        filter: (src) => {
          const rel = path.relative(home, src);
          if (!rel) return true;
          const first = rel.split(path.sep)[0];
          if (first === ".git" || first === ".alyx.lock" || first === ".snapshots" || first.startsWith(".tmp-")) return false;
          return true;
        },
      });
      const files = walkFiles(tmp);
      const fileHashes: Record<string, string> = {};
      for (const rel of files) fileHashes[rel] = sha256File(path.join(tmp, rel));
      const rulesOk = (() => {
        const rh = fileHashes["RULES.md"];
        const seal = readText(path.join(tmp, "RULES.sha256"), "").trim();
        return !!rh && !!seal && rh === seal;
      })();
      const manifest: SnapshotManifest = {
        id,
        formatVersion: 2,
        createdAt: new Date().toISOString(),
        reason: opts.reason || "manual",
        sourceHome: path.resolve(home),
        gitHead: gitHead(home),
        rulesOk,
        files,
        fileHashes,
      };
      writeJson(path.join(tmp, "manifest.json"), manifest);
      fs.renameSync(tmp, finalDir);

      const keepValue = Number(opts.keep ?? process.env.ALYX_SNAPSHOT_KEEP ?? DEFAULT_KEEP_SNAPSHOTS);
      const keep = Number.isFinite(keepValue) ? Math.max(1, keepValue) : DEFAULT_KEEP_SNAPSHOTS;
      const all = listSnapshots(home, opts);
      for (const old of all.slice(keep)) {
        if (old.dir !== finalDir) fs.rmSync(old.dir, { recursive: true, force: true });
      }
      audit(home, "maintenance.snapshot", { id, reason: manifest.reason, files: files.length, rulesOk });
      return { created: true, snapshot: manifest, dir: finalDir };
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  });
}

function snapshotFilePath(info: SnapshotInfo, rel: string): string | undefined {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("..") || path.isAbsolute(norm) || norm === "manifest.json") return undefined;
  if (!Object.prototype.hasOwnProperty.call(info.manifest.fileHashes, norm)) return undefined;
  return path.join(info.dir, ...norm.split("/"));
}

function verifySnapshotFile(info: SnapshotInfo, rel: string, buf?: Buffer): { ok: boolean; abs?: string; reason?: string } {
  const abs = snapshotFilePath(info, rel);
  if (!abs || !fs.existsSync(abs)) return { ok: false, reason: "快照中不存在该文件" };
  const actual = crypto.createHash("sha256").update(buf ?? fs.readFileSync(abs)).digest("hex");
  if (actual !== info.manifest.fileHashes[rel]) return { ok: false, reason: `快照文件哈希不匹配：${rel}` };
  return { ok: true, abs };
}

function verifySnapshotRules(info: SnapshotInfo, rels: string[]): { ok: boolean; reason?: string } {
  if (!rels.includes("RULES.md") && !rels.includes("RULES.sha256")) return { ok: true };
  const rules = verifySnapshotFile(info, "RULES.md");
  const seal = verifySnapshotFile(info, "RULES.sha256");
  if (!rules.ok || !seal.ok) return { ok: false, reason: rules.reason || seal.reason || "RULES 快照不完整" };
  const actual = fs.readFileSync(rules.abs!);
  const sealed = readText(seal.abs!, "").trim();
  if (crypto.createHash("sha256").update(actual).digest("hex") !== sealed) return { ok: false, reason: "快照内 RULES.md 与封印不一致" };
  return { ok: true };
}

function quarantine(home: string, rel: string): string {
  const src = path.join(home, ...rel.split("/"));
  const archive = path.join(home, "archive");
  fs.mkdirSync(archive, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = path.join(archive, `quarantine-${rel.replace(/\//g, "__")}-${stamp}-${Math.random().toString(36).slice(2, 6)}`);
  try {
    fs.renameSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
    fs.rmSync(src, { force: true });
  }
  return path.relative(home, dst).replace(/\\/g, "/");
}

function restoreDerivedFromSnapshot(home: string, snap: SnapshotInfo, rel: string, actions: string[]): boolean {
  const v = verifySnapshotFile(snap, rel);
  if (!v.ok || !v.abs) return false;
  const parsed = parseJsonFile(v.abs);
  if (!parsed.ok || !isPlainObject(parsed.value)) return false;
  copyBufferAtomic(v.abs, path.join(home, ...rel.split("/")));
  actions.push(`restore_from_snapshot:${rel}:${snap.manifest.id}`);
  return true;
}

function cleanJsonl(home: string, rel: string, actions: string[], blocked: string[]): void {
  const abs = path.join(home, ...rel.split("/"));
  if (!fs.existsSync(abs)) return;
  const r = inspectJsonl(abs);
  if (r.badLines === 0) return;
  const archive = path.join(home, "archive");
  fs.mkdirSync(archive, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(archive, `corrupt-${rel.replace(/\//g, "__")}-${stamp}.jsonl`);
  fs.copyFileSync(abs, backup);
  // 保留所有合法行，只把坏行隔离到 archive；原子替换，避免半写。
  writeText(abs, r.goodRaw.join("\n") + (r.goodRaw.length ? "\n" : ""));
  actions.push(`quarantine_bad_lines:${rel}:${r.badLines}`);
  if (r.totalLines - r.badLines === 0 && r.totalLines > 0) blocked.push(`memory_empty_after_clean:${rel}`);
}

/**
 * 安全自动修复：只处理派生/缓存/锁/坏行；绝不改写 IDENTITY/SOUL/RULES 等身份核心。
 * 无法自动处理的问题进入 blocked，由 owner 显式 restore 或人工处理。
 */
export function safeRepair(home: string, opts: MaintenanceOptions = {}): { actions: string[]; blocked: string[]; health: HealthReport } {
  const actions: string[] = [];
  const blocked: string[] = [];
  const missingDirs = REQUIRED_DIRS.filter((d) => !fs.existsSync(path.join(home, d)));
  ensureHome(home);
  if (missingDirs.length > 0) actions.push(`ensure_dirs:${missingDirs.map((d) => d || ".").join(",")}`);

  const lockPath = path.join(home, ".alyx.lock");
  if (fs.existsSync(lockPath)) {
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS;
    } catch {
      /* ignore */
    }
    if (stale) {
      fs.rmSync(lockPath, { force: true });
      actions.push("remove_stale_lock");
    }
  }

  return withHomeLock(home, () => {
    const before = healthCheck(home, opts);
    const snap = latestSnapshot(home, opts);
    for (const issue of before.issues) {
      if (issue.code === "derived_json_corrupt" && issue.file) {
        const rel = issue.file;
        if (rel === "session.json") {
          const dst = quarantine(home, rel);
          actions.push(`quarantine:${rel}->${dst}`);
          continue;
        }
        if (snap && restoreDerivedFromSnapshot(home, snap, rel, actions)) continue;
        const dst = quarantine(home, rel);
        actions.push(`quarantine:${rel}->${dst}`);
      } else if (issue.code === "proposal_json_corrupt" && issue.file) {
        const dst = quarantine(home, issue.file);
        actions.push(`quarantine:${issue.file}->${dst}`);
      } else if (issue.code === "memory_jsonl_corrupt" && issue.file) {
        cleanJsonl(home, issue.file, actions, blocked);
      } else if (issue.severity === "error") {
        blocked.push(`${issue.code}:${issue.file || issue.message}`);
      }
    }
    if (actions.length > 0) {
      audit(home, "maintenance.repair", { actions, blocked, snapshot: snap?.manifest.id ?? "" });
    }
    const health = healthCheck(home, opts);
    return { actions, blocked, health };
  });
}

/**
 * 显式恢复快照：默认只恢复人格核心文件（identity/soul/rules/traits/bonds/style/state/MEMORY），
 * 不覆盖较新的记忆与审计；`all: true` 才恢复快照中的全部文件。恢复前自动留一份 pre-restore 安全快照。
 */
export function restoreSnapshot(
  home: string,
  opts: MaintenanceOptions & { snapshot?: string; all?: boolean; reason?: string } = {},
): { restored: string[]; snapshot: string; safetySnapshot?: string; health: HealthReport } {
  return withHomeLock(home, () => {
    const snaps = listSnapshots(home, opts);
    const want = opts.snapshot || "latest";
    const info = want === "latest" ? latestSnapshot(home, opts) : snaps.find((s) => s.manifest.id === want);
    if (!info) throw new Error(`SNAPSHOT_NOT_FOUND: 找不到快照 ${want}`);

    const targetFiles = opts.all
      ? Object.keys(info.manifest.fileHashes).filter((f) => f !== ".alyx.lock").sort()
      : CORE_PERSONA_FILES.filter((f) => Object.prototype.hasOwnProperty.call(info.manifest.fileHashes, f));
    if (targetFiles.length === 0) throw new Error(`SNAPSHOT_EMPTY: 快照 ${info.manifest.id} 中没有可恢复文件`);

    // 先把待恢复内容读入内存并校验，避免安全快照的清理动作影响目标快照。
    const payload = new Map<string, Buffer>();
    for (const rel of targetFiles) {
      const abs = snapshotFilePath(info, rel);
      if (!abs || !fs.existsSync(abs)) continue;
      const buf = fs.readFileSync(abs);
      const v = verifySnapshotFile(info, rel, buf);
      if (!v.ok) throw new Error(`SNAPSHOT_CORRUPT: ${v.reason}`);
      payload.set(rel, buf);
    }
    const rulesCheck = verifySnapshotRules(info, [...payload.keys()]);
    if (!rulesCheck.ok) throw new Error(`SNAPSHOT_CORRUPT: ${rulesCheck.reason}`);

    const safety = createSnapshot(home, { ...opts, reason: "pre-restore", keep: Math.max(opts.keep ?? DEFAULT_KEEP_SNAPSHOTS, DEFAULT_KEEP_SNAPSHOTS) });
    for (const [rel, buf] of payload) {
      const dst = path.join(home, ...rel.split("/"));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const tmp = `${dst}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dst);
    }
    const restored = [...payload.keys()].sort();
    audit(home, "maintenance.restore", {
      snapshot: info.manifest.id,
      mode: opts.all ? "all" : "core",
      restored,
      safetySnapshot: safety.created ? safety.snapshot?.id : "",
    });
    const health = healthCheck(home, opts);
    return { restored, snapshot: info.manifest.id, safetySnapshot: safety.created ? safety.snapshot?.id : undefined, health };
  });
}

/**
 * 启动自维护：自检 → 安全修复（仅派生问题）→ 节流快照 → 复检并写审计。
 * 任何异常都只记录审计，不向 DSH 启动路径抛出。
 */
export function runStartupMaintenance(
  home: string,
  opts: MaintenanceOptions & { reason?: string; autoSnapshot?: boolean; snapshotIntervalMs?: number } = {},
): {
  health: HealthReport;
  repair?: { actions: string[]; blocked: string[] };
  snapshot?: { created: boolean; id?: string; skipped?: string };
  error?: string;
} {
  const reason = opts.reason || "startup";
  try {
    ensureHome(home);
    const before = healthCheck(home, opts);
    let repair: { actions: string[]; blocked: string[] } | undefined;
    if (before.issues.some((i) => i.repairable)) {
      const r = safeRepair(home, opts);
      repair = { actions: r.actions, blocked: r.blocked };
    }
    let health = healthCheck(home, opts);
    let snap: { created: boolean; id?: string; skipped?: string } | undefined;
    const autoSnapshot = opts.autoSnapshot ?? process.env.ALYX_AUTO_SNAPSHOT !== "0";
    if (autoSnapshot && health.status !== "unhealthy") {
      const interval = opts.snapshotIntervalMs ?? Number(process.env.ALYX_SNAPSHOT_INTERVAL_MS ?? DEFAULT_SNAPSHOT_INTERVAL_MS);
      const s = createSnapshot(home, { ...opts, reason, minIntervalMs: Number.isFinite(interval) ? interval : DEFAULT_SNAPSHOT_INTERVAL_MS });
      snap = { created: s.created, ...(s.snapshot ? { id: s.snapshot.id } : {}), ...(s.skipped ? { skipped: s.skipped } : {}) };
      health = healthCheck(home, opts);
    }
    audit(home, "maintenance.startup", {
      reason,
      status: health.status,
      repairs: repair?.actions ?? [],
      blocked: repair?.blocked ?? [],
      snapshot: snap?.created ? snap.id : "",
      snapshotSkipped: snap?.skipped ?? "",
    });
    return { health, ...(repair ? { repair } : {}), ...(snap ? { snapshot: snap } : {}) };
  } catch (e: any) {
    const message = String(e?.message ?? e);
    try {
      audit(home, "maintenance.error", { reason, message });
    } catch {
      /* 审计也写不了时不再抛，保证 DSH 启动不被维护层阻断 */
    }
    try {
      return { health: healthCheck(home, opts), error: message };
    } catch {
      return {
        health: {
          ok: false,
          status: "unhealthy",
          checkedAt: new Date().toISOString(),
          home,
          issues: [{ code: "maintenance_error", severity: "error", message }],
          rules: { ok: false, actual: "", sealed: "" },
          git: { available: false, head: "" },
          backup: { dir: snapshotRoot(home, opts), count: 0 },
        },
        error: message,
      };
    }
  }
}