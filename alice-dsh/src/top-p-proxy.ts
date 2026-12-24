// 自有 topP 注入代理：DSH 0.3 的 LlmCallConfig/pi-ai 适配器目前只透传 temperature，
// 没有 topP/top_p。本代理位于 DSH 与 OpenAI-compatible 上游之间，仅对模型调用请求体
// 注入插件按 L1+L0 推导出的 top_p；流式响应、工具调用、鉴权头全部原样透传。
//
// 兼容性兜底：
//  - 可用 skipModels / onlyModels 按模型名（大小写不敏感子串）跳过或限定注入；
//  - 上游若返回 400/422 且错误与 top_p 相关，自动记住该模型不支持并从原请求去掉 top_p 重试一次；
//  - 同一进程后续请求直接跳过 top_p，不重复撞错。
import http from "node:http";

export type TopPProxy = {
  active: boolean;
  port: number;
  setTopP: (sessionId: string, topP: number) => void;
  unsupportedModels: () => string[];
  close: () => void;
};

export type TopPProxyOptions = {
  port: number;
  upstream: string;
  skipModels?: string[];
  onlyModels?: string[];
  onInject?: (info: { sessionId: string; model: string; topP: number; path: string }) => void;
  onSkip?: (info: { sessionId: string; model: string; reason: string; path: string }) => void;
  onFallback?: (info: { sessionId: string; model: string; topP: number; status: number; path: string; error: string }) => void;
  onError?: (err: Error) => void;
  /** 上游空闲超时（毫秒），默认 120000；超时返回 504 而不是无限挂起 */
  timeoutMs?: number;
};

function matchesModel(model: string, patterns: string[]): boolean {
  if (!model) return false;
  const m = model.toLowerCase();
  return patterns.some((p) => {
    const raw = String(p || "").trim();
    if (!raw) return false;
    // 允许 /regex/ 形式，否则按大小写不敏感子串匹配
    if (raw.length > 2 && raw.startsWith("/") && raw.endsWith("/")) {
      try {
        return new RegExp(raw.slice(1, -1), "i").test(model);
      } catch {
        return false;
      }
    }
    return m.includes(raw.toLowerCase());
  });
}

export function startTopPProxy(opts: TopPProxyOptions): Promise<TopPProxy> {
  const topPBySession = new Map<string, number>();
  let defaultTopP: number | undefined;
  const learnedUnsupported = new Set<string>();
  const skipPatterns = (opts.skipModels ?? []).filter(Boolean);
  const onlyPatterns = (opts.onlyModels ?? []).filter(Boolean);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs as number) > 0 ? (opts.timeoutMs as number) : 120000;
  let upstream: URL;
  try {
    upstream = new URL(opts.upstream);
  } catch {
    return Promise.resolve({
      active: false,
      port: opts.port,
      setTopP() {},
      unsupportedModels: () => [],
      close() {},
    });
  }

  let closed = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const originalBody = Buffer.concat(chunks);
      const reqPath = req.url || "/";
      const isModelCall = req.method === "POST" && /\/chat\/completions\b|\/responses\b/.test(reqPath);
      const sessionId = String(req.headers["x-alice-session-id"] ?? "default");
      const baseHeaders: Record<string, any> = { ...req.headers };
      delete baseHeaders["x-alice-session-id"];
      delete baseHeaders["content-length"];
      // 入站可能是 Transfer-Encoding: chunked；转发时必须清掉，否则与新的 content-length 同时出现会被上游判 400
      delete baseHeaders["transfer-encoding"];
      delete baseHeaders["connection"];
      delete baseHeaders["keep-alive"];
      delete baseHeaders["proxy-connection"];
      baseHeaders.host = upstream.host;

      let sendBody = originalBody;
      let injectedTopP: number | undefined;
      let model = "";
      let skipReason = "";

      try {
        if (isModelCall && originalBody.length > 0) {
          const json = JSON.parse(originalBody.toString("utf8"));
          model = String(json.model ?? "");
          const topP = topPBySession.get(sessionId) ?? defaultTopP;
          if (learnedUnsupported.has(model)) {
            skipReason = "model_unsupported";
          } else if (matchesModel(model, skipPatterns)) {
            skipReason = "model_in_skip_list";
          } else if (onlyPatterns.length > 0 && !matchesModel(model, onlyPatterns)) {
            skipReason = "model_not_in_allowlist";
          } else if (typeof topP !== "number" || !Number.isFinite(topP)) {
            skipReason = "no_top_p_available";
          } else {
            const rounded = Math.round(Math.max(0, Math.min(1, topP)) * 10000) / 10000;
            json.top_p = rounded;
            sendBody = Buffer.from(JSON.stringify(json));
            injectedTopP = rounded;
            opts.onInject?.({ sessionId, model, topP: rounded, path: reqPath });
          }
          if (skipReason) opts.onSkip?.({ sessionId, model, reason: skipReason, path: reqPath });
        }
      } catch (e: any) {
        opts.onError?.(e instanceof Error ? e : new Error(String(e)));
      }

      const forward = (bodyToSend: Buffer, withTopP: boolean, topPValue?: number) => {
        const headers = { ...baseHeaders, "content-length": String(bodyToSend.length) };
        const port = upstream.port || (upstream.protocol === "https:" ? "443" : "80");
        const upReq = http.request(
          {
            protocol: upstream.protocol,
            hostname: upstream.hostname,
            port,
            path: reqPath,
            method: req.method,
            headers,
          },
          (upRes) => {
            const status = upRes.statusCode || 502;
            // 仅对注入了 top_p 且上游明确报参数不支持的 400/422 做去参重试
            if (withTopP && (status === 400 || status === 422)) {
              const errChunks: Buffer[] = [];
              upRes.on("data", (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
              upRes.on("end", () => {
                const errBuf = Buffer.concat(errChunks);
                const errText = errBuf.toString("utf8");
                const topPRejected = /top[_-]?p/i.test(errText);
                if (topPRejected) {
                  if (model) learnedUnsupported.add(model);
                  opts.onFallback?.({
                    sessionId,
                    model,
                    topP: topPValue ?? 0,
                    status,
                    path: reqPath,
                    error: errText.slice(0, 400),
                  });
                  // 用原始请求体（不含注入的 top_p）重试一次
                  forward(originalBody, false);
                  return;
                }
                res.writeHead(status, upRes.headers);
                res.end(errBuf);
              });
              return;
            }
            res.writeHead(status, upRes.headers);
            upRes.pipe(res);
          },
        );
        let upDone = false;
        upReq.setTimeout(timeoutMs, () => {
          const err: any = new Error(`upstream timeout after ${timeoutMs}ms`);
          err.code = "ETIMEDOUT";
          upReq.destroy(err);
        });
        upReq.on("error", (err: any) => {
          if (upDone) return;
          upDone = true;
          opts.onError?.(err instanceof Error ? err : new Error(String(err)));
          if (res.writableEnded || res.destroyed) return;
          if (!res.headersSent) {
            const status = err?.code === "ETIMEDOUT" ? 504 : 502;
            res.writeHead(status, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message: `alice top-p proxy upstream ${status === 504 ? "timeout" : "error"}: ${err?.message || String(err)}`,
                  type: status === 504 ? "upstream_timeout" : "proxy_error",
                },
              }),
            );
          } else {
            res.destroy();
          }
        });
        upReq.end(bodyToSend);
      };

      forward(sendBody, injectedTopP !== undefined, injectedTopP);
    });
    req.on("error", (err) => opts.onError?.(err));
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (active: boolean) => {
      if (settled) return;
      settled = true;
      const addr = server.address();
      const actualPort = addr && typeof addr === "object" ? addr.port : opts.port;
      resolve({
        active,
        port: active ? actualPort : opts.port,
        setTopP(sessionId: string, topP: number) {
          if (!Number.isFinite(topP)) return;
          const v = Math.round(Math.max(0, Math.min(1, topP)) * 10000) / 10000;
          topPBySession.set(sessionId || "default", v);
          defaultTopP = v;
        },
        unsupportedModels: () => Array.from(learnedUnsupported),
        close() {
          if (closed) return;
          closed = true;
          try {
            server.close();
          } catch {
            /* ignore */
          }
        },
      });
    };
    server.on("error", (err: any) => {
      if (err?.code === "EADDRINUSE") {
        // 同机已有代理进程在监听：不阻塞 DSH 启动；本进程 topP 映射无法注入
        finish(false);
        return;
      }
      opts.onError?.(err instanceof Error ? err : new Error(String(err)));
      finish(false);
    });
    server.listen(opts.port, "127.0.0.1", () => finish(true));
  });
}