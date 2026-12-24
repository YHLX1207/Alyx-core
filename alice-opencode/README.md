# alice-persona-opencode（验证原型）

完全自有的 opencode 插件：把“爱丽丝 / Alyx”实现为**可审计、可回滚、分层演化的人格运行时**。
不依赖任何第三方插件；只用 opencode 1.4.6 官方插件 API（`@opencode-ai/plugin@1.4.6` 仅作类型依赖）。

## 目录

- `src/` 核心模块：`store` `traits`(L1) `affect`(L0) `memory`(M0–M4) `governance` `capsule` `init` `plugin` `cli`
- `.opencode/plugin/alice.ts` opencode 自动发现的插件入口（导出 `AlicePersonaPlugin`）
- `persona-seed/` 人格种子：`IDENTITY.md` `SOUL.md` `RULES.md` `traits.json` `bonds.json` `style.json` `MEMORY.md`
- `bin/alice.ts` owner 专用 CLI（不在 agent 工具面）
- `ops/` 自有持续运行：`alice-supervisor.mjs` + `alice-opencode.service`（systemd 用户单元）
- `test/` `unit.test.ts`（bun test）· `e2e.mjs` + `mock-llm.mjs`（真实 opencode + 本地确定性模型）· `supervisor.test.mjs`
- `verify/` 最近一次验证的原始结果
- `../验证报告.md` 完整验证报告

## 快速开始

```bash
bun bin/alice.ts init --seed persona-seed --home .alice     # 初始化人格对象（git + 封印 RULES.md）
bun bin/alice.ts capsule --home .alice                      # 查看这一轮会被注入的人格胶囊
bun bin/alice.ts status  --home .alice                      # 版本 / RULES 哈希 / 胶囊 token 账本 / 待批提案
opencode run -m mock/alice-test "你好"                      # 需先启动 test/mock-llm.mjs；换成真实模型即可日常使用
bun test test/unit.test.ts && node test/e2e.mjs && node test/supervisor.test.mjs
```

## 治理命令（仅 owner，在会话外执行）

```bash
bun bin/alice.ts proposals --home .alice
bun bin/alice.ts approve <proposalId> --home .alice
bun bin/alice.ts reject  <proposalId> --home .alice
bun bin/alice.ts rollback <commit> --home .alice
bun bin/alice.ts log --home .alice
```

## 保留意见

- 模型行为级效果（OCEAN 是否真的改变回复风格）需真模型评测，mock 只验证运行时管线。
- bash 守卫为启发式，生产环境请叠加 OS 文件权限（`chmod 444 RULES.md`、独立运行用户）。
- `opencode serve` 常驻部署时务必设置 `OPENCODE_SERVER_PASSWORD`。