// alyx-host：DSH Web 宿主的 profile 级常驻插件。
// 1) 唯一 Alyx 主会话：拦截 sessionController.create(agentPreset='alyx')，复用 session.json 中的唯一会话。
// 2) 后台心跳：按配置周期运行，从 background/tasks.json 取任务，自动开标准工作台会话并等待完成。
// 3) 通知桥接：完成后写收件箱；非免打扰时用 DSH sessionStatus.mark 给唯一 Alyx 会话加真实未读徽标；
//    免打扰期间只写安静汇报，不弹未读，等主人下次进入时由人格提示读取醒来简报。
import crypto from "node:crypto";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { runStartupMaintenance } from "./maintenance.ts";
import { alyxHome, audit, ensureHome, readJson, writeJson } from "./store.ts";
import {
  activeWorkbenches,
  createWorkbenchRecord,
  updateWorkbenchRecord,
  type WorkbenchRecord,
} from "./workbench.ts";
import {
  canAutoWorkbench,
  computeNextTick,
  isQuietTime,
  loadBackgroundConfig,
  loadBackgroundState,
  nextPendingBackgroundTask,
  recordAutoWorkbench,
  recordTick,
  updateBackgroundTask,
  writeInboxMessage,
  type BackgroundConfig,
  type BackgroundTask,
} from "./background.ts";

export const name = "alyx-host";
export const inject = ["sessionController", "agentPresets"];

type Config = { home?: string; intervalMs?: number };

interface UniqueSession {
  sessionId: string;
  cwd?: string;
  workspaceId?: string;
  agentPreset: "alyx";
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
}

function uniqueSessionPath(home: string): string {
  return path.join(home, "session.json");
}

export function getUniqueSession(home: string): UniqueSession | undefined {
  const s = readJson<UniqueSession | null>(uniqueSessionPath(home), null);
  return s?.sessionId ? s : undefined;
}

export function saveUniqueSession(home: string, input: Omit<UniqueSession, "createdAt" | "updatedAt" | "agentPreset" | "status">): UniqueSession {
  const now = new Date().toISOString();
  const prev = getUniqueSession(home);
  const s: UniqueSession = {
    sessionId: input.sessionId,
    cwd: input.cwd,
    workspaceId: input.workspaceId,
    agentPreset: "alyx",
    status: "active",
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  writeJson(uniqueSessionPath(home), s);
  audit(home, "session.unique.save", { sessionId: s.sessionId, cwd: s.cwd ?? "", workspaceId: s.workspaceId ?? "" });
  return s;
}

function textFromRecords(records: unknown): string {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 12 || v == null || found.join("").length > 6000) return;
    if (typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string" && o.text.trim()) found.push(o.text);
    for (const [k, val] of Object.entries(o)) {
      if (k === "text") continue;
      walk(val, depth + 1);
    }
  };
  if (Array.isArray(records)) for (const r of records) walk(r, 0);
  else walk(records, 0);
  return [...new Set(found)].join("\n").trim().slice(0, 6000);
}

/** 给唯一 Alyx 会话打 DSH 真实未读徽标；失败仅记录审计，不影响消息落盘。 */
async function markUnread(ctx: Context, home: string, sessionId: string): Promise<boolean> {
  const status = (ctx as any).get?.("sessionStatus") ?? (ctx as any).sessionStatus;
  if (!status?.mark) {
    audit(home, "background.notify", { sessionId, channel: "dsh-session-status", ok: false, reason: "unavailable" });
    return false;
  }
  try {
    await status.mark(sessionId, { type: "unread" });
    audit(home, "background.notify", { sessionId, channel: "dsh-session-status", ok: true, type: "unread" });
    return true;
  } catch (e: any) {
    audit(home, "background.notify", { sessionId, channel: "dsh-session-status", ok: false, reason: String(e?.message ?? e) });
    return false;
  }
}

function installUniqueSessionGuard(ctx: Context, home: string): () => void {
  const controller: any = (ctx as any).sessionController;
  const presets: any = (ctx as any).agentPresets;
  const originalCreate = controller.create.bind(controller);
  const originalSelect = presets?.select?.bind(presets);
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.then(() => undefined, () => undefined);
    return p;
  };

  const discoverExistingAlyx = async (): Promise<UniqueSession | undefined> => {
    if (typeof controller.list !== "function") return undefined;
    try {
      const res = await controller.list({}, new AbortController().signal);
      const items: any[] = Array.isArray(res?.items) ? res.items : [];
      const matches = items
        .filter((item) => {
          if (!item || item.blank) return false;
          const preset = item.projectionValues?.agentPreset ?? item.projections?.values?.agentPreset;
          return preset === "alyx";
        })
        .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
      const found = matches[0];
      if (!found?.sessionId) return undefined;
      const saved = saveUniqueSession(home, {
        sessionId: String(found.sessionId),
        cwd: found.cwd ? String(found.cwd) : undefined,
      });
      audit(home, "session.unique.discover", { sessionId: saved.sessionId, cwd: saved.cwd ?? "" });
      return saved;
    } catch (e: any) {
      audit(home, "session.unique.discover.error", { reason: String(e?.message ?? e) });
      return undefined;
    }
  };

  const existingUnique = async (): Promise<UniqueSession | undefined> => {
    const saved = getUniqueSession(home);
    if (saved?.status === "active" && saved.sessionId) {
      try {
        await controller.resolveAgent(saved.sessionId);
        return saved;
      } catch (e: any) {
        audit(home, "session.unique.missing", { sessionId: saved.sessionId, reason: String(e?.message ?? e) });
      }
    }
    // 客户端自动跳回旧会话时不会再走服务端 select，因此宿主需从已有会话中恢复唯一会话记录。
    return discoverExistingAlyx();
  };

  // 插件启动时即尝试恢复唯一会话记录，避免后台未读在首次 select 前失去目标。
  void existingUnique();

  controller.create = (request: any) => {
    if (request?.agentPreset !== "alyx") return originalCreate(request);
    return serialize(async () => {
      const saved = await existingUnique();
      if (saved) {
        audit(home, "session.unique.reuse", { sessionId: saved.sessionId });
        return { sessionId: saved.sessionId, agentPreset: "alyx" };
      }
      const created = await originalCreate(request);
      const s = saveUniqueSession(home, {
        sessionId: String(created.sessionId),
        cwd: request?.cwd,
        workspaceId: request?.workspaceId,
      });
      return { sessionId: s.sessionId, agentPreset: "alyx" };
    });
  };

  // Web 客户端通常先创建空白会话、再调用 agentPresets.select('alyx')。
  if (presets && originalSelect) {
    presets.select = (agent: any, presetId: string) => {
      if (presetId !== "alyx") return originalSelect(agent, presetId);
      return serialize(async () => {
        const saved = await existingUnique();
        const currentId = String(agent?.session?.id ?? agent?.id ?? "");
        if (saved && saved.sessionId !== currentId) {
          audit(home, "session.unique.blocked", { requestedSessionId: currentId, existingSessionId: saved.sessionId });
          throw new Error(`ALYX_UNIQUE_SESSION: 已存在唯一 Alyx 会话 ${saved.sessionId}，请直接打开该会话，不要创建第二个 Alyx 窗口。`);
        }
        const result = await originalSelect(agent, presetId);
        if (currentId && (!saved || saved.sessionId !== currentId)) {
          saveUniqueSession(home, {
            sessionId: currentId,
            cwd: String(agent?.session?.header?.cwd ?? ""),
          });
        } else if (saved) {
          audit(home, "session.unique.reuse", { sessionId: saved.sessionId });
        }
        return result;
      });
    };
  }

  return () => {
    controller.create = originalCreate;
    if (presets && originalSelect) presets.select = originalSelect;
  };
}

function activeBackgroundWorkbenches(home: string): WorkbenchRecord[] {
  return activeWorkbenches(home).filter(
    (w) => w.source === "background" && (w.status === "open" || w.status === "running"),
  );
}

async function finishTask(
  ctx: Context,
  home: string,
  task: BackgroundTask,
  rec: WorkbenchRecord,
  status: "done" | "failed" | "waiting",
  result: string,
): Promise<void> {
  updateBackgroundTask(home, task.id, { status, result });
  updateWorkbenchRecord(home, rec.id, { status: status === "done" ? "idle" : "stopped", lastError: status === "failed" ? result : undefined });
  const msg = writeInboxMessage(home, {
    kind: "work-report",
    workbenchId: rec.id,
    text: `后台工作台「${rec.title}」${status === "done" ? "完成" : status === "waiting" ? "超时暂停" : "失败"}：${result.slice(0, 1200)}`,
  });
  const cfg = loadBackgroundConfig(home);
  const quiet = isQuietTime(cfg, new Date());
  const unique = getUniqueSession(home);
  if (quiet) {
    audit(home, "background.notify.quiet", { messageId: msg.id, workbenchId: rec.id, sessionId: unique?.sessionId ?? "" });
  } else if (unique?.sessionId) {
    await markUnread(ctx, home, unique.sessionId);
  }
}

async function watchWorkbench(ctx: Context, home: string, controller: any, task: BackgroundTask, rec: WorkbenchRecord): Promise<void> {
  try {
    const res = await controller.wait(
      { sessionId: rec.sessionId, timeoutMs: 30 * 60 * 1000, maxMessages: 5 },
      new AbortController().signal,
    );
    if (res?.reason === "idle") {
      const text = textFromRecords(res?.output?.records ?? res?.output ?? res) || "工作台已完成（无文本输出）";
      await finishTask(ctx, home, task, rec, "done", text);
    } else {
      try {
        await controller.cancel({ sessionId: rec.sessionId });
      } catch {
        /* ignore */
      }
      await finishTask(ctx, home, task, rec, "waiting", "工作台等待超时（30 分钟），已暂停，等待主人确认后继续");
    }
  } catch (e: any) {
    await finishTask(ctx, home, task, rec, "failed", String(e?.message ?? e));
  }
}

async function tick(ctx: Context, home: string, controller: any): Promise<void> {
  const cfg: BackgroundConfig = loadBackgroundConfig(home);
  if (!cfg.enabled) return;
  const now = new Date();
  const state = recordTick(home, cfg, now);
  audit(home, "background.tick", { ticks: state.ticks, quiet: isQuietTime(cfg, now), autoWorkbenches: state.autoWorkbenches });

  // 超时兜底：运行超过 30 分钟的自动工作台转为等待主人确认
  for (const rec of activeBackgroundWorkbenches(home)) {
    if (now.getTime() - new Date(rec.createdAt).getTime() > 30 * 60 * 1000) {
      try {
        await controller.cancel({ sessionId: rec.sessionId });
      } catch {
        /* ignore */
      }
      const task = listTasksByWorkbench(home, rec.id);
      if (task) await finishTask(ctx, home, task, rec, "waiting", "工作台运行超过 30 分钟，已暂停等待主人确认");
      else updateWorkbenchRecord(home, rec.id, { status: "stopped", lastError: "timeout" });
    }
  }

  if (!cfg.autoWorkbench || !canAutoWorkbench(home, cfg, now)) return;
  if (activeBackgroundWorkbenches(home).length >= 1) {
    audit(home, "background.auto_workbench.skip", { reason: "active_limit" });
    return;
  }
  const task = nextPendingBackgroundTask(home);
  if (!task) return;

  const unique = getUniqueSession(home);
  const cwd = task.cwd || unique?.cwd || process.cwd();
  try {
    const created = await controller.create({ cwd, agentPreset: "standard" });
    const rec = createBackgroundWorkbenchRecord(home, task, String(created.sessionId), cwd);
    updateBackgroundTask(home, task.id, { status: "running", workbenchId: rec.id });
    recordAutoWorkbench(home, now);
    audit(home, "background.auto_workbench.start", { taskId: task.id, workbenchId: rec.id, sessionId: rec.sessionId });
    await controller.prompt(
      {
        requestId: `alyx-bg-${crypto.randomUUID()}`,
        sessionId: rec.sessionId,
        mode: "queue",
        content: [{ type: "text", text: task.acceptance ? `${task.prompt}\n\n验收条件：${task.acceptance}` : task.prompt }],
      },
      new AbortController().signal,
    );
    void watchWorkbench(ctx, home, controller, task, rec);
  } catch (e: any) {
    audit(home, "background.auto_workbench.error", { taskId: task.id, message: String(e?.message ?? e) });
    updateBackgroundTask(home, task.id, { status: "failed", result: String(e?.message ?? e) });
  }
}

function listTasksByWorkbench(home: string, workbenchId: string): BackgroundTask | undefined {
  return readJson<{ items?: BackgroundTask[] }>(path.join(home, "background", "tasks.json"), { items: [] }).items?.find(
    (t) => t.workbenchId === workbenchId && t.status === "running",
  );
}

function createBackgroundWorkbenchRecord(home: string, task: BackgroundTask, sessionId: string, cwd: string): WorkbenchRecord {
  return createWorkbenchRecord(home, {
    sessionId,
    title: `工作台 · ${task.title}`,
    task: task.prompt,
    cwd,
    agentPreset: "standard",
    source: "background",
    status: "running",
  });
}

export function apply(ctx: Context, config: Config = {}) {
  const home = alyxHome(config.home || process.env.ALYX_HOME || path.join(process.cwd(), ".alyx-dsh"));
  ensureHome(home);
  // 宿主启动自检：派生数据损坏/陈旧锁自动修复，并按节流留快照；不阻断宿主启动。
  runStartupMaintenance(home, { reason: "host-startup" });
  const controller: any = (ctx as any).sessionController;
  const restoreCreate = installUniqueSessionGuard(ctx, home);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let ticking = false;

  const schedule = () => {
    if (stopped) return;
    const cfg = loadBackgroundConfig(home);
    if (!cfg.enabled) return;
    const state = loadBackgroundState(home);
    let next = computeNextTick(cfg, new Date(), state);
    if (nextPendingBackgroundTask(home)) {
      next = new Date(Math.min(next.getTime(), Date.now() + 3000));
    }
    const ms = Math.max(200, next.getTime() - Date.now());
    timer = setTimeout(async () => {
      if (stopped || ticking) return;
      ticking = true;
      try {
        await tick(ctx, home, controller);
      } catch (e: any) {
        audit(home, "background.tick.error", { message: String(e?.message ?? e) });
      } finally {
        ticking = false;
        schedule();
      }
    }, ms);
  };

  schedule();
  ctx.effect(() => () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    restoreCreate();
  });
}

export default { name, inject, apply };