// L1 气质特质层：OCEAN 数值化先验 + 慢速漂移公式 + 行为生成参数映射
import path from "node:path";
import { readJson, writeJson } from "./store.ts";

export const OCEAN_KEYS = ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"] as const;
export type OceanKey = (typeof OCEAN_KEYS)[number];
export type Traits = Record<OceanKey, number>;

export type TraitsFile = {
  version: number;
  prior: Traits;
  current: Traits;
  updatedAt: string;
  driftLog: Array<{ ts: string; key: OceanKey; from: number; to: number; signal: number; proposalId?: string }>;
};

export const DEFAULT_PRIOR: Traits = {
  openness: 0.88,
  conscientiousness: 0.58,
  extraversion: 0.55,
  agreeableness: 0.86,
  neuroticism: 0.24,
};

export const DRIFT = { eta: 0.01, rho: 0.005 };

export function clip01(x: number): number {
  return Math.max(0, Math.min(1, x));
}
export function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** 设计公式：t' = clip(t + η·signal − ρ·(t − prior), 0, 1) */
export function stepTrait(t: number, prior: number, signal: number, eta = DRIFT.eta, rho = DRIFT.rho): number {
  return clip01(t + eta * signal - rho * (t - prior));
}

export function makeTraitsFile(prior: Traits = DEFAULT_PRIOR, now = new Date()): TraitsFile {
  return { version: 1, prior: { ...prior }, current: { ...prior }, updatedAt: now.toISOString(), driftLog: [] };
}

export function loadTraits(home: string): TraitsFile {
  return readJson<TraitsFile>(path.join(home, "traits.json"), makeTraitsFile(DEFAULT_PRIOR));
}

export function saveTraits(home: string, t: TraitsFile): void {
  writeJson(path.join(home, "traits.json"), t);
}

/** 受治理的单步漂移：仅由 CLI approve 调用（agent 工具不暴露此函数） */
export function applyTraitSignal(
  home: string,
  signal: Partial<Record<OceanKey, number>>,
  proposalId?: string,
  now = new Date(),
  eta = DRIFT.eta,
  rho = DRIFT.rho,
): TraitsFile {
  const tf = loadTraits(home);
  for (const k of OCEAN_KEYS) {
    const raw = signal[k];
    if (typeof raw !== "number" || raw === 0) continue;
    const s = clamp(raw, -1, 1); // 证据信号归一化到 [-1,1]，防止一次提案把气质顶到边界
    const from = tf.current[k];
    const to = stepTrait(from, tf.prior[k], s, eta, rho);
    if (to !== from) {
      tf.current[k] = to;
      tf.driftLog.push({ ts: now.toISOString(), key: k, from, to, signal: s, proposalId });
    }
  }
  tf.version += 1;
  tf.updatedAt = now.toISOString();
  saveTraits(home, tf);
  return tf;
}

export type AffectInput = { valence: number; arousal: number };

export type DerivedParams = {
  temperature: number;
  topP: number;
  exploration: number;
  planDepth: number;
  impulseInhibition: number;
  lossAversion: number;
  socialInitiative: number;
};

/** L1 气质 + L0 状态 → 可执行决策参数（确定性、可单测） */
export function deriveParams(traits: Traits, affect: AffectInput = { valence: 0, arousal: 0 }): DerivedParams {
  const { openness: o, conscientiousness: c, extraversion: e, agreeableness: a, neuroticism: n } = traits;
  const exploration = clip01(0.2 + 0.6 * o);
  const planDepth = clip01(0.2 + 0.7 * c);
  const impulseInhibition = clip01(0.1 + 0.8 * c - 0.4 * n);
  const lossAversion = clip01(0.2 + 0.5 * n + 0.2 * c);
  const socialInitiative = clip01(0.1 + 0.7 * e);
  const temperature = clamp(0.55 + 0.35 * (o - 0.5) * 2 - 0.15 * (c - 0.5) * 2 + 0.08 * affect.valence, 0.2, 1.1);
  const topP = clamp(0.85 + 0.1 * (e - 0.5) * 2, 0.7, 0.99);
  return {
    temperature: Math.round(temperature * 1000) / 1000,
    topP: Math.round(topP * 1000) / 1000,
    exploration: Math.round(exploration * 1000) / 1000,
    planDepth: Math.round(planDepth * 1000) / 1000,
    impulseInhibition: Math.round(impulseInhibition * 1000) / 1000,
    lossAversion: Math.round(lossAversion * 1000) / 1000,
    socialInitiative: Math.round(socialInitiative * 1000) / 1000,
  };
}