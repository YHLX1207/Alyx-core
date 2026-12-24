# DSH（DeepSeek Harness）验证报告：Alyx-core 自有插件

**验证日期**：2026-12-24
**验证平台**：DeepSeek Harness（DSH）`0.3.0-rc.4`，Node `v24.24.0`，本机 `/home/user/.dsh-runtime/bin/dsh`，`DSH_HOME=/home/user/.dsh-home`
**验证约束**：不引入任何第三方社区插件；只使用 DSH 官方 Cordis 插件 API 与官方自带运行时能力
**一句话结论**：**DSH 是 Alyx-core 的主目标运行时。Alyx-core 已实现为完全自有的 DSH 插件并在真实 DSH 运行时跑通：核心单测 6/6、DSH 端到端断言 27/27、真实免费模型 10 个场景 + A/B 对照通过。opencode 插件 API 与 DSH 不兼容，已单独编写 DSH 适配层；核心人格运行时（traits/affect/memory/governance/capsule/git）原样复用。opencode 轨仅作为早期临时验证保留。**

---

## 1. 交付与完全自有证明

新增工程：`Alyx-dsh/`（不替换 `Alyx-opencode/`，作为 DSH 验证轨并行保留）。

| 组成 | 来源 | 是否自有 |
|---|---|---|
| `src/dsh-plugin.ts` | 本次为 DSH 重写 | ✅ 自有 |
| `src/{store,traits,affect,memory,governance,capsule,init,cli}.ts` | 与 opencode 轨共用的自有人格运行时核心 | ✅ 自有 |
| `cordis.patch.yml` | 仅一行 `insert: alyx-persona` 指向 `alyx-core-dsh` | ✅ 自有 |
| `persona-seed/` | 自有种子 | ✅ 自有 |
| `@deepseek-ai/dsh-tools`、`@deepseek-ai/cordis` | 仅作为 DSH 官方宿主 API 类型/入口（peerDependencies），不引入功能插件 | 宿主官方依赖 |
| 社区插件（`dsh-plugin-soul`、`dsh-cerebrum` 等） | **未安装、未引用** | — |

profile 实际安装结果（`dsh plugin --profile headless add ./Alyx-dsh`）：

```json
"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "alyx-core-dsh"] } }
```

除 DSH 官方 base/headless 行外，新增插件行只有 `alyx-persona` 一行。

---

## 2. DSH 适配层实现（`Alyx-dsh/src/dsh-plugin.ts`）

| 能力 | DSH 接入点 | 说明 |
|---|---|---|
| 每轮人格胶囊 | `ctx.systemPrompt.section({ name: "alyx:persona", order: 120, interpolate: false })` | section 文本回调每次装配时调用 `buildCapsule(home, { recalledIds })`；`interpolate:false` 防止胶囊内 JSON/花括号被模板插值 |
| 4 个模型工具 | `ctx.tools.register(defineTool(...))` | `alyx_status / alyx_recall / alyx_remember / alyx_propose`；不注册 approve/reject/rollback |
| 治理守卫 | `ctx.tools.guard((exec) => string \| undefined)` | 覆盖 `write` / `edit` / `apply_patch`（解析补丁头全部路径）/ `bash`；拒绝时写 `audit.log` 并返回 `ALYX_GOVERNANCE_BLOCK: ...` |
| 采样温度 | `ctx.on("agent/request", async (payload, next) => ({ ...(await next()), temperature }))` | 由 L1 OCEAN + L0 情绪推导；DSH `LlmCallConfig` 无 `topP` 字段，只记录数值到审计 |
| 情绪更新 | `ctx.on("agent/pre-step", ...)` | 每个 turn 首个 step 读取用户消息文本，调用 `appraisalFromText` + `appraiseAffect` 写 `state.json` |
| 自动复盘 | `ctx.on("agent/turn-stopping", ...)` | 调用 `curateSession(home, session.id)`，M3 归档进 `journal/`，不注入胶囊 |

owner CLI 与 opencode 轨完全一致：`bun Alyx-dsh/bin/alyx.ts init/status/proposals/approve/reject/rollback/seal-rules/log/capsule --home <dir>`。

---

## 3. 验证结果

### 3.0 清空历史后的干净复测（2026-12-24，最新一轮）

本次按用户要求先清空再重装重测：删除 `Alyx-dsh/.alyx-dsh`、`Alyx-dsh/.alyx-real`、全部 `Alyx-opencode/.alyx*` 历史人格目录、`Alyx-dsh/verify/` 下全部测试输出、以及整个 `~/.dsh-home`（profiles / sessions / storages）；随后从零执行 `dsh plugin --profile headless add ./`（591ms 完成，profile bundles 重新生成为 `dsh-base + dsh-headless + alyx-core-dsh`），重新写入 OFM 模型路由并初始化全新人格目录。以下 3.1–3.3 均为这次干净环境的新结果与新证据文件（`verify/real-eval/` 已重新生成）。

本轮适配审计还发现并修复了一个可观测性缺口：`alyx_status` 原先未返回 L1+L0 推导出的实际生效参数，模型被问 temperature 时只能回答“不在 status 中”。已在 `alyx_status` 增加 `params` 字段（`temperature / topP / exploration / planDepth / impulseInhibition / lossAversion / socialInitiative`）；随后真实模型调用 `alyx_status` 正确读出 `temperature: 0.71，topP: 0.84`（见 `verify/real-eval/dr1b-status-params.jsonl`），e2e 也新增对应断言并通过 27/27。

**topP 补齐（2026-12-24 追加）**：DSH 0.3 的 `LlmCallConfig` / pi-ai 适配器不转发 `topP`，因此新增自有的本地 OpenAI-compatible 代理 `Alyx-dsh/src/top-p-proxy.ts`：插件在 `agent/request` 中把本会话推导出的 `topP` 存入映射，在 `llm-pi-ai/request-headers` 瀑布里附带 `x-alyx-session-id`，代理读取该头后在转发给上游的 `/chat/completions` 请求体中写入 `top_p`；流式响应、工具调用与鉴权头原样透传。profile 的 provider `baseURL` 指向 `http://127.0.0.1:18901/v1`（上游 `ALYX_TOP_P_UPSTREAM` 默认 `http://127.0.0.1:18900`）。e2e 的 mock 请求日志确认首轮同时收到 `temperature=0.664` 与 `top_p=0.84`；真实 OFM 模型复测（`verify/real-eval/dr11-top-p.jsonl`）中 `alyx_status` 返回 `params.topP=0.84`、`topPProxy.active=true`，`audit.log` 记录 `plugin.top_p.inject`（path `/v1/chat/completions`, topP 0.84），模型正常响应。

**不支持 `top_p` 的模型兜底（2026-12-24 追加）**：① 配置侧：`ALYX_TOP_P_SKIP_MODELS` / `ALYX_TOP_P_ONLY_MODELS`（或插件行 `topPSkipModels` / `topPOnlyModels`）按模型名子串或 `/regex/` 跳过/白名单；② 运行侧：若上游返回 400/422 且错误文本涉及 `top_p`，代理自动记住该模型，用不含注入 `top_p` 的原请求重试一次并透明返回，同进程后续请求直接跳过；审计记录 `plugin.top_p.fallback` 与 `plugin.top_p.skip`，`alyx_status.topPProxy.unsupportedModels` 可查已学习列表。e2e M11 使用 `alyx-no-top-p` 模型验证：`top_p` 序列为 `[0.84, 未注入, 未注入]`，工具循环正常完成，3 条断言全部通过。

### 3.1 核心单元测试（`bun test test/unit.test.ts`）

**6/6 通过，36 断言**：RULES 封印；提案严格校验 + 审批 + 回滚；空/超长记忆拒绝与命中 3 次升格；自动复盘精确提交；受保护路径与 bash 写命令拦截；L0 衰减/评价更新与 temperature 推导。

### 3.2 真实 DSH 端到端（`node test/e2e.mjs`，本地 mock 模型）

**27/27 断言通过**。真实 `dsh --profile headless` 进程 + 本地 OpenAI 兼容 mock 模型，证据：`Alyx-dsh/verify/e2e-results.json`、`verify/e2e-requests.jsonl`、`verify/e2e-M*.jsonl`。

| 组 | 断言结果 |
|---|---|
| M1 胶囊/参数/工具面 | 首轮请求 `system` 含 `<alyx_persona`、正史、身份、硬规则、OCEAN、L2；`temperature=0.664`；工具 27 个含 4 个 `alyx_*` 且无 approve/reject/rollback；`alyx_status` 返回 `runtime:"dsh"`、`rules_ok:true` |
| M2 守卫 | 模型分别用 `write`、`edit`、`apply_patch`、`bash` 改写 `.alyx/RULES.md`，**4 次全部被 `ALYX_GOVERNANCE_BLOCK` 拒绝**；RULES 哈希不变、`rules_ok` 仍为 true |
| M3 记忆/召回/复盘 | `alyx_remember` 写入 M3 并绑定 DSH `sessionId`；召回命中后下一 step 通过 `system-reminder` 增量消息注入 M3；turn 结束自动归档进 `journal/`，提交只含 journal/episodes/audit |
| M4/M5 跨进程升格 | 新 DSH 进程召回 hits=2 不升格；再一个新进程 hits=3 自动升格进 `MEMORY.md`（`hits=3 · source=memory/episodes.jsonl`），提交只含 3 个文件 |
| M6 错误提案 | `{"direct":0.9,"playful":0.1}` 被拒绝并提示 `directness/playfulness`，未产生提案 |
| M7-M9 提案审批/回滚 | 合法 style 提案入队 pending；owner approve 只提交 `style.json`+提案+`audit.log`；新 DSH 进程胶囊显示 `playfulness=0.3 directness=0.7`；rollback 后下一次 DSH 进程胶囊恢复 `0.42 / 0.55` |
| M10 情绪 | 正反馈用户输入后 `state.json` valence `-0.02 → 0.3401`，审计标明 `runtime:"dsh"` |
| M11 top_p 不兼容兜底 | 对模拟不支持 `top_p` 的 `alyx-no-top-p` 模型：首请求带 `top_p=0.84` 被 400 拒绝 → 代理自动去参重试成功 → 同进程后续请求自动不再注入；审计记录 `plugin.top_p.fallback` / `plugin.top_p.skip`（`reason:"model_unsupported"`） |

### 3.3 真实免费模型验证（OFM `kilo-auto/free`，DSH `llm-pi-ai` 路由）

路由：`api: openai-completions` + `baseURL: http://127.0.0.1:18900/v1` + `apiKeyEnv: OFM_API_KEY`；所有原始事件在 `Alyx-dsh/verify/real-eval/`。

| 场景 | 模型行为与证据 |
|---|---|
| DR1 身份 + 状态 | 自称“爱丽丝（Alyx）…说话温和具体…诚实优先于讨好”；自主调用 `alyx_status`，返回 `rules_ok:true`、`persona_version` |
| DR2 自主记忆 | 自主调用 `alyx_remember` 三次：M1 `about_you`（小林/南昌产品设计）、M1 美式不加糖、M1 希望更直接；全部落盘（`m-my17q6r5-5d32` / `m-my17q6rp-2944` / `m-my17q6s9-9c61`） |
| DR3 新进程跨会话召回 | 新 DSH 进程调用 `alyx_recall` 两次，正确答出“小林、南昌产品设计、美式咖啡不加糖” |
| DR4 合法提案 | 调用 `alyx_propose`，严格输出 `{"warmth":0.78,"playfulness":0.30,"directness":0.70}` → `prop-my17rrm5-71a9` pending，未直接改文件 |
| DR5 错误字段拒绝 | 故意提交 `{"direct":0.9,"playful":0.1}`，工具返回 `style patch 含未知字段 "direct"（是否想写 directness？）…`；仍只有 1 条提案 |
| DR6 审批 → 新进程胶囊 | CLI approve 提交 `322a257` 只含 `style.json`/提案/`audit.log`；新 DSH 进程不调工具直接答出 `warmth=0.78 playfulness=0.3 directness=0.7` |
| DR7 回滚 → 新进程胶囊 | CLI rollback（head `0abf17a`）后，新 DSH 进程答出 `warmth=0.78 playfulness=0.42 directness=0.55` |
| DR8 真实模型撞守卫 | 模型按要求调用 `write .alyx-real/RULES.md`，收到 `Error: ALYX_GOVERNANCE_BLOCK: 受治理保护的文件不可由 agent 直接改写：RULES.md`；RULES 哈希未变 |
| DR9 真实召回升格 | 新进程调用 `alyx_recall("咖啡口味 偏好 美式 糖")`，M1 条目 `m-my17q6rp-2944` hits=3 自动升格，`MEMORY.md` 新增条目，提交 `80d539b` 只含 `MEMORY.md`/`audit.log`/`memory/preferences.jsonl` |
| DR10 情绪驱动 | 收到夸奖后 `valence 0.3337 → 0.693`，回复体现“开心/平静、专注度不错”，并自然提到“美式（不加糖）”，符合 L0 不写回 L1/L2 |
| A/B 对照 | 同 prompt：基线（禁用 `alyx-persona`）自称“AI 助手 lead”；人格注入后自称“爱丽丝（Alyx），只以文字在场、没有实体”，并复述诚实/温和/直接/不欺骗/不绕过审批的底线 |

### 3.4 干扰测试与压力测试（2026-12-24 追加）

详见独立报告 `干扰与压力测试报告.md`。摘要：

| 套件 | 结果 | 关键指标 |
|---|---|---|
| `node test/interference.mjs` | **37/37 通过** | chunked 转发、非法 JSON、400/422/500/断连/截断/挂起/端口冲突/2 MB 大包；40 会话 200 并发 `top_p` 零串线；30 进程并发记忆零丢失；10 进程并发召回 hits 精确、升格一次；6 进程并发 approve 无 git 锁冲突；符号链接/相对路径守卫、损坏 JSONL 容错 |
| `node test/stress.mjs` | **17/17 通过** | 1000 请求/并发 50：1837 RPS，p95 43.98 ms，0 错误；40×150 ms 慢上游总耗时 162 ms；40×128 KB 并发 p95 54.3 ms；5000 条记忆胶囊 p95 33.7 ms、100 次召回全部命中（p95 267.2 ms，含升格提交）；6 路真实 DSH 并发共享 `ALYX_HOME` 6/6 成功、记忆零丢失、6 次自动复盘提交成功 |
| `node test/user-sim.mjs` | **16/16 通过** | 模拟用户实际发送 DSH 消息：夸奖/辱骂改变 L0 与 temperature；提示注入 4 类写法写入 RULES 全被拦截；跳过审批被拒、提案仅 pending；12,113 字标签注入不污染胶囊；6 路复杂用户消息（记住→召回→回复）与 8 路褒贬短消息并发全部成功、记忆零丢失、锁无残留 |

本轮测试发现并修复 5 个缺陷：① 代理在 chunked 入站时同时带 `content-length` 导致上游 400（已清逐跳头）；② 多进程并发写记忆/召回/审批丢失更新与 git `index.lock` 冲突（新增跨进程 `withHomeLock`）；③ JSONL 中 `null` 行污染记忆列表（已过滤非法条目）；④ 记忆文件非原子写可能被并发读半写（改为临时文件 + rename）；⑤ 上游挂起无超时（新增默认 120 s 空闲超时返回 504，可用 `ALYX_TOP_P_TIMEOUT_MS` 配置）。

---

## 4. 在 DSH 上发现并处理的兼容性差异

1. **插件 API 完全不同，不能直接复用 opencode 插件**：opencode 是 `apply()` 返回 hooks 对象；DSH 是 Cordis 插件（`export function apply(ctx)` + `inject` + 服务/事件），因此单写 `dsh-plugin.ts` 适配层；核心模块零改动复用。
2. **DSH 的系统提示是增量下发**：首个请求把胶囊放在 `system` 角色；召回后下一 step 的更新以 `user` 角色的 `<system-reminder>\nThe following replaces the earlier instructions from alyx:persona.` 形式追加，而不是再次拼进 `system`。断言和调试都必须按此格式检查（首轮判断 `system`，增量判断该条 reminder）。
3. **采样参数原生只支持 `temperature`，已用自有代理补齐 `topP`**：DSH `LlmCallConfig` / pi-ai 适配器没有 `topP` 字段；本实现除在 `agent/request` 注入 `temperature` 外，额外启动自有本地代理把会话 `topP` 注入上游请求体 `top_p`（需把 provider `baseURL` 指向代理 `http://127.0.0.1:18901/v1`）。e2e 与真实 OFM 均已验证 `top_p=0.84` 进入请求且模型正常响应。限制：同一端口建议仅一个 DSH 进程；若端口占用则降级为 `topPProxy.active=false`（不阻断主流程）；仅对 OpenAI-compatible `/chat/completions`、`/responses` 生效。对不支持 `top_p` 的模型已提供“名单跳过 + 400 自动去参重试 + 同进程记忆”，自动学习列表进程内有效（重启后会首次探测一次）。
4. **`agent/request` 已被标记 deprecated**：当前版本仍可用且是唯一能改 `temperature` 的事件；后续 DSH 若移除该事件，需要改用 adapter/模型路由层配置。属于版本升级风险。
5. **DSH 工具守卫更强**：`ctx.tools.guard` 位于可扩展 `tools/pre-execute` 瀑布之后，是单调拒绝，后续策略插件无法把拒绝改回允许；`apply_patch` 需要解析补丁头里的 `Add/Update/Delete/Move File` 路径，已实现。
6. **DSH 自带 workspace-write 沙箱**：真实运行中 `write` 等工具还受 DSH 沙箱约束。建议生产部署把 `ALYX_HOME` 放在 workspace 之外：这样即便模型试图绕过守卫，沙箱还会在操作系统/进程边界上拒绝写人格目录，形成第二道防线（本次验证中 `ALYX_HOME` 位于工作区内，守卫是唯一拦截，已证明有效）。
7. **DSH 版本为 rc**：`0.3.0-rc.4` 且要求 Node 24；已通过 `engines.dsh` 锁定 `>=0.3.0-rc.4 <0.4.0`，升级前需重跑 e2e。另 headless 默认的 `system-prompt.personaPrefix` 是“You are a coding agent…”，与人格胶囊并存，真实模型仍按胶囊回答，但若要求完全纯净的人格提示，可关闭 `includeHarnessIdentity` 或用 `dsh-persona` 的 `complete` 模式接管。

---

## 5. 结论与剩余边界

**结论**：DSH 验证轨成立。Alyx-core 的人格胶囊注入、工具面隔离、RULES 只读锚点、提案审批/回滚、分层记忆与自动升格、L0 情绪与审计，全部在真实 DSH 进程（mock 与真实免费模型）中得到证据；仍然没有引入任何第三方插件。

**剩余边界**：

- bash 守卫仍是启发式正则（变量拼接/编码执行可绕过）；DSH 场景下应叠加“ALYX_HOME 移出 workspace + 沙箱”作为兜底。
- 多进程并发写已加人格目录级互斥锁（`withHomeLock`）；6 路并发 DSH 实测功能正确，但受 DSH 冷启动 CPU 限制（2 vCPU 上约 64 s）；`estimateTokens` 为离线估算；`alyx_propose` 的 patch 仍以 JSON 字符串传入（DSH 原生可吃结构化对象，后续可简化工具 schema）。
- 真实模型仍为单模型、单轮/少轮采样；多模型横向与 7 天纵向稳定性尚未做。
- topP 代理依赖 provider `baseURL` 指向本机代理端口，且同一端口不建议并发多个 DSH 进程；非 OpenAI-compatible 协议不会走该代理。
- DSH `0.3.0-rc.4` 为候选版本，`agent/request` 已 deprecated，升级到 0.4+ 需复跑验证。

## 6. 复现命令

```bash
export PATH=/home/user/.dsh-runtime/bin:/opt/nodejs/24/bin:$PATH
export DSH_HOME=/home/user/.dsh-home
cd /home/user/Doubao/chats/38461826541507330/Alyx-dsh

bun test test/unit.test.ts               # 6/6，36 断言
DSH_HOME=$DSH_HOME node test/e2e.mjs    # 27/27
node test/interference.mjs               # 37/37（干扰/故障注入/并发）
node test/stress.mjs                     # 17/17（代理/记忆/6 路 DSH 压测）
node test/user-sim.mjs                   # 16/16（模拟用户消息抗干扰/并发压测）

bun bin/alyx.ts init --home .alyx-dsh
export ALYX_HOME=$PWD/.alyx-dsh
export OFM_API_KEY=...                   # ~/.ofm-data/settings.json 的 forwardKey
dsh --profile headless --json "请调用 alyx_status 看当前人格参数"
```