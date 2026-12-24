// 后台常驻思考的纯逻辑层：预算、免打扰、收件箱、醒来简报。
// 不直接触碰 DSH 会话或通知 UI；宿主插件与客户端通知桥接只调用这里的状态机。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { audit, readJson, withHomeLock, writeJson } from "./store.ts";

export interface BackgroundConfig {
  enabled: boolean;
  /** 心跳间隔（分钟）。宿主按此节奏触发一次后台思考。 */
  intervalMinutes: number;
  /** 免打扰开始/结束时间，24 小时制 HH:MM；start > end 表示跨午夜。 */
  quietStart: string;
  quietEnd: string;
  maxTicksPerDay: number;
  maxProactiveMessagesPerDay: number;
  maxAutoWorkbenchesPerDay: number;
  autoWorkbench: boolean;
  proactiveNotifications: boolean;
}

export const DEFAULT_BACKGROUND_CONFIG: BackgroundConfig = {
  enabled: true,
  intervalMinutes: 45,
  quietStart: "23:30",
  quietEnd: "08:00",
  maxTicksPerDay: 32,
  maxProactiveMessagesPerDay: 8,
  maxAutoWorkbenchesPerDay: 3,
  autoWorkbench: true,
  proactiveNotifications: true,
};

export interface BackgroundState {
  day: string;
  ticks: number;
  proactiveMessages: number;
  autoWorkbenches: number;
  lastTickAt?: string;
  nextTickAt?: string;
}

export interface InboxMessage {
  id: string;
  kind: "notification" | "briefing" | "work-report";
  text: string;
  createdAt: string;
  read: boolean;
  quiet: boolean;
  workbenchId?: string;
}

function dir(home: string): string {
  return path.join(home, "background");
}

function configPath(home: string): string {
  return path.join(dir(home), "config.json");
}

function statePath(home: string): string {
  return path.join(dir(home), "state.json");
}

function inboxDir(home: string): string {
  return path.join(dir(home), "inbox");
}

export function loadBackgroundConfig(home: string): BackgroundConfig {
  const raw = readJson<Partial<BackgroundConfig>>(configPath(home), {});
  return { ...DEFAULT_BACKGROUND_CONFIG, ...raw };
}

export function saveBackgroundConfig(home: string, config: BackgroundConfig): void {
  withHomeLock(home, () => {
    writeJson(configPath(home), config);
    audit(home, "background/config", { ...config });
  });
}

function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return 0;
  return (Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]))) | 0;
}

/** 按本地墙上时间判断免打扰；支持跨午夜时段（如 23:30–07:30）。 */
export function isQuietTime(config: Pick<BackgroundConfig, "quietStart" | "quietEnd">, at: Date): boolean {
  const start = parseHHMM(config.quietStart);
  const end = parseHHMM(config.quietEnd);
  if (start === end) return false;
  const cur = at.getHours() * 60 + at.getMinutes();
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 免打扰结束的本地时间；不在免打扰内返回 null。 */
export function quietEndsAt(config: Pick<BackgroundConfig, "quietStart" | "quietEnd">, at: Date): Date | null {
  if (!isQuietTime(config, at)) return null;
  const end = parseHHMM(config.quietEnd);
  const next = new Date(at);
  next.setHours(Math.floor(end / 60), end % 60, 0, 0);
  if (next.getTime() <= at.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

function dayKey(at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  const d = String(at.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function loadBackgroundState(home: string, at = new Date()): BackgroundState {
  const raw = readJson<Partial<BackgroundState>>(statePath(home), {});
  const today = dayKey(at);
  if (raw.day !== today) {
    return {
      day: today,
      ticks: 0,
      proactiveMessages: 0,
      autoWorkbenches: 0,
      lastTickAt: raw.lastTickAt,
      nextTickAt: raw.nextTickAt,
    };
  }
  return {
    day: today,
    ticks: Number(raw.ticks ?? 0),
    proactiveMessages: Number(raw.proactiveMessages ?? 0),
    autoWorkbenches: Number(raw.autoWorkbenches ?? 0),
    lastTickAt: raw.lastTickAt,
    nextTickAt: raw.nextTickAt,
  };
}

export function saveBackgroundState(home: string, state: BackgroundState): void {
  writeJson(statePath(home), state);
}

/** 计算下一次心跳时间；落在免打扰内时顺延到免打扰结束。 */
export function computeNextTick(config: BackgroundConfig, at: Date, state?: BackgroundState): Date {
  const base = new Date(at.getTime() + Math.max(0.05, config.intervalMinutes) * 60_000);
  if (!config.enabled) return base;
  if (state && state.ticks >= config.maxTicksPerDay) {
    const tomorrow = new Date(at);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    return new Date(Math.max(base.getTime(), tomorrow.getTime()));
  }
  const quietEnd = quietEndsAt(config, base);
  return quietEnd ? new Date(Math.max(base.getTime(), quietEnd.getTime())) : base;
}

export function recordTick(home: string, config: BackgroundConfig, at = new Date()): BackgroundState {
  const state = loadBackgroundState(home, at);
  state.ticks += 1;
  state.lastTickAt = at.toISOString();
  state.nextTickAt = computeNextTick(config, at, state).toISOString();
  saveBackgroundState(home, state);
  return state;
}

export function canAutoWorkbench(home: string, config: BackgroundConfig, at = new Date()): boolean {
  if (!config.enabled || !config.autoWorkbench) return false;
  return loadBackgroundState(home, at).autoWorkbenches < config.maxAutoWorkbenchesPerDay;
}

export function recordAutoWorkbench(home: string, at = new Date()): BackgroundState {
  const state = loadBackgroundState(home, at);
  state.autoWorkbenches += 1;
  saveBackgroundState(home, state);
  return state;
}

function inboxPath(home: string, id: string): string {
  return path.join(inboxDir(home), `${id}.json`);
}

export function writeInboxMessage(
  home: string,
  input: { kind: InboxMessage["kind"]; text: string; workbenchId?: string; now?: Date },
): InboxMessage {
  const now = input.now ?? new Date();
  const config = loadBackgroundConfig(home);
  const msg: InboxMessage = {
    id: `msg-${crypto.randomUUID().slice(0, 8)}`,
    kind: input.kind,
    text: input.text,
    createdAt: now.toISOString(),
    read: false,
    quiet: isQuietTime(config, now),
    workbenchId: input.workbenchId,
  };
  withHomeLock(home, () => {
    writeJson(inboxPath(home, msg.id), msg);
    audit(home, "background/inbox", { id: msg.id, kind: msg.kind, quiet: msg.quiet, workbenchId: msg.workbenchId });
  });
  return msg;
}

export function listInbox(home: string): InboxMessage[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(inboxDir(home)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readJson<InboxMessage | null>(path.join(inboxDir(home), n), null))
    .filter((m): m is InboxMessage => Boolean(m && typeof m.id === "string"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function markInboxRead(home: string, id: string): InboxMessage | undefined {
  return withHomeLock(home, () => {
    const p = inboxPath(home, id);
    const msg = readJson<InboxMessage | null>(p, null);
    if (!msg) return undefined;
    msg.read = true;
    writeJson(p, msg);
    audit(home, "background/inbox-read", { id: msg.id });
    return msg;
  });
}


export interface BackgroundTask {
  id: string;
  title: string;
  prompt: string;
  cwd?: string;
  acceptance?: string;
  createdAt: string;
  updatedAt: string;
  status: "pending" | "running" | "done" | "failed" | "waiting";
  workbenchId?: string;
  result?: string;
}

interface BackgroundTaskFile {
  version: 1;
  items: BackgroundTask[];
}

function tasksPath(home: string): string {
  return path.join(dir(home), "tasks.json");
}

export function listBackgroundTasks(home: string): BackgroundTask[] {
  const data = readJson<BackgroundTaskFile>(tasksPath(home), { version: 1, items: [] });
  return Array.isArray(data.items) ? data.items : [];
}

export function enqueueBackgroundTask(
  home: string,
  input: { title?: string; prompt: string; cwd?: string; acceptance?: string; now?: Date },
): BackgroundTask {
  const now = (input.now ?? new Date()).toISOString();
  const task: BackgroundTask = {
    id: `task-${crypto.randomUUID().slice(0, 8)}`,
    title: (input.title?.trim() || input.prompt.trim().slice(0, 48) || "后台任务").slice(0, 120),
    prompt: input.prompt,
    cwd: input.cwd,
    acceptance: input.acceptance,
    createdAt: now,
    updatedAt: now,
    status: "pending",
  };
  withHomeLock(home, () => {
    const items = listBackgroundTasks(home);
    items.push(task);
    writeJson(tasksPath(home), { version: 1, items } satisfies BackgroundTaskFile);
    audit(home, "background/task-enqueue", { id: task.id, title: task.title });
  });
  return task;
}

export function updateBackgroundTask(
  home: string,
  id: string,
  patch: Partial<Pick<BackgroundTask, "status" | "workbenchId" | "result">>,
): BackgroundTask | undefined {
  return withHomeLock(home, () => {
    const items = listBackgroundTasks(home);
    const task = items.find((t) => t.id === id);
    if (!task) return undefined;
    Object.assign(task, patch);
    task.updatedAt = new Date().toISOString();
    writeJson(tasksPath(home), { version: 1, items } satisfies BackgroundTaskFile);
    audit(home, "background/task-update", { id: task.id, status: task.status, workbenchId: task.workbenchId });
    return task;
  });
}

export function nextPendingBackgroundTask(home: string): BackgroundTask | undefined {
  return listBackgroundTasks(home).find((t) => t.status === "pending");
}

export interface WakeBriefing {
  generatedAt: string;
  quiet: boolean;
  unread: InboxMessage[];
  quietWorkReports: InboxMessage[];
  text: string;
}

/** 醒来简报：未读主动消息 + 免打扰期间安静完成的工作汇报。 */
export function buildWakeBriefing(home: string, at = new Date()): WakeBriefing {
  const unread = listInbox(home).filter((m) => !m.read);
  const quietWorkReports = unread.filter((m) => m.quiet && m.kind === "work-report");
  const lines: string[] = [];
  if (unread.length === 0) {
    lines.push("你醒来时没有新的未读消息。");
  } else {
    lines.push(`你不在时留下了 ${unread.length} 条未读：`);
    for (const m of unread) lines.push(`- [${m.kind}${m.quiet ? "/免打扰期间" : ""}] ${m.text}`);
  }
  return {
    generatedAt: at.toISOString(),
    quiet: isQuietTime(loadBackgroundConfig(home), at),
    unread,
    quietWorkReports,
    text: lines.join("\n"),
  };
}