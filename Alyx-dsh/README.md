# alyx-core-dsh（Alyx-core 主实现 · DSH 插件）

**Alyx / 爱丽丝**在 **DeepSeek Harness（DSH）0.3.0-rc.4** 上的**完全自有**插件实现：**DSH 是本项目的主目标运行时**；不引入任何第三方社区插件，只用 DSH 官方开放的 Cordis 插件 API（`systemPrompt` / `tools` / `guard` / `agent/*` 事件）。核心人格运行时（traits / affect / memory / governance / capsule / init / cli）与 `Alyx-opencode/` 共用同一套文件级实现。

> 关系：`Alyx-dsh/` 是主实现；`Alyx-opencode/` 是早期按临时要求做的 opencode 1.4.6 历史验证轨，仅作对照保留，后续改动默认以 DSH 为准。

## 目录

| 路径 | 说明 |
|---|---|
| `src/dsh-plugin.ts` | DSH 适配层：系统提示 section、4 个工具、`ctx.tools.guard`、`agent/request` 温度与 topP 映射、`agent/pre-step` 情绪、`agent/turn-stopping` 自动复盘 |
| `src/top-p-proxy.ts` | 自有本地 OpenAI-compatible 代理：按 DSH 会话 id 注入请求体 `top_p`，补齐 DSH 原生缺失的 topP 参数 |
| `src/{store,traits,affect,memory,governance,capsule,init,cli}.ts` | 自有人格运行时核心（Git 版本化、RULES 封印、分层记忆、提案审批/回滚、胶囊构建） |
| `cordis.patch.yml` | bundle patch：仅挂载 `alyx-core-dsh` 一个自有插件 |
| `persona-seed/` | 可审计人格种子 |
| `bin/alyx.ts` | owner CLI：`init / status / proposals / approve / reject / rollback / seal-rules / log / capsule` |
| `test/unit.test.ts` | 核心不变量单测（6 个用例 / 36 断言） |
| `test/e2e.mjs` | 真实 DSH headless + 本地 OpenAI 兼容 mock 模型端到端（27 条断言） |
| `verify/` | 测试结果与真实模型事件流（`real-eval/*.jsonl`） |

## 环境与安装

DSH 0.3.0-rc.4 要求 Node `^24.22.3 || >=26.13.1`。本机安装在 `~/.dsh-runtime`，使用 Node 24：

```bash
export PATH=~/.dsh-runtime/bin:/opt/nodejs/24/bin:$PATH
export DSH_HOME=~/.dsh-home
dsh --version    # 0.3.0-rc.4

# 以官方 headless profile 为基底安装自有 bundle（linked checkout，不发布 npm）
cd Alyx-dsh
dsh plugin --profile headless add ./
```

`$DSH_HOME/profiles/headless/package.json` 的 `dsh.profile.bundles` 应为：

```json
["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "alyx-core-dsh"]
```

模型路由写在 `$DSH_HOME/profiles/headless/cordis.patch.yml`（下面是本机 OFM 本地网关示例；密钥用环境变量注入，不落盘）：

```yaml
- id: llm-pi-ai
  config:
    providers:
      ofm:
        displayName: Our Free Model (local gateway)
        apiKeyEnv: OFM_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:18901/v1   # 本插件 topP 代理；上游默认 18900
        models:
          - id: kilo-auto/free
            name: Kilo Auto Free
- id: agent-default-model
  config:
    provider: ofm
    model: kilo-auto/free
- id: session-title-llm
  disabled: true
```

**topP 代理说明**：DSH 0.3 的 `LlmCallConfig` / pi-ai 适配器只透传 `temperature`，没有 `topP`。插件启动时会监听 `127.0.0.1:18901`（`ALYX_TOP_P_PORT` 可改），将 DSH 发给 `baseURL` 的 `/v1/chat/completions`（以及 `/responses`）请求体注入按会话推导的 `top_p`，再原样转发到上游 `ALYX_TOP_P_UPSTREAM`（默认 `http://127.0.0.1:18900`）；流式 SSE、工具调用、鉴权头全部原样透传。

**模型不支持 `top_p` 时**：
- 事先规避：`ALYX_TOP_P_SKIP_MODELS="o1,o3,reasoner"`（大小写不敏感子串，或 `/regex/`）跳过指定模型；`ALYX_TOP_P_ONLY_MODELS` 则只对白名单模型注入；也可在插件行写 `topPSkipModels` / `topPOnlyModels` 数组。
- 自动兜底：上游若返回 400/422 且错误文本涉及 `top_p`，代理会记住该模型不支持，用**不含 `top_p` 的原请求**自动重试一次并把结果透明返回；同进程后续请求直接跳过注入。审计记录 `plugin.top_p.fallback` / `plugin.top_p.skip`，`alyx_status.topPProxy.unsupportedModels` 可查看已学习列表（进程内有效）。
- 上游挂起：代理默认 120 秒空闲超时（`ALYX_TOP_P_TIMEOUT_MS` 可调），返回 504 `upstream_timeout`，不会无限阻塞 DSH。
- 端口占用时降级为 inactive（不会阻断 DSH），`alyx_status.topPProxy.active=false` 且审计里 `topPInjected=false`。`ALYX_TOP_P_PROXY=0` 可关闭代理。同一端口只建议运行一个 DSH 进程；多进程并行请给每个进程分配不同的 `ALYX_TOP_P_PORT`。

## 运行

```bash
cd Alyx-dsh
bun bin/alyx.ts init --home .alyx-dsh

export ALYX_HOME=$PWD/.alyx-dsh
export OFM_API_KEY=...     # 来自 ~/.ofm-data/settings.json 的 forwardKey

dsh --profile headless --json \
  "请调用 alyx_status 看一下你当前的人格参数"
```

`ALYX_HOME` 也可在插件行 `config.home` 指定；未指定时按 `ALYX_HOME 环境变量 > 当前目录/.alyx-dsh` 回退。

## 测试

```bash
cd Alyx-dsh
bun test test/unit.test.ts     # 6/6（36 断言）
DSH_HOME=~/.dsh-home node test/e2e.mjs   # 27/27（真实 DSH 进程 + mock 模型）
node test/interference.mjs     # 37/37（故障注入/协议边界/并发写/守卫）
node test/stress.mjs           # 17/17（代理负载/5000 条记忆/6 路 DSH 并发）
node test/user-sim.mjs         # 16/16（模拟用户消息：抗干扰/并发多步用户）
```

干扰与压力测试结论见仓库根目录 `干扰与压力测试报告.md`；结果为 `verify/interference-results.json`、`verify/stress-results.json`、`verify/user-sim-results.json`。

e2e 覆盖：胶囊注入、`temperature=0.664`、`top_p=0.84`、不支持 `top_p` 模型的自动去参重试/跳过、工具面（无 approve/rollback）、`write/edit/apply_patch/bash` 四类 RULES 写入拦截、记忆写入、召回后 `system-reminder` 增量注入、命中 3 次升格、错误/合法提案、owner 审批与回滚后新进程胶囊生效、L0 情绪更新、turn 结束自动复盘与精确 git 提交。

## 与 opencode 轨道的关键差异

| 项 | opencode 1.4.6 轨 | DSH 0.3.0-rc.4 轨 |
|---|---|---|
| 插件入口 | `apply()` 返回 hooks 对象 | Cordis 插件 `export function apply(ctx)`，`inject = ['systemPrompt','tools']` |
| 系统提示注入 | `experimental.chat.system.transform` 每轮 push | `ctx.systemPrompt.section({name:'alyx:persona', order:120})`；DSH 增量变化以 `user` 角色的 `<system-reminder>` 发送 |
| 采样参数 | 可设 `temperature` 与 `topP` | `LlmCallConfig` 只有 `temperature`；`topP` 由插件自有本地代理注入 `top_p`（需 provider `baseURL` 指向代理端口 18901） |
| 工具守卫 | `tool.execute.before` + `permission.ask` | `ctx.tools.guard`（单调拒绝，位于可扩展策略之后，后续监听器无法翻案） |
| 自动化钩子 | `event(session.idle)` | `agent/turn-stopping`（自动复盘）+ `agent/pre-step`（情绪）+ `agent/request`（温度，DSH 已标 deprecated） |
| 文件工具参数 | `filePath / file_path / path` | `write/edit` 用 `file_path`；`apply_patch` 需解析补丁头中的 `Add/Update/Delete/Move File` 路径 |

详细验证结论与边界见仓库根目录 `DSH验证报告.md`。