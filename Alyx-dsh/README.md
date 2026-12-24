# alyx-core-dsh（Alyx-core 主实现 · DSH 插件）

**Alyx / 爱丽丝**在 **DeepSeek Harness（DSH）0.3.0-rc.4** 上的**完全自有**插件实现：**DSH 是本项目的主目标运行时**；不引入任何第三方社区插件，只用 DSH 官方开放的 Cordis 插件 API（`systemPrompt` / `tools` / `guard` / `agent/*` 事件）。核心人格运行时（traits / affect / memory / governance / capsule / init / cli）与 `Alyx-opencode/` 共用同一套文件级实现。

> 关系：`Alyx-dsh/` 是主实现；`Alyx-opencode/` 是早期按临时要求做的 opencode 1.4.6 历史验证轨，仅作对照保留，后续改动默认以 DSH 为准。

## 目录

| 路径 | 说明 |
|---|---|
| `src/dsh-plugin.ts` | DSH 适配层：系统提示 section、4 个工具、`ctx.tools.guard`、`agent/request` 温度与 topP 映射、`agent/pre-step` 情绪、`agent/turn-stopping` 自动复盘 |
| `src/top-p-proxy.ts` | 自有本地 OpenAI-compatible 代理：按 DSH 会话 id 注入请求体 `top_p`，补齐 DSH 原生缺失的 topP 参数 |
| `src/{store,traits,affect,memory,governance,capsule,init,cli}.ts` | 自有人格运行时核心（Git 版本化、RULES 封印、分层记忆、提案审批/回滚、胶囊构建） |
| `src/maintenance.ts` | 自维护层：健康自检、外部快照、派生数据安全修复、owner 快照恢复 |
| `bin/alyx-guardian.mjs` + `deploy/` | DSH 外部守护：进程守护、HTTP 健康检查、profile 备份恢复、告警与 systemd 模板 |
| `cordis.patch.yml` | bundle patch：仅挂载 `alyx-core-dsh` 一个自有插件 |
| `persona-seed/` | 可审计人格种子 |
| `bin/alyx.ts` | owner CLI：`init / status / proposals / approve / reject / rollback / seal-rules / log / capsule` |
| `test/unit.test.ts` | 核心不变量单测（11 个用例） |
| `test/maintenance.test.ts` | 自维护单测（9 个用例） |
| `test/guardian.test.mjs` | 外部守护单测（3 个用例） |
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

## 自我维护（自检 / 快照 / 安全修复 / 外部守护）

- **启动自检**：插件与 `alyx-host` 启动时自动调用 `runStartupMaintenance`：检查核心文件、`RULES.md` 封印、派生 JSON、记忆 JSONL、写锁、git 历史与快照；仅对派生数据做安全修复，并按 12 小时间隔节流留快照（`ALYX_AUTO_SNAPSHOT=0` 可关闭）。任何异常只记审计，不阻塞 DSH 启动。
- **快照位置**：默认 `~/.alyx-backups/<人格目录哈希>/`（人格目录之外，避免污染 git 与守卫）；默认保留最近 7 份；每份带 `manifest.json` 与逐文件 SHA-256，恢复前校验完整性。`ALYX_BACKUP_DIR` 可改位置。
- **自动修复边界**：损坏的派生 JSON（`state.json` / `session.json` / `background/*.json` / `workbenches.json`）优先从最近快照恢复，否则隔离到 `archive/quarantine-*`；记忆 JSONL 只隔离坏行并保留原文件副本；陈旧写锁自动清理。`IDENTITY.md` / `SOUL.md` / `RULES.md` 等核心文件**绝不自动改写**，`RULES.md` 哈希不匹配会阻止自动快照并标记 `unhealthy`，等待 owner 显式恢复或重新封印。
- **owner 恢复**：`restore` 默认只恢复核心人格文件（不覆盖较新的分事件记忆与审计），`--all` 才恢复快照全部文件；恢复前自动留 `pre-restore` 安全快照；默认 `latest` 会跳过 `pre-restore` 副本。
- **外部守护**：`bin/alyx-guardian.mjs` 独立于 DSH 运行，负责启动/重启 DSH Web、HTTP 健康探测、profile 配置备份/恢复与告警，覆盖“DSH 自身起不来或更新损坏”的场景；systemd 模板见 `deploy/`。
- **Alyx 自身修复流程**：`alyx_status` 的 `maintenance` 字段会暴露当前健康状态、问题列表与最近快照；她发现插件/兼容问题时，通过工作台在独立分支诊断、跑测试并提交修复提案，由 owner 审核后启用，健康检查失败可回滚到上一版本。

```bash
bun bin/alyx.ts health                 # 查看健康自检与问题列表
bun bin/alyx.ts repair                 # 安全修复（只处理派生/锁/坏行）
bun bin/alyx.ts repair --restore-core  # 先从最近快照恢复核心文件，再做安全修复
bun bin/alyx.ts snapshot --reason before-update
bun bin/alyx.ts snapshots
bun bin/alyx.ts restore latest         # 默认只恢复核心；--all 恢复全部
node bin/alyx-guardian.mjs check       # 外部守护的单次健康检查
node bin/alyx-guardian.mjs run         # 前台运行外部守护（systemd 安装见 deploy/README.md）
```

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
bun test test/unit.test.ts             # 11/11（核心不变量）
bun test test/maintenance.test.ts      # 9/9（自检/快照/安全修复/RULES 篡改恢复）
node --test test/guardian.test.mjs     # 3/3（外部守护：profile 备份恢复/健康探测/崩溃循环）
DSH_HOME=~/.dsh-home node test/e2e.mjs # 27/27（真实 DSH 进程 + mock 模型）
node test/interference.mjs             # 37/37（故障注入/协议边界/并发写/守卫）
node test/stress.mjs                   # 17/17（代理负载/5000 条记忆/6 路 DSH 并发）
node test/user-sim.mjs                 # 16/16（模拟用户消息：抗干扰/并发多步用户）
node --test web-client/test/client.test.mjs # 10/10（客户端自动跳回/通知/降级隔离）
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