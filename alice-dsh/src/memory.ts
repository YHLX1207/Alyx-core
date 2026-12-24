// 记忆基础设施：M0–M4 分层（方案原文称 L0–L4，此处改名避免与人格层 L0–L3 冲突）
// M0 身份/底线（常驻，来自 IDENTITY/SOUL/RULES）；M1 偏好(400tok/120d)；M2 当前任务(600tok/14d)；
// M3 事件(400tok/3d，检索命中才注入)；M4 语义节点(0tok 不注入)。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { audit, estimateTokens, gitCommitPaths, readText, readJson, withHomeLock, writeJson, writeText } from "./store.ts";

export type TierId = "M1" | "M2" | "M3" | "M4";

export type TierConfig = {
  id: TierId;
  label: string;
  file: string;
  budget: number; // token
  halfLifeDays: number;
  inject: "always" | "recall" | "never";
};

/** 方案原文给出的分层参数（用于报告对照；M4 半衰期 1 天被标为设计缺陷） */
export const DESIGN_TIER_CONFIG: Record<TierId, { budget: number; halfLifeDays: number }> = {
  M1: { budget: 400, halfLifeDays: 120 },
  M2: { budget: 600, halfLifeDays: 14 },
  M3: { budget: 400, halfLifeDays: 3 },
  M4: { budget: 0, halfLifeDays: 1 },
};

/** 自有实现的参数：M4“长期语义节点”的半衰期修正为 90 天（1 天会让语义节点隔天即失效） */
export const TIER_CONFIG: Record<TierId, TierConfig> = {
  M1: { id: "M1", label: "偏好·习惯·风格·禁忌", file: "memory/preferences.jsonl", budget: 400, halfLifeDays: 120, inject: "always" },
  M2: { id: "M2", label: "当前任务·活跃决策·约束", file: "memory/project.jsonl", budget: 600, halfLifeDays: 14, inject: "always" },
  M3: { id: "M3", label: "事件·工具结果·对话片段", file: "memory/episodes.jsonl", budget: 400, halfLifeDays: 3, inject: "recall" },
  M4: { id: "M4", label: "老化蒸馏后的语义节点", file: "memory/semantic.jsonl", budget: 0, halfLifeDays: 90, inject: "never" },
};
export const MEMORY_TIERS: TierId[] = ["M1", "M2", "M3", "M4"];

export type MemItem = {
  id: string;
  ts: string;
  text: string;
  kind?: string; // fact | preference | lesson | about_me | about_you | episode | skill | semantic
  hits: number;
  lastHit?: string;
  promoted?: boolean;
  archived?: boolean;
  sessionId?: string;
  pinned?: boolean;
  source?: string;
};

export const PROMOTION_HITS = 3;

export function newId(prefix = "m"): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
}

function tierPath(home: string, tier: TierId): string {
  return path.join(home, TIER_CONFIG[tier].file);
}

export function listTier(home: string, tier: TierId): MemItem[] {
  const raw = readText(tierPath(home, tier), "");
  const out: MemItem[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const it = JSON.parse(line);
      // 跳过损坏行以及 null/数组/非对象等非法条目，避免召回或胶囊组装崩溃
      if (it && typeof it === "object" && !Array.isArray(it) && typeof it.id === "string" && typeof it.text === "string") {
        out.push(it as MemItem);
      }
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

export function saveTier(home: string, tier: TierId, items: MemItem[]): void {
  const p = tierPath(home, tier);
  // 原子替换，避免并发读取（胶囊/状态/召回）在半写文件上看到截断内容
  writeText(p, items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : ""));
}

export function addMemory(
  home: string,
  input: { tier: TierId; text: string; kind?: string; sessionId?: string; pinned?: boolean; now?: Date },
): MemItem {
  return withHomeLock(home, () => addMemoryUnlocked(home, input));
}

function addMemoryUnlocked(
  home: string,
  input: { tier: TierId; text: string; kind?: string; sessionId?: string; pinned?: boolean; now?: Date },
): MemItem {
  if (!MEMORY_TIERS.includes(input.tier)) throw new Error(`未知记忆层: ${input.tier}`);
  const text = String(input.text ?? "").trim();
  if (!text) throw new Error("记忆文本不能为空");
  if (text.length > 4000) throw new Error("记忆文本过长（最多 4000 字）");
  const now = input.now ?? new Date();
  const item: MemItem = {
    id: newId(),
    ts: now.toISOString(),
    text,
    kind: input.kind || "fact",
    hits: 0,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.pinned ? { pinned: true } : {}),
  };
  const items = listTier(home, input.tier);
  items.push(item);
  saveTier(home, input.tier, items);
  audit(home, "memory.add", { id: item.id, tier: input.tier, kind: item.kind });
  return item;
}

export function ageDays(item: MemItem, now: Date): number {
  return Math.max(0, (now.getTime() - new Date(item.ts).getTime()) / 86400000);
}

/** 遗忘权重 = 0.5^(age/halfLife) × 命中加成 */
export function weightOf(item: MemItem, halfLifeDays: number, now: Date): number {
  const recency = Math.pow(0.5, ageDays(item, now) / Math.max(1e-6, halfLifeDays));
  return recency * (1 + 0.15 * Math.min(item.hits, 5));
}

/** 按权重挑选并压进 token 预算（严格不超过 budget） */
export function selectWithinBudget(
  items: MemItem[],
  tier: TierId,
  now: Date,
): { picked: MemItem[]; text: string; tokens: number; budget: number; dropped: number } {
  const cfg = TIER_CONFIG[tier];
  const sorted = [...items].sort((a, b) => weightOf(b, cfg.halfLifeDays, now) - weightOf(a, cfg.halfLifeDays, now));
  const picked: MemItem[] = [];
  let text = "";
  for (const it of sorted) {
    const line = `- ${it.text}`;
    const candidate = text ? text + "\n" + line : line;
    if (estimateTokens(candidate) > cfg.budget) continue; // 放不下就跳过，不截断
    text = candidate;
    picked.push(it);
  }
  return { picked, text, tokens: text ? estimateTokens(text) : 0, budget: cfg.budget, dropped: sorted.length - picked.length };
}

/** 组装常驻记忆（M1/M2 常驻；M3 只在检索命中后由会话召回集提供；M4 不注入） */
export function assembleMemory(
  home: string,
  opts: { now?: Date; recalledIds?: string[] } = {},
): Record<TierId, { picked: MemItem[]; text: string; tokens: number; budget: number; dropped: number }> {
  const now = opts.now ?? new Date();
  const out = {} as Record<TierId, { picked: MemItem[]; text: string; tokens: number; budget: number; dropped: number }>;
  for (const tier of MEMORY_TIERS) {
    const all = listTier(home, tier);
    if (TIER_CONFIG[tier].inject === "never") {
      out[tier] = { picked: [], text: "", tokens: 0, budget: 0, dropped: all.length };
    } else if (TIER_CONFIG[tier].inject === "always") {
      out[tier] = selectWithinBudget(all, tier, now);
    } else {
      const ids = new Set(opts.recalledIds ?? []);
      out[tier] = selectWithinBudget(all.filter((i) => ids.has(i.id)), tier, now);
    }
  }
  return out;
}

// ---------- MEMORY.md（长期叙事记忆） ----------
export const MEMORY_SECTIONS = ["关于我", "关于你", "对话里的事", "我学到的教训", "偏好怎么变"] as const;

export type MemoryEntry = { id: string; section: string; line: string; text: string; pinned: boolean };

export function parseMemoryMd(home: string): MemoryEntry[] {
  const md = readText(path.join(home, "MEMORY.md"), "");
  const out: MemoryEntry[] = [];
  let section = "";
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    const h = line.match(/^##\s+(.*)$/);
    if (h) {
      section = h[1].trim();
      continue;
    }
    if (!line.startsWith("- ")) continue;
    const pinned = /\[pin\]/i.test(line);
    const idm = line.match(/\[((?:p|m|e)-[a-z0-9-]+)\]/i);
    out.push({ id: idm ? idm[1] : newId("e"), section, line: line.slice(2), text: line.slice(2).replace(/^\[(pin|p)\]\s*/i, ""), pinned });
  }
  return out;
}

/** 固定正史：最多 6 条、总预算约 1100 字（方案原文参数） */
export function selectPinned(home: string, max = 6, charBudget = 1100): { entries: MemoryEntry[]; chars: number } {
  const entries = parseMemoryMd(home).filter((e) => e.pinned);
  const picked: MemoryEntry[] = [];
  let chars = 0;
  for (const e of entries) {
    if (picked.length >= max) break;
    if (chars + e.text.length > charBudget && picked.length > 0) continue;
    picked.push(e);
    chars += e.text.length;
  }
  return { entries: picked, chars };
}

export function appendToMemoryMd(
  home: string,
  section: (typeof MEMORY_SECTIONS)[number],
  line: string,
): void {
  const p = path.join(home, "MEMORY.md");
  let md = readText(p, "");
  if (!md.trim()) {
    md = "# MEMORY（长期叙事记忆）\n";
    for (const s of MEMORY_SECTIONS) md += `\n## ${s}\n`;
  }
  if (!md.includes(`## ${section}`)) md += `\n## ${section}\n`;
  const lines = md.split("\n");
  let idx = lines.findIndex((l) => l.trim() === `## ${section}`);
  let insertAt = lines.length;
  for (let i = idx + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      insertAt = i;
      break;
    }
  }
  // 插到该 section 末尾（去掉尾部空行）
  while (insertAt > idx + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, `- ${line}`);
  writeText(p, lines.join("\n").replace(/\n{3,}/g, "\n\n"));
}

function sectionForKind(kind?: string): (typeof MEMORY_SECTIONS)[number] {
  switch (kind) {
    case "about_me":
      return "关于我";
    case "about_you":
      return "关于你";
    case "lesson":
    case "skill":
      return "我学到的教训";
    case "preference":
      return "偏好怎么变";
    default:
      return "对话里的事";
  }
}

/** 升格：命中 ≥3 次 → 写入 MEMORY.md（叙事通道，带来源与命中次数）→ git 提交 */
export function promote(
  home: string,
  tier: TierId,
  item: MemItem,
  now = new Date(),
): { ok: boolean; commit?: string; section?: string } {
  return withHomeLock(home, () => promoteUnlocked(home, tier, item, now));
}

function promoteUnlocked(
  home: string,
  tier: TierId,
  item: MemItem,
  now = new Date(),
): { ok: boolean; commit?: string; section?: string } {
  if (item.promoted) return { ok: false };
  const section = sectionForKind(item.kind);
  const date = now.toISOString().slice(0, 10);
  const line = `[${item.id}] ${date} · hits=${item.hits} · source=${TIER_CONFIG[tier].file} · ${item.text}`;
  appendToMemoryMd(home, section, line);
  const items = listTier(home, tier).map((i) => (i.id === item.id ? { ...i, promoted: true } : i));
  saveTier(home, tier, items);
  audit(home, "memory.promote", { id: item.id, tier, hits: item.hits, section });
  const commit = gitCommitPaths(home, `narrative: promote ${item.id} (hits=${item.hits}) from ${tier}`, [
    "MEMORY.md",
    TIER_CONFIG[tier].file,
    "audit.log",
  ]);
  return { ok: true, commit, section };
}

// ---------- 召回 ----------
function queryTerms(q: string): string[] {
  const terms = new Set<string>();
  const lower = q.toLowerCase();
  for (const w of lower.match(/[a-z0-9]{2,}/g) ?? []) terms.add(w);
  const cjk = [...lower].filter((ch) => ch.codePointAt(0)! >= 0x2e80);
  for (let i = 0; i < cjk.length - 1; i++) terms.add(cjk[i] + cjk[i + 1]);
  if (cjk.length === 1) terms.add(cjk[0]);
  return [...terms];
}

export type RecallHit = { id: string; tier: TierId | "MEMORY"; text: string; score: number; hits: number; promoted?: boolean };

export function recall(
  home: string,
  query: string,
  opts: { k?: number; now?: Date } = {},
): { query: string; hits: RecallHit[]; promoted: string[] } {
  return withHomeLock(home, () => recallUnlocked(home, query, opts));
}

function recallUnlocked(
  home: string,
  query: string,
  opts: { k?: number; now?: Date } = {},
): { query: string; hits: RecallHit[]; promoted: string[] } {
  const now = opts.now ?? new Date();
  const k = opts.k ?? 5;
  const terms = queryTerms(query);
  const hits: RecallHit[] = [];
  const promoted: string[] = [];
  if (terms.length === 0) return { query, hits, promoted };

  const scored: Array<{ tier: TierId; item: MemItem; score: number }> = [];
  for (const tier of MEMORY_TIERS) {
    for (const item of listTier(home, tier)) {
      const text = item.text.toLowerCase();
      let overlap = 0;
      for (const t of terms) if (text.includes(t)) overlap++;
      if (overlap === 0) continue;
      const score = overlap * weightOf(item, TIER_CONFIG[tier].halfLifeDays, now);
      scored.push({ tier, item, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);

  for (const s of scored.slice(0, k)) {
    const tierItems = listTier(home, s.tier);
    const idx = tierItems.findIndex((i) => i.id === s.item.id);
    if (idx >= 0) {
      tierItems[idx].hits = (tierItems[idx].hits || 0) + 1;
      tierItems[idx].lastHit = now.toISOString();
      saveTier(home, s.tier, tierItems);
      const updated = tierItems[idx];
      hits.push({ id: updated.id, tier: s.tier, text: updated.text, score: Math.round(s.score * 1000) / 1000, hits: updated.hits, promoted: updated.promoted });
      if (!updated.promoted && updated.hits >= PROMOTION_HITS) {
        const r = promote(home, s.tier, updated, now);
        if (r.ok) promoted.push(updated.id);
      }
    }
  }
  // 同时检索 MEMORY.md（不增计数）
  for (const e of parseMemoryMd(home)) {
    const text = e.text.toLowerCase();
    let overlap = 0;
    for (const t of terms) if (text.includes(t)) overlap++;
    if (overlap > 0) hits.push({ id: e.id, tier: "MEMORY", text: e.text, score: overlap, hits: 0, promoted: true });
  }
  hits.sort((a, b) => b.score - a.score);
  audit(home, "memory.recall", { query, returned: hits.length, promoted });
  return { query, hits: hits.slice(0, k + 3), promoted };
}

// ---------- 日笔记与自动沉淀 ----------
export function journalAppend(home: string, lines: string[], now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const p = path.join(home, "journal", `${day}.md`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let md = readText(p, "");
  if (!md) md = `# ${day} 日笔记（不注入，仅 soul_recall 式检索可见）\n`;
  md += lines.map((l) => `- ${l}`).join("\n") + "\n";
  writeText(p, md);
  return p;
}

/** 低风险自动沉淀（只碰 journal/ 与 episodes 归档标记，不碰 L1/L2/RULES） */
export function curateSession(home: string, sessionId: string, now = new Date()): { moved: number; journal?: string; commit?: string } {
  return withHomeLock(home, () => curateSessionUnlocked(home, sessionId, now));
}

function curateSessionUnlocked(home: string, sessionId: string, now = new Date()): { moved: number; journal?: string; commit?: string } {
  const eps = listTier(home, "M3");
  const mine = eps.filter((e) => e.sessionId === sessionId && !e.archived);
  if (mine.length === 0) return { moved: 0 };
  const lines = mine.map((e) => `${e.ts.slice(11, 16)} [${e.kind || "episode"}] ${e.text}`);
  const journal = journalAppend(home, lines, now);
  const ids = new Set(mine.map((e) => e.id));
  saveTier(home, "M3", eps.map((e) => (ids.has(e.id) ? { ...e, archived: true } : e)));
  audit(home, "memory.curate", { sessionId, moved: mine.length });
  const commit = gitCommitPaths(home, `auto: curate session ${sessionId} → journal (${mine.length} items)`, [
    path.relative(home, journal).replace(/\\/g, "/"),
    TIER_CONFIG.M3.file,
    "audit.log",
  ]);
  return { moved: mine.length, journal, commit };
}