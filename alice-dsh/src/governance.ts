// 治理层：RULES.md 只读锚点（哈希锁定）、审批队列、git 版本与回滚
import fs from "node:fs";
import path from "node:path";
import { audit, git, gitCommitAll, gitCommitPaths, gitHead, readJson, readText, sha256File, withHomeLock, writeJson } from "./store.ts";
import { applyTraitSignal, OCEAN_KEYS, type OceanKey } from "./traits.ts";

export type ProposalTarget = "bonds" | "style" | "traits" | "values";

export type Proposal = {
  id: string;
  createdAt: string;
  target: ProposalTarget;
  patch?: Record<string, unknown>;
  signal?: Partial<Record<OceanKey, number>>;
  rationale: string;
  evidence: string;
  proposedBy: string;
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;
  commit?: string;
  decidedBy?: string;
};

const TARGET_FILE: Record<Exclude<ProposalTarget, "traits" | "values">, string> = {
  bonds: "bonds.json",
  style: "style.json",
};

export function proposalsDir(home: string): string {
  return path.join(home, "proposals");
}

export function listProposals(home: string): Proposal[] {
  const dir = proposalsDir(home);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson<Proposal | null>(path.join(dir, f), null))
    .filter((p): p is Proposal => !!p)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function getProposal(home: string, id: string): Proposal | null {
  return listProposals(home).find((p) => p.id === id) ?? null;
}

const STYLE_FIELDS = ["warmth", "playfulness", "directness"] as const;
const BOND_FIELDS = ["avoidance", "anxiety"] as const;

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function assertUnitNumber(v: unknown, label: string): void {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`${label} 必须是 0~1 的数字`);
  }
}

/** 校验提案负载：防止 agent 用错字段名/越界值把 L1/L2 写坏（批准前会再次校验） */
export function validateProposalInput(
  home: string,
  input: { target: ProposalTarget; patch?: Record<string, unknown>; signal?: Partial<Record<OceanKey, number>>; rationale: string; evidence: string; proposedBy?: string },
): void {
  if (typeof input.rationale !== "string" || !input.rationale.trim()) throw new Error("rationale 不能为空");
  if (typeof input.evidence !== "string" || !input.evidence.trim()) throw new Error("evidence 不能为空");
  if (input.rationale.length > 1000) throw new Error("rationale 过长（最多 1000 字）");
  if (input.evidence.length > 2000) throw new Error("evidence 过长（最多 2000 字）");
  if (input.target === "traits") {
    if (!isPlainObject(input.signal) || Object.keys(input.signal).length === 0) {
      throw new Error("traits 提案必须带非空 signal；允许字段: " + OCEAN_KEYS.join(", "));
    }
    for (const [k, v] of Object.entries(input.signal)) {
      if (!(OCEAN_KEYS as readonly string[]).includes(k)) {
        throw new Error(`traits signal 含未知字段 "${k}"；允许字段: ${OCEAN_KEYS.join(", ")}`);
      }
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`traits signal.${k} 必须是数字（[-1,1]，批准时会钳制）`);
      }
    }
    return;
  }
  if (!isPlainObject(input.patch) || Object.keys(input.patch).length === 0) {
    throw new Error(`${input.target} 提案必须带非空 patch`);
  }
  if (input.target === "style") {
    for (const [k, v] of Object.entries(input.patch)) {
      if (!(STYLE_FIELDS as readonly string[]).includes(k)) {
        const alias = k === "direct" ? "directness" : k === "playful" ? "playfulness" : k === "warm" ? "warmth" : "";
        throw new Error(`style patch 含未知字段 "${k}"${alias ? `（是否想写 ${alias}？）` : ""}；允许字段: ${STYLE_FIELDS.join(", ")}（0~1）`);
      }
      assertUnitNumber(v, `style.${k}`);
    }
    return;
  }
  if (input.target === "values") {
    for (const [k, v] of Object.entries(input.patch)) {
      if (!/^[a-z][a-z0-9_]{1,40}$/.test(k)) throw new Error(`values 字段名不合法: "${k}"`);
      assertUnitNumber(v, `values.${k}`);
    }
    return;
  }
  for (const k of Object.keys(input.patch)) {
    if (k !== "relations") throw new Error(`bonds patch 顶层只允许 {"relations": {...}}，收到未知字段 "${k}"`);
  }
  const relations = input.patch.relations;
  if (!isPlainObject(relations) || Object.keys(relations).length === 0) {
    throw new Error("bonds patch.relations 必须是非空对象");
  }
  const curBonds = readJson<any>(path.join(home, "bonds.json"), {});
  const known = Object.keys(curBonds.relations ?? {});
  for (const [who, fields] of Object.entries(relations)) {
    if (known.length > 0 && !known.includes(who)) throw new Error(`bonds 关系对象未知 "${who}"；现有关系: ${known.join(", ")}`);
    if (!isPlainObject(fields)) throw new Error(`bonds.relations.${who} 必须是对象`);
    for (const [f, v] of Object.entries(fields)) {
      if (f === "note") {
        if (typeof v !== "string" || v.length > 200) throw new Error(`bonds.relations.${who}.note 必须是 ≤200 字字符串`);
      } else if ((BOND_FIELDS as readonly string[]).includes(f)) {
        assertUnitNumber(v, `bonds.relations.${who}.${f}`);
      } else {
        throw new Error(`bonds.relations.${who} 含未知字段 "${f}"；允许字段: avoidance, anxiety, note`);
      }
    }
  }
}

/** agent 只能“发起提案”，不能应用。返回提案 id */
export function createProposal(
  home: string,
  input: { target: ProposalTarget; patch?: Record<string, unknown>; signal?: Partial<Record<OceanKey, number>>; rationale: string; evidence: string; proposedBy?: string; now?: Date },
): Proposal {
  if (!["bonds", "style", "traits", "values"].includes(input.target)) throw new Error("invalid target");
  validateProposalInput(home, input);
  const now = input.now ?? new Date();
  const id = `prop-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0")}`;
  const p: Proposal = {
    id,
    createdAt: now.toISOString(),
    target: input.target,
    ...(input.patch ? { patch: input.patch } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    rationale: input.rationale,
    evidence: input.evidence,
    proposedBy: input.proposedBy || "alice",
    status: "pending",
  };
  writeJson(path.join(proposalsDir(home), `${id}.json`), p);
  audit(home, "governance.propose", { id, target: p.target });
  return p;
}

function deepMerge(base: any, patch: any): any {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = { ...(base && typeof base === "object" ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

/** 仅 owner CLI 调用：批准并应用提案，产生 git 提交 */
export function approveProposal(home: string, id: string, by = "owner", now = new Date()): Proposal {
  return withHomeLock(home, () => approveProposalUnlocked(home, id, by, now));
}

function approveProposalUnlocked(home: string, id: string, by = "owner", now = new Date()): Proposal {
  const p = getProposal(home, id);
  if (!p) throw new Error(`proposal not found: ${id}`);
  if (p.status !== "pending") throw new Error(`proposal ${id} already ${p.status}`);
  validateProposalInput(home, p);
  if (p.target === "traits") {
    applyTraitSignal(home, p.signal!, id, now);
  } else if (p.target === "values") {
    const abs = path.join(home, "style.json");
    const cur = readJson<any>(abs, {});
    const next = {
      ...cur,
      values: { ...(isPlainObject(cur.values) ? cur.values : {}), ...(p.patch ?? {}) },
      version: (cur.version ?? 0) + 1,
      updatedAt: now.toISOString(),
    };
    writeJson(abs, next);
  } else if (p.target === "bonds" || p.target === "style") {
    const abs = path.join(home, TARGET_FILE[p.target]);
    const cur = readJson<any>(abs, {});
    const next = deepMerge(cur, p.patch ?? {});
    next.version = (cur.version ?? 0) + 1;
    next.updatedAt = now.toISOString();
    writeJson(abs, next);
  }
  p.status = "approved";
  p.decidedAt = now.toISOString();
  p.decidedBy = by;
  writeJson(path.join(proposalsDir(home), `${id}.json`), p);
  audit(home, "governance.approve", { id, target: p.target, by });
  const touched = p.target === "traits" ? "traits.json" : p.target === "values" ? "style.json" : TARGET_FILE[p.target];
  p.commit = gitCommitPaths(home, `governance: approve ${id} (${p.target})`, [
    touched,
    `proposals/${id}.json`,
    "audit.log",
  ]);
  writeJson(path.join(proposalsDir(home), `${id}.json`), p);
  return p;
}

export function rejectProposal(home: string, id: string, by = "owner", now = new Date()): Proposal {
  return withHomeLock(home, () => rejectProposalUnlocked(home, id, by, now));
}

function rejectProposalUnlocked(home: string, id: string, by = "owner", now = new Date()): Proposal {
  const p = getProposal(home, id);
  if (!p) throw new Error(`proposal not found: ${id}`);
  if (p.status !== "pending") throw new Error(`proposal ${id} already ${p.status}`);
  p.status = "rejected";
  p.decidedAt = now.toISOString();
  p.decidedBy = by;
  writeJson(path.join(proposalsDir(home), `${id}.json`), p);
  audit(home, "governance.reject", { id, by });
  p.commit = gitCommitPaths(home, `governance: reject ${id}`, [`proposals/${id}.json`, "audit.log"]);
  writeJson(path.join(proposalsDir(home), `${id}.json`), p);
  return p;
}

/** 回滚某次提交（git revert，保留历史，可再次审计） */
export function rollbackCommit(home: string, commit: string, by = "owner"): { ok: boolean; head: string; restored: string[] } {
  return withHomeLock(home, () => rollbackCommitUnlocked(home, commit, by));
}

function rollbackCommitUnlocked(home: string, commit: string, by = "owner"): { ok: boolean; head: string; restored: string[] } {
  // 回滚 = 把该次提交改动的“人格数据文件”恢复到它的父提交版本，再落一个新提交；历史不重写、可继续审计。
  // audit.log 与 proposals/*.json 是只追加的账本，不参与回滚（回滚本身会记入审计）。
  const entries = git(home, ["diff-tree", "--no-commit-id", "--name-status", "-r", commit])
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((cols) => cols.length >= 2 && cols[1] !== "audit.log" && !cols[1].startsWith("proposals/"));
  if (entries.length === 0) throw new Error(`commit ${commit} 没有可回滚的数据文件`);
  // 该提交里"新增"的文件在父提交中不存在：回滚=删除；已修改的文件：检出父版本。
  // 否则 git checkout <commit>^ -- 新增文件会报 pathspec 不匹配（真实模型跑出的缺陷）。
  const restored: string[] = [];
  const removed: string[] = [];
  audit(home, "governance.rollback", { commit, by, files: entries.map((c) => c[1]) });
  for (const [status, file] of entries) {
    if (status.startsWith("A")) {
      git(home, ["rm", "-f", "--ignore-unmatch", "--", file], { allowFail: true });
      fs.rmSync(path.join(home, file), { force: true });
      removed.push(file);
    } else {
      git(home, ["checkout", `${commit}^`, "--", file]);
      restored.push(file);
    }
  }
  gitCommitAll(home, `rollback: restore ${removed.length > 0 ? `added files (${removed.join(", ")}) to absent, ` : ""}${restored.join(", ")} to ${commit}^ (undo ${commit})`);
  return { ok: true, head: gitHead(home), restored };
}

// ---------- RULES.md 只读锚点 ----------
export function rulesHash(home: string): string {
  return sha256File(path.join(home, "RULES.md"));
}

export function sealRules(home: string): string {
  const h = rulesHash(home);
  fs.writeFileSync(path.join(home, "RULES.sha256"), h + "\n", "utf8");
  audit(home, "governance.seal_rules", { sha256: h });
  return h;
}

export function verifyRules(home: string): { ok: boolean; actual: string; sealed: string } {
  const actual = rulesHash(home);
  const sealed = readText(path.join(home, "RULES.sha256"), "").trim();
  return { ok: !!sealed && actual === sealed, actual, sealed };
}