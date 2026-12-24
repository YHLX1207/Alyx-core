# Alyx-core

**Alyx / 爱丽丝**：面向 **DeepSeek Harness（DSH）** 的**完全自有**人格运行时插件。

- **主实现**：`alice-dsh/` — 运行于 DSH `0.3.0-rc.4`，只使用 DSH 官方 Cordis 插件 API（`systemPrompt` / `tools` / `guard` / `agent/*` 事件），不引入任何第三方社区插件。
- **历史验证轨**：`alice-opencode/` — 早期按临时要求做的 opencode 1.4.6 验证实现，仅作对照保留，**不是主目标运行时**。

目标：让“人格”成为可审计、可回滚、分层演化的运行时对象，而不是一段写死的 prompt。

## 仓库内容

| 路径 | 说明 |
|---|---|
| `alice-dsh/` | **主实现**：DSH 插件工程（自有适配层 `src/dsh-plugin.ts` + 自有人格运行时核心），单测 6/6、DSH e2e 27/27、真实免费模型 10 场景 + A/B |
| `alice-dsh/cordis.patch.yml` | DSH bundle patch，仅挂载 `alyx-core-dsh` 一个自有插件 |
| `alice-dsh/src/dsh-plugin.ts` | DSH 适配层：系统提示 section、4 个工具、`ctx.tools.guard`、温度/情绪/自动复盘事件 |
| `alice-dsh/src/{store,traits,affect,memory,governance,capsule,init,cli}.ts` | 自有人格运行时核心 |
| `alice-dsh/test/` | 核心单测（6）与 DSH 真实进程端到端（24） |
| `DSH验证报告.md` | **主验证报告**：DSH 适配、27 条端到端断言、真实免费模型 10 场景 + A/B、topP 兼容降级、兼容性差异与边界 |
| `alice-opencode/` | 历史验证轨（opencode 1.4.6），单测 31/31、e2e 22/22、supervisor 4/4，仅作对照 |
| `验证报告.md`、`真实模型验证-OFM免费模型.md` | opencode 历史验证轨的记录 |
| `Alyx-core.zip` | 源码与验证记录打包（便于离线交付） |

## 设计要点（DSH 主实现）

- **L1 特质**：OCEAN 五维；漂移公式 `t' = clip(t + η·signal − ρ·(t − prior), 0, 1)`；映射为 `temperature / topP / exploration / planDepth / impulseInhibition / lossAversion / socialInitiative`。DSH 原生只透传 `temperature`，`topP` 由插件自有的本地 OpenAI-compatible 代理（`src/top-p-proxy.ts`，默认 `127.0.0.1:18901`）按会话注入请求体 `top_p`；供应商 `baseURL` 指向该代理即可。对不支持 `top_p` 的模型：可用 `ALICE_TOP_P_SKIP_MODELS` / `ALICE_TOP_P_ONLY_MODELS` 按模型名跳过或限定；即使未配置，上游返回相关 400/422 时代理会自动去掉 `top_p` 重试并记住该模型（后续请求直接跳过）。
- **L0 情绪**：效价半衰期 90min、唤醒 45min；只写运行态 `state.json`（被 gitignore），不污染持久人格；DSH 通过 `agent/pre-step` 更新。
- **L2 关系与风格**：按对象（主人 / 其他人）索引的依恋参数与表达风格。
- **记忆分层 M1–M4**：预算 400 / 600 / 400 / 0 tokens；升格门槛命中 ≥3 写入 `MEMORY.md`（带 `hits / source / git 提交`）；pinned 正史最多 6 条 / 1100 字。
- **治理层**：`RULES.md` 哈希封印 + 每轮校验；`alice_propose` 只入队，owner 在会话外 `alice approve / reject / rollback`；DSH 的 `ctx.tools.guard`（单调拒绝）拦截 `write / edit / apply_patch / bash` 对受保护文件的改写，全部记入 `audit.log`。
- **DSH 接入点**：`ctx.systemPrompt.section` 注入胶囊；`ctx.tools.register` 注册 `alice_status / alice_recall / alice_remember / alice_propose`（**无 approve/rollback**）；`agent/request` 注入温度并设置会话 `topP`；`llm-pi-ai/request-headers` 附带会话 id；自有本地代理注入 `top_p`；`agent/pre-step` 更新情绪；`agent/turn-stopping` 自动复盘。

## 快速开始（DSH）

```bash
export PATH=~/.dsh-runtime/bin:/opt/nodejs/24/bin:$PATH
export DSH_HOME=~/.dsh-home
cd alice-dsh
dsh plugin --profile headless add ./     # 首次安装（或已装则跳过）

bun test test/unit.test.ts               # 6/6
DSH_HOME=$DSH_HOME node test/e2e.mjs     # 27/27（真实 DSH 进程 + mock 模型）

bun bin/alice.ts init --home .alice-dsh
export ALICE_HOME=$PWD/.alice-dsh
export OFM_API_KEY=...                   # ~/.ofm-data/settings.json 的 forwardKey
dsh --profile headless --json "请调用 alice_status 看当前人格参数"
```

### 历史验证轨（非主目标）：opencode

```bash
cd alice-opencode
bun install
bun bin/alice.ts init --seed persona-seed --home .alice
bun test test/unit.test.ts        # 31/31
node test/e2e.mjs                 # 22/22（本地 mock LLM + 真实 opencode 进程）
node test/supervisor.test.mjs     # 4/4（SIGKILL 后自愈恢复）
```

在 opencode 中使用（`opencode.json` 需配置模型 provider）：

```bash
export ALICE_HOME=$PWD/.alice
opencode run -m <provider>/<model> "你好，请介绍一下你自己"
```

### 接入 Our Free Model（可选，免费模型）

```bash
npm i -g our-free-model-standalone@1.2.7
ofm --no-open --port 18900 --data-dir ~/.ofm-data
# $DSH_HOME/profiles/headless/cordis.patch.yml 中配置 openai-completions 路由指向 http://127.0.0.1:18900/v1
export OFM_API_KEY=...   # 来自 ~/.ofm-data/settings.json 的 forwardKey
dsh --profile headless --json "请调用 alice_status 看当前人格参数"
```

## 验证结果摘要

- **DSH 主实现**：单元 **6/6**（36 断言）；DSH 真实进程端到端 **27/27**（含 `temperature=0.664`、`top_p=0.84` 请求体断言）；真实免费模型 10 场景 + A/B + topP 复测通过
- 历史 opencode 轨：单元/契约 **31/31**（222 断言）；e2e **22/22**；supervisor **4/4**（SIGKILL 后 579ms 恢复）
- 人格胶囊：DSH 首轮 system 约 5.1k 字符（含 DSH 自身系统指令）；opencode 约 1154 tokens
- 真实模型（`kilo-auto/free` → Upstage Solar Mini 4.5，2026-12-24）：两轨共 17 个真实场景通过；期间发现并修复 3 个缺陷：
  1. `rollback` 遇到新增文件的审批提交失败 → 审批提交改为限定路径，回滚按 `A/M` 状态分别删除/检出；
  2. 守卫只覆盖活跃 `ALICE_HOME` → 现在任何同时含 `RULES.sha256` 与 `audit.log` 的人格目录均受保护；
  3. 提案字段 `direct/playful` 与胶囊渲染字段错位 → 严格校验 + 纠错提示（已在两轨复测）。

## 安全与边界

- `RULES.md` 只读依赖“哈希校验 + 工具守卫 + OS/沙箱兜底”；DSH 建议把 `ALICE_HOME` 放在 workspace 之外以叠加 DSH workspace-write 沙箱；bash 守卫为启发式正则，生产部署仍应再加文件系统只读权限。
- OFM / Kilo 免费池可能限流波动；Kilo 免费池 prompt 可能被上游记录，勿用于敏感内容。
- 行为级效果目前仅验证单模型单次/少轮会话；统计意义上的 OCEAN 风格差异仍需固定情境 × 多次采样盲评。