// alyx-control：Alyx 对 DSH 工作台会话的控制面（不使用 subagent）。
// 通过 DSH 原生 sessionController 新建同工作区的标准 preset 会话、投递任务、等待/取消。
// 只有宿主确实提供 sessionController（通常为 dsh web）时才注册工具；headless 单元测试不会误触发。
import crypto from "node:crypto";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { alyxHome, ensureHome } from "./store.ts";
import {
  activeWorkbenches,
  createWorkbenchRecord,
  getWorkbench,
  listWorkbenches,
  updateWorkbenchRecord,
  type WorkbenchRecord,
} from "./workbench.ts";
import { buildWakeBriefing, enqueueBackgroundTask, loadBackgroundConfig, loadBackgroundState } from "./background.ts";

export const name = "alyx-control";
export const inject = ["tools"];

type Config = { home?: string };

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function controllerOf(ctx: any): any | undefined {
  return ctx.get?.("sessionController") ?? ctx.sessionController;
}

function textFromRecords(records: unknown): string {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 12 || v == null || found.join("").length > 6000) return;
    if (typeof v === "string") return;
    if (typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string" && o.text.trim()) found.push(o.text);
    if (typeof o.content === "string" && o.type === "text") found.push(o.content);
    for (const [k, val] of Object.entries(o)) {
      if (k === "text" || k === "content") continue;
      walk(val, depth + 1);
    }
  };
  if (Array.isArray(records)) for (const r of records) walk(r, 0);
  else walk(records, 0);
  const text = [...new Set(found)].join("\n").trim();
  if (text) return text.slice(0, 6000);
  try {
    return JSON.stringify(records).slice(0, 6000);
  } catch {
    return String(records).slice(0, 6000);
  }
}

function output(label: string, value: unknown) {
  return `${label}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`;
}

const toolOutput = {
  schema: { type: "string" as const },
  render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
};

export function apply(ctx: Context, config: Config = {}) {
  const home = alyxHome(config.home || process.env.ALYX_HOME || path.join(process.cwd(), ".alyx-dsh"));
  ensureHome(home);
  registerControlTools(ctx as any, home);
}

export function registerControlTools(ctx: any, home: string) {
  const controller = () => controllerOf(ctx);
  const cwdOf = (exec: any, explicit?: string) =>
    explicit || str(exec?.agent?.session?.header?.cwd || exec?.agent?.cwd || exec?.cwd) || process.cwd();

  const requireController = () => {
    const c = controller();
    if (!c) throw new Error("DSH 宿主未提供 sessionController；工作台控制仅在 dsh web 等带会话控制器的宿主中可用。");
    return c;
  };

  const register = (tool: any) => ctx.tools.register(tool);

  register(
    defineTool({
      name: "alyx_workbench_open",
      description:
        "在同工作区新建一个标准模式（非 Alyx、非子代理）的工作台会话并投递任务，返回 Alyx 自己的工作台账本记录。用于把并行工作交给独立会话窗口。",
      parameters: {
        task: { type: "string", required: true, description: "投递给工作台会话的完整任务说明" },
        title: { type: "string", description: "工作台标题（可选，默认取任务开头）" },
        cwd: { type: "string", description: "工作目录（默认当前会话工作区）" },
        agentPreset: { type: "string", description: "工作台使用的 DSH preset，默认 standard" },
        source: { type: "string", enum: ["alyx", "background", "owner"], description: "发起来源，默认 alyx" },
      },
      output: toolOutput,
      async execute(args: any, exec: any) {
        const c = requireController();
        const cwd = cwdOf(exec, args.cwd);
        const agentPreset = str(args.agentPreset, "standard") || "standard";
        const created = await c.create({ cwd, agentPreset });
        const sessionId = String(created?.sessionId ?? "");
        if (!sessionId) throw new Error("创建 DSH 工作台会话失败：sessionController.create 未返回 sessionId。");
        const rec = createWorkbenchRecord(home, {
          sessionId,
          title: args.title,
          task: args.task,
          cwd,
          agentPreset: String(created?.agentPreset ?? agentPreset),
          source: (args.source ?? "alyx") as WorkbenchRecord["source"],
          status: "running",
        });
        try {
          await c.prompt(
            {
              requestId: `alyx-wb-${crypto.randomUUID()}`,
              sessionId,
              mode: "queue",
              content: [{ type: "text", text: String(args.task) }],
            },
            new AbortController().signal,
          );
        } catch (e: any) {
          updateWorkbenchRecord(home, rec.id, { status: "failed", lastError: String(e?.message ?? e) });
          throw e;
        }
        return output("已打开工作台：", rec);
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_send",
      description: "向已打开的 Alyx 工作台会话继续投递一条消息（排队）。可用工作台 id 或 sessionId 定位。",
      parameters: {
        id: { type: "string", required: true, description: "工作台 id（wb-xxxx）或 DSH sessionId" },
        message: { type: "string", required: true, description: "要追加的消息" },
      },
      output: toolOutput,
      async execute(args: any) {
        const rec = getWorkbench(home, args.id);
        if (!rec) throw new Error(`未找到工作台：${args.id}`);
        const c = requireController();
        await c.prompt(
          {
            requestId: `alyx-wb-${crypto.randomUUID()}`,
            sessionId: rec.sessionId,
            mode: "queue",
            content: [{ type: "text", text: String(args.message) }],
          },
          new AbortController().signal,
        );
        const updated = updateWorkbenchRecord(home, rec.id, { status: "running", lastError: "" }) ?? rec;
        return output("已投递到工作台：", updated);
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_wait",
      description: "等待工作台会话空闲或超时，并返回它最新的助手输出摘要；适合 Alyx 开完工作台后收集结果。",
      parameters: {
        id: { type: "string", required: true, description: "工作台 id 或 sessionId" },
        timeoutMs: { type: "number", description: "最长等待毫秒数，默认 30000" },
        maxMessages: { type: "number", description: "最多返回的助手消息条数，默认 8" },
      },
      output: toolOutput,
      async execute(args: any) {
        const rec = getWorkbench(home, args.id);
        if (!rec) throw new Error(`未找到工作台：${args.id}`);
        const c = requireController();
        const timeoutMs = Math.max(1000, Math.min(300000, Number(args.timeoutMs ?? 30000)));
        const result = await c.wait({
          sessionId: rec.sessionId,
          timeoutMs,
          maxMessages: Math.max(1, Math.min(50, Number(args.maxMessages ?? 8))),
        });
        if (result?.reason === "idle") updateWorkbenchRecord(home, rec.id, { status: "idle" });
        return output(`工作台等待结果（${result?.reason ?? "unknown"}）：`, {
          workbench: getWorkbench(home, rec.id),
          output: textFromRecords(result?.output?.records ?? result?.output ?? result),
        });
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_list",
      description: "列出 Alyx 自己的全部工作台记录（可按是否活跃过滤）。只读。",
      parameters: { activeOnly: { type: "boolean", description: "仅返回 open/running/idle 的工作台" } },
      output: toolOutput,
      async execute(args: any) {
        return output("工作台列表：", args?.activeOnly ? activeWorkbenches(home) : listWorkbenches(home));
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_status",
      description: "读取工作台账本记录；若宿主可读，还会附带 DSH 会话的实时运行状态。只读。",
      parameters: { id: { type: "string", required: true, description: "工作台 id 或 sessionId" } },
      output: toolOutput,
      async execute(args: any) {
        const rec = getWorkbench(home, args.id);
        if (!rec) throw new Error(`未找到工作台：${args.id}`);
        let state: unknown = null;
        try {
          state = await controller()?.state?.({ sessionId: rec.sessionId });
        } catch (e: any) {
          state = { error: String(e?.message ?? e) };
        }
        return output("工作台状态：", { record: rec, live: state });
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_stop",
      description: "请求取消工作台会话当前回合，并把账本状态标为 stopped。",
      parameters: { id: { type: "string", required: true, description: "工作台 id 或 sessionId" } },
      output: toolOutput,
      async execute(args: any) {
        const rec = getWorkbench(home, args.id);
        if (!rec) throw new Error(`未找到工作台：${args.id}`);
        await requireController().cancel({ sessionId: rec.sessionId });
        const updated = updateWorkbenchRecord(home, rec.id, { status: "stopped" });
        return output("已停止工作台：", updated);
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_workbench_close",
      description: "结束一个工作台：先取消运行中的回合，再在 Alyx 账本中标为 closed（不删除 DSH 会话历史）。",
      parameters: { id: { type: "string", required: true, description: "工作台 id 或 sessionId" } },
      output: toolOutput,
      async execute(args: any) {
        const rec = getWorkbench(home, args.id);
        if (!rec) throw new Error(`未找到工作台：${args.id}`);
        const c = controller();
        try {
          if (c?.cancel) await c.cancel({ sessionId: rec.sessionId });
        } catch {
          /* 已空闲则忽略取消失败 */
        }
        const updated = updateWorkbenchRecord(home, rec.id, { status: "closed" });
        return output("已关闭工作台：", updated);
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_background_enqueue",
      description: "把一件适合稍后推进的任务放入后台队列；常驻心跳会在限额内自动创建标准工作台执行，完成结果进入收件箱/醒来简报。不可逆操作应在任务文本里注明等待主人确认。",
      parameters: {
        prompt: { type: "string", required: true, description: "交给后台工作台的完整任务说明" },
        title: { type: "string", description: "任务标题（可选）" },
        cwd: { type: "string", description: "工作目录（默认当前会话工作区）" },
        acceptance: { type: "string", description: "验收条件（可选）" },
      },
      output: toolOutput,
      async execute(args: any, exec: any) {
        const task = enqueueBackgroundTask(home, {
          prompt: String(args.prompt),
          title: args.title,
          cwd: args.cwd || cwdOf(exec),
          acceptance: args.acceptance,
        });
        return output("已加入后台任务队列：", task);
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_wake_briefing",
      description: "返回 Alyx 的醒来简报：未读主动消息与免打扰期间安静完成的工作汇报。",
      parameters: {},
      output: toolOutput,
      async execute() {
        return output("醒来简报：", buildWakeBriefing(home));
      },
    }),
  );

  register(
    defineTool({
      name: "alyx_background_status",
      description: "查看后台常驻思考的配置、今日预算使用情况与当前是否处于免打扰时段。只读。",
      parameters: {},
      output: toolOutput,
      async execute() {
        const cfg = loadBackgroundConfig(home);
        const state = loadBackgroundState(home);
        const briefing = buildWakeBriefing(home);
        return output("后台状态：", { config: cfg, state, quiet: briefing.quiet, unreadCount: briefing.unread.length });
      },
    }),
  );
}