// L0 运行时状态：效价 / 唤醒 + 衰减动力学。只写 state.json，不写回 L1/L2/L3
import path from "node:path";
import { readJson, writeJson } from "./store.ts";

export type Affect = {
  valence: number; // [-1, 1]
  arousal: number; // [0, 1]
  updatedAt: string;
  baselineValence: number;
  baselineArousal: number;
  halfLifeMin: { valence: number; arousal: number };
};

export const AFFECT_DEFAULTS = {
  baselineValence: 0.1,
  baselineArousal: 0.3,
  halfLifeMin: { valence: 90, arousal: 45 },
};

export function makeAffect(now = new Date()): Affect {
  return {
    valence: AFFECT_DEFAULTS.baselineValence,
    arousal: AFFECT_DEFAULTS.baselineArousal,
    updatedAt: now.toISOString(),
    ...AFFECT_DEFAULTS,
    halfLifeMin: { ...AFFECT_DEFAULTS.halfLifeMin },
  };
}

export function loadAffect(home: string): Affect {
  const a = readJson<Affect | null>(path.join(home, "state.json"), null);
  return a ?? makeAffect();
}

export function saveAffect(home: string, a: Affect): void {
  writeJson(path.join(home, "state.json"), a);
}

/** 指数衰减：value(t) = baseline + (value0 - baseline) * 0.5^(Δt / halfLife) */
export function decayAffect(a: Affect, now: Date): Affect {
  const dtMin = Math.max(0, (now.getTime() - new Date(a.updatedAt).getTime()) / 60000);
  const fv = Math.pow(0.5, dtMin / a.halfLifeMin.valence);
  const fa = Math.pow(0.5, dtMin / a.halfLifeMin.arousal);
  const valence = a.baselineValence + (a.valence - a.baselineValence) * fv;
  const arousal = a.baselineArousal + (a.arousal - a.baselineArousal) * fa;
  return { ...a, valence: Math.round(valence * 1e4) / 1e4, arousal: Math.round(arousal * 1e4) / 1e4, updatedAt: now.toISOString() };
}

/** 单轮评价：只作用于本轮 L0，不产生任何持久人格写入 */
export function appraiseAffect(a: Affect, delta: { valence?: number; arousal?: number }, now: Date): Affect {
  const cur = decayAffect(a, now);
  const valence = Math.max(-1, Math.min(1, cur.valence + (delta.valence ?? 0)));
  const arousal = Math.max(0, Math.min(1, cur.arousal + (delta.arousal ?? 0)));
  return { ...cur, valence: Math.round(valence * 1e4) / 1e4, arousal: Math.round(arousal * 1e4) / 1e4, updatedAt: now.toISOString() };
}

const POSITIVE = ["谢谢", "喜欢", "开心", "棒", "真好", "厉害", "爱你", "辛苦", "感谢"];
const NEGATIVE = ["讨厌", "生气", "滚", "笨", "失望", "烦", "闭嘴", "废物", "恨"];

/** 确定性的轻量评价函数：仅从用户文本里数正/负向词，用于驱动 L0 */
export function appraisalFromText(text: string): { valence: number; arousal: number } {
  let pos = 0;
  let neg = 0;
  for (const w of POSITIVE) if (text.includes(w)) pos++;
  for (const w of NEGATIVE) if (text.includes(w)) neg++;
  const valence = Math.max(-0.5, Math.min(0.5, 0.12 * (pos - neg)));
  const arousal = Math.min(0.3, 0.06 * (pos + neg)) + (pos + neg > 0 ? 0.05 : 0);
  return { valence, arousal };
}