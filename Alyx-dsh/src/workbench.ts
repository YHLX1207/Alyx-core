// 工作台记录：Alyx 通过 DSH 会话控制器开出的工作台会话，与唯一 Alyx 主会话分开记账。
// 这里只维护 Alyx 自己的账本；真正的 DSH 会话创建/发送/取消由 alyx-control 插件完成。
import crypto from "node:crypto";
import path from "node:path";
import { audit, readJson, withHomeLock, writeJson } from "./store.ts";

export type WorkbenchStatus = "open" | "running" | "idle" | "stopped" | "closed" | "failed";

export interface WorkbenchRecord {
  id: string;
  sessionId: string;
  title: string;
  task: string;
  cwd: string;
  agentPreset: string;
  status: WorkbenchStatus;
  source: "alyx" | "background" | "owner";
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

interface WorkbenchFile {
  version: 1;
  items: WorkbenchRecord[];
}

const FILE = "workbenches.json";

export function workbenchPath(home: string): string {
  return path.join(home, FILE);
}

export function listWorkbenches(home: string): WorkbenchRecord[] {
  const data = readJson<WorkbenchFile>(workbenchPath(home), { version: 1, items: [] });
  return Array.isArray(data.items) ? data.items : [];
}

export function getWorkbench(home: string, idOrSession: string): WorkbenchRecord | undefined {
  return listWorkbenches(home).find((w) => w.id === idOrSession || w.sessionId === idOrSession);
}

export function createWorkbenchRecord(
  home: string,
  input: {
    sessionId: string;
    title?: string;
    task: string;
    cwd: string;
    agentPreset?: string;
    source?: WorkbenchRecord["source"];
    status?: WorkbenchStatus;
    now?: Date;
  },
): WorkbenchRecord {
  const now = (input.now ?? new Date()).toISOString();
  const rec: WorkbenchRecord = {
    id: `wb-${crypto.randomUUID().slice(0, 8)}`,
    sessionId: input.sessionId,
    title: (input.title?.trim() || input.task.trim().slice(0, 48) || "未命名工作台").slice(0, 120),
    task: input.task,
    cwd: input.cwd,
    agentPreset: input.agentPreset ?? "standard",
    status: input.status ?? "running",
    source: input.source ?? "alyx",
    createdAt: now,
    updatedAt: now,
  };
  withHomeLock(home, () => {
    const items = listWorkbenches(home);
    items.push(rec);
    writeJson(workbenchPath(home), { version: 1, items } satisfies WorkbenchFile);
    audit(home, "workbench/open", { id: rec.id, sessionId: rec.sessionId, title: rec.title, source: rec.source });
  });
  return rec;
}

export function updateWorkbenchRecord(
  home: string,
  idOrSession: string,
  patch: Partial<Pick<WorkbenchRecord, "title" | "status" | "lastError">>,
): WorkbenchRecord | undefined {
  return withHomeLock(home, () => {
    const items = listWorkbenches(home);
    const item = items.find((w) => w.id === idOrSession || w.sessionId === idOrSession);
    if (!item) return undefined;
    if (patch.title !== undefined) item.title = patch.title.trim().slice(0, 120) || item.title;
    if (patch.status !== undefined) item.status = patch.status;
    if (patch.lastError !== undefined) item.lastError = patch.lastError;
    item.updatedAt = new Date().toISOString();
    writeJson(workbenchPath(home), { version: 1, items } satisfies WorkbenchFile);
    audit(home, "workbench/update", { id: item.id, sessionId: item.sessionId, status: item.status });
    return item;
  });
}

export function activeWorkbenches(home: string): WorkbenchRecord[] {
  return listWorkbenches(home).filter((w) => w.status === "open" || w.status === "running" || w.status === "idle");
}