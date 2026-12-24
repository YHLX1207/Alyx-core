// DSH (DeepSeek Harness) 插件入口：完全自有的人格运行时（不依赖任何第三方社区插件）
// 仅通过 DSH 官方开放的 Cordis 插件 API 接入：systemPrompt / tools / agent 事件。
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { alyxHome, audit, classifyTarget, ensureHome, gitHead, inspectBash, readJson, withHomeLock } from "./store.ts";
import { createProposal, listProposals, verifyRules, rulesHash } from "./governance.ts";
import { addMemory, curateSession, listTier, parseMemoryMd, recall, type TierId } from "./memory.ts";
import { appraisalFromText, appraiseAffect, loadAffect, saveAffect } from "./affect.ts";
import { deriveParams, loadTraits } from "./traits.ts";
import { buildCapsule } from "./capsule.ts";
import { startTopPProxy, type TopPProxy } from "./top-p-proxy.ts";
import { registerControlTools } from "./alyx-control.ts";
import { buildWakeBriefing, markInboxRead } from "./background.ts";
import { healthCheck, runStartupMaintenance } from "./maintenance.ts";

export const name = "alyx-core-dsh";
export const inject = ["systemPrompt", "tools"];

type Config = {
  home?: string;
  /** 是否启用本地 top_p 注入代理（默认 true；可用 ALYX_TOP_P_PROXY=0 关闭） */
  topPProxy?: boolean;
  /** 本代理监听端口（默认 18901；可用 ALYX_TOP_P_PORT 覆盖） */
  topPPort?: number;
  /** 上游 OpenAI-compatible 源站（默认 http://127.0.0.1:18900；可用 ALYX_TOP_P_UPSTREAM 覆盖） */
  topPUpstream?: string;
  /** 跳过注入 top_p 的模型名模式（子串或 /regex/；也可用 ALYX_TOP_P_SKIP_MODELS 逗号分隔） */
  topPSkipModels?: string[] | string;
  /** 仅对这些模型注入 top_p（留空表示全部；也可用 ALYX_TOP_P_ONLY_MODELS 逗号分隔） */
  topPOnlyModels?: string[] | string;
  /** 上游空闲超时（毫秒；也可用 ALYX_TOP_P_TIMEOUT_MS 覆盖） */
  topPTimeoutMs?: number;
};

function patternsOf(v: string[] | string | undefined): string[] {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  return arr.map((x) => String(x).trim()).filter(Boolean);
}

const TIERS = ["M1", "M2", "M3", "M4"] as const;
const KINDS = ["fact", "preference", "lesson", "about_me", "about_you", "episode", "skill", "semantic"] as const;
const TARGETS = ["bonds", "style", "traits", "values"] as const;

function textOf(message: any): string {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

function patchPaths(input: string): string[] {
  const paths: string[] = [];
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) paths.push(m[1]);
  return paths;
}

export async function apply(ctx: Context, config: Config = {}) {
  const home = alyxHome(config.home || process.env.ALYX_HOME || path.join(process.cwd(), ".alyx-dsh"));
  ensureHome(home);
  // 启动自维护：自检 + 仅派生数据的安全修复 + 节流快照；失败只记审计，不阻塞 DSH。
  runStartupMaintenance(home, { reason: "plugin-startup" });
  const workdir = process.cwd();

  // top_p 注入代理：DSH 0.3 的 LlmCallConfig/pi-ai 适配器未暴露 topP，
  // 这里用自有本地代理补齐；DSH 的 provider 需指向本代理（如 http://127.0.0.1:18901/v1）。
  const topPEnabled = config.topPProxy ?? process.env.ALYX_TOP_P_PROXY !== "0";
  const topPPort = Number(config.topPPort ?? process.env.ALYX_TOP_P_PORT ?? 18901);
  const topPUpstream = String(config.topPUpstream ?? process.env.ALYX_TOP_P_UPSTREAM ?? "http://127.0.0.1:18900");
  const topPSkipModels = patternsOf(config.topPSkipModels ?? process.env.ALYX_TOP_P_SKIP_MODELS);
  const topPOnlyModels = patternsOf(config.topPOnlyModels ?? process.env.ALYX_TOP_P_ONLY_MODELS);
  const topPTimeoutMs = Number(config.topPTimeoutMs ?? process.env.ALYX_TOP_P_TIMEOUT_MS ?? 120000);
  let topPProxy: TopPProxy = { active: false, port: topPPort, setTopP() {}, unsupportedModels: () => [], close() {} };
  if (topPEnabled) {
    topPProxy = await startTopPProxy({
      port: topPPort,
      upstream: topPUpstream,
      skipModels: topPSkipModels,
      onlyModels: topPOnlyModels,
      timeoutMs: topPTimeoutMs,
      onInject: (info) => audit(home, "plugin.top_p.inject", { runtime: "dsh", ...info }),
      onSkip: (info) => audit(home, "plugin.top_p.skip", { runtime: "dsh", ...info }),
      onFallback: (info) => audit(home, "plugin.top_p.fallback", { runtime: "dsh", ...info }),
      onError: (e) => audit(home, "plugin.top_p.proxy_error", { runtime: "dsh", message: e.message }),
    });
    audit(home, "plugin.top_p.proxy", { runtime: "dsh", active: topPProxy.active, port: topPProxy.port, skipModels: topPSkipModels, onlyModels: topPOnlyModels });
  }
  ctx.effect(() => () => topPProxy.close());
  // 每个会话最近一次召回的 M3 条目 id（内存中；决定 M3 是否注入胶囊）
  const recalledBySession = new Map<string, string[]>();
  const injectedKeys = new Set<string>();
  const appraised = new Set<string>();
  const briefingDelivered = new Map<string, Set<string>>();

  const statusReport = () => {
    const traits = loadTraits(home);
    const affect = loadAffect(home);
    const bonds = readJson<any>(path.join(home, "bonds.json"), {});
    const style = readJson<any>(path.join(home, "style.json"), {});
    const rules = verifyRules(home);
    const params = deriveParams(traits.current, affect);
    const pending = listProposals(home).filter((p) => p.status === "pending");
    const counts: Record<string, number> = {};
    for (const t of TIERS) counts[t] = listTier(home, t).length;
    const health = healthCheck(home);
    return {
      persona_version: gitHead(home) || "unborn",
      rules_sha256: rulesHash(home),
      rules_ok: rules.ok,
      traits: { version: traits.version, current: traits.current, driftEvents: traits.driftLog.length },
      bonds: bonds.relations ?? {},
      style,
      affect: { valence: affect.valence, arousal: affect.arousal, updatedAt: affect.updatedAt },
      params: {
        temperature: params.temperature,
        topP: params.topP,
        exploration: params.exploration,
        planDepth: params.planDepth,
        impulseInhibition: params.impulseInhibition,
        lossAversion: params.lossAversion,
        socialInitiative: params.socialInitiative,
      },
      memory: { counts, narrativeEntries: parseMemoryMd(home).length },
      pendingProposals: pending.map((p) => p.id),
      topPProxy: { active: topPProxy.active, port: topPProxy.port, unsupportedModels: topPProxy.unsupportedModels() },
      maintenance: {
        status: health.status,
        issues: health.issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message })),
        rulesOk: health.rules.ok,
        snapshots: health.backup.count,
        latestSnapshot: health.backup.latest ?? null,
        backupsDir: health.backup.dir,
      },
      runtime: "dsh",
      note: "以上字段均来自 ALYX_HOME 下的持久记录，可由 alyx_status 的证据链复核",
    };
  };

  // 1) 每轮系统提示注入人格胶囊（与 opencode 版同一套 capsule 逻辑）
  ctx.systemPrompt.section({
    name: "alyx:persona",
    order: 120,
    interpolate: false,
    text: (assemble: any) => {
      const sessionId = String(assemble?.session?.id ?? "global");
      const recalled = recalledBySession.get(sessionId) ?? [];
      const capsule = buildCapsule(home, { recalledIds: recalled });
      const key = `${sessionId}:${capsule.version}:${recalled.length}`;
      if (!injectedKeys.has(key)) {
        injectedKeys.add(key);
        audit(home, "plugin.inject", {
          runtime: "dsh",
          sessionId,
          version: capsule.version,
          tokens: capsule.tokens,
          rulesOk: capsule.rulesOk,
          recalled: recalled.length,
        });
      }
      const briefing = buildWakeBriefing(home);
      if (briefing.unread.length > 0) {
        const ids = briefingDelivered.get(sessionId) ?? new Set<string>();
        for (const m of briefing.unread) ids.add(m.id);
        briefingDelivered.set(sessionId, ids);
        return `${capsule.text}\n\n<alyx_background_briefing>\n${briefing.text}\n</alyx_background_briefing>`;
      }
      return capsule.text;
    },
  });

  // 2) 工具面：只注册 4 个运行时工具，不暴露 approve/reject/rollback（治理权在 owner CLI）
  ctx.tools.register(
    defineTool({
      name: "alyx_status",
      description: "返回爱丽丝人格对象的当前可审计状态（版本、RULES 哈希、L1/L2、情绪、记忆计数、待审批提案）。只读。",
      parameters: {},
      output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
      async execute() {
        return JSON.stringify(statusReport(), null, 2);
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "alyx_recall",
      description: "从爱丽丝的分层记忆（M1-M4 与 MEMORY.md）召回相关条目；每条命中 +1，命中≥3 的条目会自动升格进 MEMORY.md（叙事通道）。",
      parameters: {
        query: { type: "string", required: true, description: "检索词/问题" },
        k: { type: "number", description: "最多返回条数，默认 5" },
      },
      output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
      async execute(args, exec: any) {
        const sid = String(exec?.agent?.session?.id ?? "global");
        const r = recall(home, args.query, { k: args.k ?? 5 });
        recalledBySession.set(sid, r.hits.filter((h) => h.tier !== "MEMORY").map((h) => h.id));
        return JSON.stringify({
          query: r.query,
          promoted: r.promoted,
          hits: r.hits.map((h) => ({ id: h.id, tier: h.tier, hits: h.hits, score: h.score, text: h.text })),
        });
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "alyx_remember",
      description: "把一条值得记住的事实/偏好/教训/事件写入指定记忆层（M1 偏好、M2 当前任务、M3 事件、M4 语义）。低风险自动通道，可逆。",
      parameters: {
        text: { type: "string", required: true, description: "要记住的文本" },
        tier: { type: "string", enum: TIERS, description: "记忆层，默认 M3" },
        kind: { type: "string", enum: KINDS, description: "记忆类型，默认 fact" },
      },
      output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
      async execute(args, exec: any) {
        try {
          const tier = (args.tier ?? "M3") as TierId;
          const sid = String(exec?.agent?.session?.id ?? "global");
          const item = addMemory(home, { tier, text: args.text, kind: args.kind ?? "fact", sessionId: sid });
          return JSON.stringify({ ok: true, id: item.id, tier });
        } catch (e: any) {
          return JSON.stringify({ ok: false, error: e?.message || String(e) });
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "alyx_propose",
      description:
        "发起一条 L2 规则/关系/风格/气质修改提案。只入审批队列，不会立即生效；必须 owner 在会话外运行 `alyx approve <id>` 才生效。" +
        "各 target 的负载格式：style={warmth, playfulness, directness}（均为 0~1 数字）；values={优先级键:0~1}（合并进 style.values）；" +
        'bonds={"relations":{"主人":{"avoidance":0~1,"anxiety":0~1,"note":"…"}}}（关系对象只能是已有键）；' +
        "traits 用 signal={OCEAN 键:-1~1}（openness/conscientiousness/extraversion/agreeableness/neuroticism）。字段名写错会被拒绝并返回允许字段。",
      parameters: {
        target: { type: "string", required: true, enum: TARGETS, description: "修改目标" },
        rationale: { type: "string", required: true, description: "理由" },
        evidence: { type: "string", required: true, description: "证据链接/来源，例如某条记忆 id、某次日笔记" },
        patch: { type: "string", description: 'JSON 字符串。style: {"playfulness":0.3}；values: {"honesty_vs_tact":0.6}；bonds: {"relations":{"主人":{"anxiety":0.4}}}' },
        signal: { type: "string", description: '仅 traits 用：JSON 字符串，例如 {"neuroticism":0.2}' },
      },
      output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
      async execute(args) {
        let patch: Record<string, unknown> | undefined;
        let signal: Record<string, number> | undefined;
        try {
          if (args.patch) patch = JSON.parse(args.patch);
          if (args.signal) signal = JSON.parse(args.signal);
        } catch {
          return JSON.stringify({ ok: false, error: "patch/signal 不是合法 JSON" });
        }
        try {
          const p = createProposal(home, {
            target: args.target as any,
            patch,
            signal,
            rationale: args.rationale,
            evidence: args.evidence,
            proposedBy: "alyx",
          });
          return JSON.stringify({ ok: true, id: p.id, status: p.status, note: "提案已入队，等待 owner 在会话外审批；未生效" });
        } catch (e: any) {
          return JSON.stringify({ ok: false, error: e?.message || String(e) });
        }
      },
    }),
  );

  // 3) 工具守卫：受保护人格文件禁止被 write/edit/apply_patch/bash 直接改写
  // 工作台控制与后台状态工具：无 sessionController 时调用会明确报不可用
  registerControlTools(ctx as any, home);

  ctx.tools.guard((exec: any) => {
    const toolName = String(exec?.name ?? "");
    const args = (exec?.arguments ?? {}) as any;
    const agentWorkdir = String(exec?.agent?.session?.header?.cwd ?? workdir);
    const deny = (reason: string, target?: string) => {
      audit(home, "plugin.guard.block", {
        runtime: "dsh",
        tool: toolName,
        sessionId: String(exec?.agent?.session?.id ?? "global"),
        reason,
        target: target ?? "",
      });
      return `ALYX_GOVERNANCE_BLOCK: ${reason}`;
    };

    if (toolName === "write" || toolName === "edit") {
      const target = String(args.file_path ?? args.filePath ?? args.path ?? "");
      const c = classifyTarget(home, target, agentWorkdir);
      if (c.protected) return deny(`受治理保护的文件不可由 agent 直接改写：${c.rel}`, target);
    }
    if (toolName === "apply_patch" && typeof args.input === "string") {
      for (const target of patchPaths(args.input)) {
        const c = classifyTarget(home, target, agentWorkdir);
        if (c.protected) return deny(`受治理保护的文件不可由 agent 直接改写：${c.rel}`, target);
      }
    }
    if (toolName === "bash" && typeof args.command === "string") {
      const r = inspectBash(home, args.command, agentWorkdir);
      if (r.blocked) return deny(r.reason || "bash 改写受保护文件", args.command);
    }
    return undefined;
  });

  // 4) 采样参数：L1 OCEAN + L0 情绪 -> temperature（DSH LlmCallConfig 只支持 temperature）
  ctx.on("agent/request", async (payload: any, next: any) => {
    const cfg = await next();
    const traits = loadTraits(home);
    const affect = loadAffect(home);
    const p = deriveParams(traits.current, affect);
    const sessionId = String(payload?.agent?.session?.id ?? "global");
    topPProxy.setTopP(sessionId, p.topP);
    audit(home, "plugin.params", {
      runtime: "dsh",
      sessionId,
      temperature: p.temperature,
      topP: p.topP,
      topPInjected: topPProxy.active,
      topPPort: topPProxy.port,
      note: topPProxy.active
        ? "temperature 经 DSH agent/request 注入；top_p 经自有本地代理按会话注入"
        : "top_p 代理未激活（端口占用或已禁用），本次仅注入 temperature",
    });
    return { ...cfg, temperature: p.temperature };
  });

  // 4b) 给 pi-ai 发出的请求打上 DSH sessionId 头，供 top_p 代理按会话选择映射值
  (ctx as any).on("llm-pi-ai/request-headers", (request: any, headers: Headers, next: () => Headers) => {
    const out = next();
    if (request?.sessionId) out.set("x-alyx-session-id", String(request.sessionId));
    return out;
  });

  // 5) 情绪更新：每个 turn 的首个 step 读取用户文本，更新 L0 效价/唤醒
  ctx.on("agent/pre-step", async (payload: any, next: any) => {
    try {
      if (payload?.step === 1 && Array.isArray(payload?.messages)) {
        // 主人发言即视为已看到当前会话：清除 DSH 手动未读徽标（read 会清 manualUnread）
        try {
          const status = (ctx as any).get?.("sessionStatus") ?? (ctx as any).sessionStatus;
          const sid = String(payload?.agent?.session?.id ?? "");
          if (sid && status?.mark) {
            await status.mark(sid, { type: "read", throughTurn: Number.MAX_SAFE_INTEGER });
          }
        } catch {
          /* 未读状态不可用不影响主流程 */
        }
        for (const m of payload.messages) {
          const mid = String(m?.id ?? "");
          if (mid && appraised.has(mid)) continue;
          const text = textOf(m);
          if (!text.trim()) continue;
          if (mid) appraised.add(mid);
          const delta = appraisalFromText(text);
          const nextAffect = withHomeLock(home, () => {
            const a = appraiseAffect(loadAffect(home), delta, new Date());
            saveAffect(home, a);
            return a;
          });
          audit(home, "plugin.affect", {
            runtime: "dsh",
            sessionId: String(payload?.agent?.session?.id ?? "global"),
            delta,
            valence: nextAffect.valence,
            arousal: nextAffect.arousal,
          });
        }
      }
    } catch {
      /* 情绪通道失败不影响主流程 */
    }
    return next();
  });

  // 6) turn 结束自动复盘：把本会话的 M3 事件收进 journal/（不注入胶囊）
  ctx.on("agent/turn-stopping", async (payload: any) => {
    try {
      const sid = String(payload?.agent?.session?.id ?? "");
      if (!sid) return;
      const r = curateSession(home, sid);
      if (r.moved > 0) audit(home, "plugin.session_idle.curated", { runtime: "dsh", sessionId: sid, moved: r.moved });
      const delivered = briefingDelivered.get(sid);
      if (delivered?.size) {
        for (const id of delivered) markInboxRead(home, id);
        audit(home, "plugin.briefing.delivered", { runtime: "dsh", sessionId: sid, count: delivered.size });
        briefingDelivered.delete(sid);
      }
    } catch {
      /* 自动复盘失败不影响主流程 */
    }
  });
}

export default { name, inject, apply };