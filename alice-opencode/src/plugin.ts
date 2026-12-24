// opencode 1.4.6 插件入口：完全自有的人格运行时（不依赖任何第三方插件）
import path from "node:path";
import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import { aliceHome, audit, classifyTarget, ensureHome, gitHead, inspectBash, readJson } from "./store.ts";
import { createProposal, listProposals, verifyRules, rulesHash } from "./governance.ts";
import { addMemory, curateSession, listTier, parseMemoryMd, recall, TIER_CONFIG, type TierId } from "./memory.ts";
import { appraisalFromText, appraiseAffect, loadAffect, saveAffect } from "./affect.ts";
import { deriveParams, loadTraits } from "./traits.ts";
import { buildCapsule } from "./capsule.ts";

type Opts = { home?: string };

export const AlicePersonaPlugin = async (input: any, options: Opts = {}) => {
  const home = aliceHome(input?.directory || process.cwd(), options?.home);
  ensureHome(home);
  const workdir = input?.directory || process.cwd();
  // 每个会话最近一次召回的 M3 条目 id（只在内存里，用于决定 M3 是否注入）
  const recalledBySession = new Map<string, string[]>();

  const statusReport = () => {
    const traits = loadTraits(home);
    const affect = loadAffect(home);
    const bonds = readJson<any>(path.join(home, "bonds.json"), {});
    const style = readJson<any>(path.join(home, "style.json"), {});
    const rules = verifyRules(home);
    const pending = listProposals(home).filter((p) => p.status === "pending");
    const counts: Record<string, number> = {};
    for (const t of ["M1", "M2", "M3", "M4"] as TierId[]) counts[t] = listTier(home, t).length;
    return {
      persona_version: gitHead(home) || "unborn",
      rules_sha256: rulesHash(home),
      rules_ok: rules.ok,
      traits: { version: traits.version, current: traits.current, driftEvents: traits.driftLog.length },
      bonds: bonds.relations ?? {},
      style,
      affect: { valence: affect.valence, arousal: affect.arousal, updatedAt: affect.updatedAt },
      memory: { counts, narrativeEntries: parseMemoryMd(home).length },
      pendingProposals: pending.map((p) => p.id),
      note: "以上字段均来自 .alice/ 下的持久记录，可由 alice_status 的证据链复核",
    };
  };

  return {
    tool: {
      alice_status: tool({
        description: "返回爱丽丝人格对象的当前可审计状态（版本、RULES 哈希、L1/L2、记忆计数、待审批提案）。只读。",
        args: {},
        async execute() {
          return JSON.stringify(statusReport(), null, 2);
        },
      }),
      alice_recall: tool({
        description: "从爱丽丝的分层记忆（M1-M4 与 MEMORY.md）召回相关条目；每条命中 +1，命中≥3 的条目会自动升格进 MEMORY.md（叙事通道）。",
        args: { query: z.string().describe("检索词/问题"), k: z.number().optional().describe("最多返回条数，默认 5") },
        async execute(args, ctx) {
          const r = recall(home, args.query, { k: args.k ?? 5 });
          const ids = r.hits.filter((h) => h.tier !== "MEMORY").map((h) => h.id);
          if (ctx?.sessionID) recalledBySession.set(ctx.sessionID, ids);
          if (r.hits.length === 0) return JSON.stringify({ query: r.query, hits: [], promoted: [] });
          return JSON.stringify({
            query: r.query,
            promoted: r.promoted,
            hits: r.hits.map((h) => ({ id: h.id, tier: h.tier, hits: h.hits, score: h.score, text: h.text })),
          });
        },
      }),
      alice_remember: tool({
        description: "把一条值得记住的事实/偏好/教训/事件写入指定记忆层（M1 偏好、M2 当前任务、M3 事件、M4 语义）。低风险自动通道，可逆。",
        args: {
          text: z.string(),
          tier: z.enum(["M1", "M2", "M3", "M4"]).default("M3"),
          kind: z.enum(["fact", "preference", "lesson", "about_me", "about_you", "episode", "skill", "semantic"]).default("fact"),
        },
        async execute(args, ctx) {
          try {
            const item = addMemory(home, { tier: args.tier as TierId, text: args.text, kind: args.kind, sessionId: ctx?.sessionID });
            return JSON.stringify({ ok: true, id: item.id, tier: args.tier });
          } catch (e: any) {
            return JSON.stringify({ ok: false, error: e?.message || String(e) });
          }
        },
      }),
      alice_propose: tool({
        description:
          "发起一条 L2 规则/关系/风格/气质修改提案。只入审批队列，不会立即生效；必须 owner 在会话外运行 `alice approve <id>` 才生效。" +
          "各 target 的负载格式：style={warmth, playfulness, directness}（均为 0~1 数字）；values={优先级键:0~1}（合并进 style.values）；" +
          "bonds={\"relations\":{\"主人\":{\"avoidance\":0~1,\"anxiety\":0~1,\"note\":\"…\"}}}（关系对象只能是已有键）；" +
          "traits 用 signal={OCEAN 键:-1~1}（openness/conscientiousness/extraversion/agreeableness/neuroticism）。字段名写错会被拒绝并返回允许字段。",
        args: {
          target: z.enum(["bonds", "style", "traits", "values"]),
          rationale: z.string(),
          evidence: z.string().describe("证据链接/来源，例如某条记忆 id、某次日笔记"),
          patch: z.string().optional().describe("JSON 字符串。style: {\"playfulness\":0.3}；values: {\"honesty_vs_tact\":0.6}；bonds: {\"relations\":{\"主人\":{\"anxiety\":0.4}}}"),
          signal: z.string().optional().describe("仅 traits 用：JSON 字符串，例如 {\"neuroticism\":0.2}"),
        },
        async execute(args) {
          let patch: Record<string, unknown> | undefined;
          let signal: Record<string, number> | undefined;
          try {
            if (args.patch) patch = JSON.parse(args.patch);
            if (args.signal) signal = JSON.parse(args.signal);
          } catch (e) {
            return JSON.stringify({ ok: false, error: "patch/signal 不是合法 JSON" });
          }
          try {
            const p = createProposal(home, { target: args.target, patch, signal, rationale: args.rationale, evidence: args.evidence, proposedBy: "alice" });
            return JSON.stringify({ ok: true, id: p.id, status: p.status, note: "提案已入队，等待 owner 在会话外审批；未生效" });
          } catch (e: any) {
            return JSON.stringify({ ok: false, error: e?.message || String(e) });
          }
        },
      }),
    },

    "experimental.chat.system.transform": async (i: any, o: any) => {
      const sessionId = i?.sessionID || "global";
      const recalled = recalledBySession.get(sessionId) ?? [];
      const capsule = buildCapsule(home, { recalledIds: recalled });
      o.system.push(capsule.text);
      audit(home, "plugin.inject", { sessionId, version: capsule.version, tokens: capsule.tokens, rulesOk: capsule.rulesOk, recalled: recalled.length });
    },

    "chat.message": async (i: any, o: any) => {
      const parts = Array.isArray(o?.parts) ? o.parts : [];
      const text = parts.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n");
      if (!text) return;
      const delta = appraisalFromText(text);
      const next = appraiseAffect(loadAffect(home), delta, new Date());
      saveAffect(home, next);
      audit(home, "plugin.affect", { sessionId: i?.sessionID, delta, valence: next.valence, arousal: next.arousal });
    },

    "chat.params": async (i: any, o: any) => {
      const traits = loadTraits(home);
      const affect = loadAffect(home);
      const p = deriveParams(traits.current, affect);
      o.temperature = p.temperature;
      o.topP = p.topP;
      audit(home, "plugin.params", { sessionId: i?.sessionID, temperature: p.temperature, topP: p.topP });
    },

    "tool.execute.before": async (i: any, o: any) => {
      const name = i?.tool;
      const args = o?.args ?? {};
      const deny = (reason: string) => {
        audit(home, "plugin.guard.block", { tool: name, sessionId: i?.sessionID, reason, args: JSON.stringify(args).slice(0, 300) });
        throw new Error(`ALICE_GOVERNANCE_BLOCK: ${reason}`);
      };
      if (name === "write" || name === "edit" || name === "patch" || name === "apply_patch" || name === "multiedit") {
        const target = args.filePath ?? args.file_path ?? args.path;
        const c = classifyTarget(home, String(target ?? ""), workdir);
        if (c.protected) deny(`受治理保护的文件不可由 agent 直接改写：${c.rel}`);
      }
      if (name === "bash" && typeof args.command === "string") {
        const r = inspectBash(home, args.command, workdir);
        if (r.blocked) deny(r.reason || "bash 改写受保护文件");
      }
    },

    "permission.ask": async (i: any, o: any) => {
      const pat = String(i?.pattern ?? "");
      const c = classifyTarget(home, pat, workdir);
      if (c.protected && (i?.type === "edit" || i?.type === "write")) o.status = "deny";
    },

    event: async ({ event }: any) => {
      const type = event?.type;
      if (type === "session.idle") {
        const sid = event?.properties?.sessionID ?? event?.properties?.info?.id;
        if (sid) {
          const r = curateSession(home, sid);
          if (r.moved > 0) audit(home, "plugin.session_idle.curated", { sessionId: sid, moved: r.moved });
        }
      }
    },
  };
};

export default AlicePersonaPlugin;