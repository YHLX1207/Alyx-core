// 本地确定性“模拟 LLM”（OpenAI 兼容 /v1/chat/completions，SSE 流式）
// 用途：在没有外部模型配额的环境里，端到端验证 opencode 1.4.6 真实运行时 + 自有人格插件
// 控制文件（环境变量 MOCK_SCRIPT）：{ "scenario": "名字", "steps": [ {type:"text",text:"..."} | {type:"tool",name:"...",args:{...}} ] }
// 每个“主请求”（带 tools）消费一个 step；“标题生成”等无 tools 请求固定回文本且不消费 step。
import http from "node:http";
import fs from "node:fs";

const PORT = Number(process.env.MOCK_PORT || 4123);
const SCRIPT = process.env.MOCK_SCRIPT || "./verify/e2e-script.json";
const LOG = process.env.MOCK_LOG || "./verify/e2e-requests.jsonl";

let lastScenario = null;
let cursor = 0;
let callSeq = 0;

function loadScript() {
  try {
    const s = JSON.parse(fs.readFileSync(SCRIPT, "utf8"));
    if (s.scenario !== lastScenario) {
      lastScenario = s.scenario;
      cursor = 0;
    }
    return s;
  } catch {
    return { scenario: "fallback", steps: [{ type: "text", text: "NO_SCRIPT" }] };
  }
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "alice-test", object: "model" }] }));
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const script = loadScript();
    // 模拟“不支持 top_p 的模型”：收到 top_p 就返回 400，且不消费脚本 step
    if (String(body.model || "").includes("no-top-p") && body.top_p !== undefined) {
      fs.appendFileSync(
        LOG,
        JSON.stringify({
          ts: new Date().toISOString(),
          scenario: script.scenario,
          cursor,
          main: hasTools,
          model: body.model,
          temperature: body.temperature,
          top_p: body.top_p,
          rejected: true,
        }) + "\n",
      );
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'top_p' is not supported by this model.", type: "invalid_request_error", param: "top_p", code: "unsupported_parameter" } }));
      return;
    }
    let step;
    if (!hasTools) {
      step = { type: "text", text: "E2E_TITLE" };
    } else {
      step = script.steps[cursor++] || { type: "text", text: "NO_MORE_STEPS" };
    }
    const rec = {
      ts: new Date().toISOString(),
      scenario: script.scenario,
      cursor,
      main: hasTools,
      model: body.model,
      temperature: body.temperature,
      top_p: body.top_p,
      stream: body.stream,
      toolNames: (body.tools || []).map((t) => t.function?.name),
      system: (body.messages || [])
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n"),
      messages: body.messages || [],
      step,
    };
    fs.appendFileSync(LOG, JSON.stringify(rec) + "\n");

    const base = { id: "chatcmpl-" + Date.now(), object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model || "alice-test" };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
    if (step.type === "tool") {
      const id = `call_${++callSeq}`;
      send({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: null,
              tool_calls: [{ index: 0, id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args || {}) } }],
            },
            finish_reason: null,
          },
        ],
      });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    send({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("MOCK_READY " + PORT);
});