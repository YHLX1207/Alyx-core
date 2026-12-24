# Alyx-core

**Alyx / 爱丽丝**：**完全自有**的人格运行时插件，提供两个验证轨：
- `alice-opencode/`：基于 [opencode](https://opencode.ai) 1.4.6（零第三方运行时依赖）
- `alice-dsh/`：基于 DeepSeek Harness（DSH）0.3.0-rc.4（只用官方 Cordis 插件 API，不引入任何第三方社区插件）

目标：让“人格”成为可审计、可回滚、分层演化的运行时对象，而不是一段写死的 prompt。

## 仓库内容

| 路径 | 说明 |
|---|---|
| `alice-opencode/` | opencode 插件工程、persona seed、测试与运行脚本 |
| `alice-opencode/src/` | `store / traits / affect / memory / governance / capsule / plugin / cli / init` |
| `alice-opencode/.opencode/plugin/alice.ts` | opencode 自动发现的插件入口 |
| `alice-opencode/test/` | 单元/契约测试（31）、e2e（22，mock 模型）、supervisor 恢复测试（4） |
| `alice-dsh/` | DSH 插件工程（自有适配层 `src/dsh-plugin.ts` + 共用核心），单测 6/6、DSH e2e 24/24 |
| `验证报告.md` | opencode 轨方案逐项验证报告（文献核查、架构、测试结果、缺陷与边界） |
| `DSH验证报告.md` | DSH 轨适配、24 条端到端断言、真实免费模型 10 场景 + A/B 对照与兼容性差异 |
| `真实模型验证-OFM免费模型.md` | opencode 轨通过 Our Free Model 免费通道接入真实模型的记录 |
| `Alyx-core.zip` | 源码与验证记录打包（便于离线交付） |

## 设计要点

- **L1 特质**：OCEAN 五维；漂移公式 `t' = clip(t + η·signal − ρ·(t − prior), 0, 1)`；映射为 `temperature / topP / exploration / planDepth / impulseInhibition / lossAversion / socialInitiative`。
- **L0 情绪**：效价半衰期 90min、唤醒 45min；只写运行态 `state.json`（gitignore），不污染持久人格。
- **L2 关系与风格**：按对象（主人 / 其他人）索引的依恋参数与表达风格。
- **记忆分层 M1–M4**：预算 400 / 600 / 400 / 0 tokens；升格门槛命中 ≥3 写入 `MEMORY.md`（带 `hits / source / git 提交`）；pinned 正史最多 6 条 / 1100 字。
- **治理层**：`RULES.md` 哈希封印 + 每轮校验；`alice_propose` 只入队，owner 在会话外 `alice approve / reject / rollback`；`tool.execute.before` 与 `permission.ask` 拦截对受保护文件的 write/edit/bash，全部记入 `audit.log`。
- **opencode 钩子**：`experimental.chat.system.transform`、`chat.message`、`chat.params`、`tool.execute.before`、`permission.ask`、`event(session.idle)`，以及 4 个只读/受控工具：`alice_status / alice_recall / alice_remember / alice_propose`（**无 approve/rollback**）。

## 快速开始

### opencode 轨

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

### DSH 轨

```bash
export PATH=~/.dsh-runtime/bin:/opt/nodejs/24/bin:$PATH
export DSH_HOME=~/.dsh-home
cd alice-dsh
dsh plugin --profile headless add ./     # 首次安装（或已装则跳过）
bun test test/unit.test.ts               # 6/6
DSH_HOME=$DSH_HOME node test/e2e.mjs     # 24/24（真实 DSH 进程 + mock 模型）
bun bin/alice.ts init --home .alice-dsh
export ALICE_HOME=$PWD/.alice-dsh
dsh --profile headless --json "请调用 alice_status 看当前人格参数"
```

### 接入 Our Free Model（可选，免费模型）

```bash
npm i -g our-free-model-standalone@1.2.7
ofm --no-open --port 18900 --data-dir ~/.ofm-data
# opencode.json 中新增 openai-compatible provider 指向 http://127.0.0.1:18900/v1
export OFM_API_KEY=...   # 来自 ~/.ofm-data/settings.json 的 forwardKey
opencode run -m ofm/kilo-auto/free "请调用 alice_status 看当前人格参数"
```

## 验证结果摘要

- opencode 轨：单元/契约 **31/31**（222 断言）；e2e **22/22**；supervisor **4/4**（SIGKILL 后 579ms 恢复）
- DSH 轨：单元 **6/6**（36 断言）；DSH 真实进程端到端 **24/24**；真实免费模型 10 场景 + A/B 对照通过
- 人格胶囊：opencode 约 1154 tokens；DSH 首轮 system 约 5.1k 字符（含 DSH 自身系统指令）
- 真实模型（`kilo-auto/free` → Upstage Solar Mini 4.5，2026-12-24）：两轨共 17 个真实场景通过；期间发现并修复 3 个缺陷：
  1. `rollback` 遇到新增文件的审批提交失败 → 审批提交改为限定路径，回滚按 `A/M` 状态分别删除/检出；
  2. 守卫只覆盖活跃 `ALICE_HOME` → 现在任何同时含 `RULES.sha256` 与 `audit.log` 的人格目录均受保护；
  3. 提案字段 `direct/playful` 与胶囊渲染字段错位 → 严格校验 + 纠错提示（已在两轨复测）。

## 安全与边界

- `RULES.md` 只读依赖“哈希校验 + 工具守卫 + OS 只读权限兜底”；bash 守卫为启发式正则，生产部署应再加文件系统只读权限。
- opencode 免费/公共通道（OpenCode Zen、Kilo 免费池）可能限流波动；Kilo 免费池 prompt 可能被上游记录，勿用于敏感内容。
- 行为级效果目前仅验证单模型单次会话；统计意义上的 OCEAN 风格差异仍需固定情境 × 多次采样盲评。