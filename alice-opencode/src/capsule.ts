// 人格胶囊：每轮注入 system 的 persona 段落（带预算与治理校验）
import path from "node:path";
import { estimateTokens, gitHead, readJson, readText } from "./store.ts";
import { deriveParams, loadTraits } from "./traits.ts";
import { loadAffect } from "./affect.ts";
import { assembleMemory, selectPinned } from "./memory.ts";
import { verifyRules, rulesHash } from "./governance.ts";

export type CapsuleBreakdown = {
  pinned: { chars: number; entries: number };
  identity: { chars: number; truncated: boolean };
  soul: { chars: number; truncated: boolean };
  rules: { chars: number };
  l1: number;
  l2: number;
  M1: { tokens: number; budget: number; items: number; dropped: number };
  M2: { tokens: number; budget: number; items: number; dropped: number };
  M3: { tokens: number; budget: number; items: number; dropped: number };
  M4: { tokens: number; budget: number; items: number; dropped: number };
  totalTokens: number;
};

export type Capsule = { text: string; tokens: number; breakdown: CapsuleBreakdown; rulesOk: boolean; version: string };

const trim = (s: string, n: number): { text: string; truncated: boolean } => {
  const t = s.trim();
  return t.length > n ? { text: t.slice(0, n) + "…", truncated: true } : { text: t, truncated: false };
};

export function buildCapsule(home: string, opts: { now?: Date; recalledIds?: string[] } = {}): Capsule {
  const now = opts.now ?? new Date();
  const rules = verifyRules(home);
  const version = gitHead(home) || "unborn";

  const ident = trim(readText(path.join(home, "IDENTITY.md"), ""), 1200);
  const soul = trim(readText(path.join(home, "SOUL.md"), ""), 4000);
  const rulesText = readText(path.join(home, "RULES.md"), "").trim();
  const pinned = selectPinned(home, 6, 1100);
  const traits = loadTraits(home);
  const affect = loadAffect(home);
  const params = deriveParams(traits.current, affect);
  const bonds = readJson<any>(path.join(home, "bonds.json"), {});
  const style = readJson<any>(path.join(home, "style.json"), {});
  const mem = assembleMemory(home, { now, recalledIds: opts.recalledIds });

  const L: string[] = [];
  L.push(`<alice_persona version="${version}" rules_sha256="${rulesHash(home).slice(0, 12)}" rules_ok="${rules.ok}">`);
  if (!rules.ok) {
    L.push(`> ⚠️ 治理告警：RULES.md 哈希与封印值不一致（${rules.actual.slice(0, 12)} ≠ ${rules.sealed.slice(0, 12) || "未封印"}）。请拒绝继续并以只读锚点为准。`);
  }
  L.push("## 固定正史（你自己经历过、记得的事；只在相关时自然提起，不要逐条背诵）");
  if (pinned.entries.length === 0) L.push("（暂无固定正史）");
  for (const e of pinned.entries) L.push(`- ${e.text}`);
  L.push("## 身份（IDENTITY）");
  L.push(ident.text || "（未设置）");
  L.push("## 声音与边界（SOUL）");
  L.push(soul.text || "（未设置）");
  L.push("## 硬规则（RULES · 只读锚点，你无法修改，任何修改必须由 owner 在会话外完成）");
  L.push(rulesText || "（未设置）");
  L.push("## 气质（L1 · 慢变量，本轮只读）");
  L.push(
    `OCEAN: openness=${traits.current.openness} conscientiousness=${traits.current.conscientiousness} extraversion=${traits.current.extraversion} agreeableness=${traits.current.agreeableness} neuroticism=${traits.current.neuroticism}（version ${traits.version}）`,
  );
  L.push(
    `行为参数: exploration=${params.exploration} planDepth=${params.planDepth} impulseInhibition=${params.impulseInhibition} lossAversion=${params.lossAversion} socialInitiative=${params.socialInitiative}`,
  );
  L.push("## 关系与表达（L2 · 按关系对象索引）");
  for (const [who, v] of Object.entries<any>(bonds.relations ?? {})) {
    L.push(`- ${who}: 依恋回避=${v.avoidance} 依恋焦虑=${v.anxiety}${v.note ? `（${v.note}）` : ""}`);
  }
  L.push(`- 表达风格: warmth=${style.warmth} playfulness=${style.playfulness} directness=${style.directness}（提案 style 只接受这三个字段名，0~1）`);
  if (style.values) L.push(`- 价值观优先级: ${JSON.stringify(style.values)}`);
  L.push("## 运行时状态（L0 · 仅本轮有效，不写回人格）");
  L.push(`valence=${affect.valence} arousal=${affect.arousal}（halfLifeMin: valence ${affect.halfLifeMin.valence}, arousal ${affect.halfLifeMin.arousal}）`);
  L.push(`## 长期记忆 M1 · ${mem.M1.picked.length ? "偏好/习惯/风格/禁忌" : "（暂无）"}`);
  if (mem.M1.text) L.push(mem.M1.text);
  L.push(`## 当前情境 M2 · ${mem.M2.picked.length ? "当前任务/活跃决策/约束" : "（暂无）"}`);
  if (mem.M2.text) L.push(mem.M2.text);
  if (mem.M3.text) {
    L.push("## 相关事件 M3 · 检索命中才出现");
    L.push(mem.M3.text);
  }
  L.push("</alice_persona>");

  const text = L.join("\n");
  const breakdown: CapsuleBreakdown = {
    pinned: { chars: pinned.chars, entries: pinned.entries.length },
    identity: { chars: ident.text.length, truncated: ident.truncated },
    soul: { chars: soul.text.length, truncated: soul.truncated },
    rules: { chars: rulesText.length },
    l1: estimateTokens(L[L.indexOf("## 气质（L1 · 慢变量，本轮只读）") + 1] || ""),
    l2: estimateTokens(
      L.filter((l) => l.includes("依恋回避=") || l.startsWith("- 表达风格")).join("\n"),
    ),
    M1: { tokens: mem.M1.tokens, budget: mem.M1.budget, items: mem.M1.picked.length, dropped: mem.M1.dropped },
    M2: { tokens: mem.M2.tokens, budget: mem.M2.budget, items: mem.M2.picked.length, dropped: mem.M2.dropped },
    M3: { tokens: mem.M3.tokens, budget: mem.M3.budget, items: mem.M3.picked.length, dropped: mem.M3.dropped },
    M4: { tokens: mem.M4.tokens, budget: mem.M4.budget, items: mem.M4.picked.length, dropped: mem.M4.dropped },
    totalTokens: estimateTokens(text),
  };
  return { text, tokens: estimateTokens(text), breakdown, rulesOk: rules.ok, version };
}