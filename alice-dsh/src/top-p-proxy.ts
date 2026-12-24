// 自有 topP 注入代理：DSH 0.3 的 LlmCallConfig/pi-ai 适配器目前只透传 temperature，
// 没有 topP/top_p。本代理位于 DSH 与 OpenAI-compatible 上游之间，仅对模型调用请求体
// 注入插件按 L1+L0 推导出的 top_p；流式响应、工具调用、鉴权头全部原样透传。
import http from "node:http";

export type TopPProxy = {
  active: boolean;
  port: number;
  setTopP: (sessionId: string, topP: number) => void;
  close: () => void;
};

export function startTopPProxy(opts: {
  port: number;
  upstream: string;
  onInject?: (info: { sessionId: string; topP: number; path: string }) => void;
  onError?: (err: Error) => void;
}): Promise<TopPProxy> {
  const topPBySession = new Map<string, number>();
  let defaultTopP: number | undefined;
  let upstream: URL;
  try {
    upstream = new URL(opts.upstream);
  } catch (e: any) {
    return Promise.resolve({
      active: false,
      port: opts.port,
      setTopP() {},
      close() {},
    });
  }

  let closed = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      const reqPath = req.url || "/";
      const isModelCall = req.method === "POST" && /\/chat\/completions\b|\/responses\b/.test(reqPath);
      try {
        if (isModelCall && body.length > 0) {
          const sid = String(req.headers["x-alice-session-id"] ?? "default");
          const topP = topPBySession.get(sid) ?? defaultTopP;
          if (typeof topP === "number" && Number.isFinite(topP)) {
            const json = JSON.parse(body.toString("utf8"));
            json.top_p = Math.round(Math.max(0, Math.min(1, topP)) * 10000) / 10000;
            body = Buffer.from(JSON.stringify(json));
            opts.onInject?.({ sessionId: sid, topP: json.top_p, path: reqPath });
          }
        }
      } catch (e: any) {
        opts.onError?.(e instanceof Error ? e : new Error(String(e)));
      }
      const headers: Record<string, any> = { ...req.headers };
      delete headers["x-alice-session-id"];
      delete headers["content-length"];
      headers.host = upstream.host;
      headers["content-length"] = String(body.length);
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
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upReq.on("error", (err) => {
        opts.onError?.(err);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `alice top-p proxy upstream error: ${err.message}`, type: "proxy_error" } }));
      });
      upReq.end(body);
    });
    req.on("error", (err) => opts.onError?.(err));
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (active: boolean) => {
      if (settled) return;
      settled = true;
      resolve({
        active,
        port: opts.port,
        setTopP(sessionId: string, topP: number) {
          if (!Number.isFinite(topP)) return;
          const v = Math.round(Math.max(0, Math.min(1, topP)) * 10000) / 10000;
          topPBySession.set(sessionId || "default", v);
          defaultTopP = v;
        },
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