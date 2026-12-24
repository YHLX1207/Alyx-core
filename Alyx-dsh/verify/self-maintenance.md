# 自维护能力验证记录（2026-12-24）

## 实现范围
1. **进程内自检与安全修复** `src/maintenance.ts`
   - 检查核心文件、`RULES.md` 封印、派生 JSON、提案 JSON、记忆 JSONL、写锁、git 历史与快照。
   - 启动自维护接入 `dsh-plugin`（`plugin-startup`）与 `alyx-host`（`host-startup`）；异常只写审计，不阻塞 DSH 启动。
   - 安全修复只处理派生/缓存/锁/坏行：损坏 `state.json`/`background/*.json`/`workbenches.json` 优先从最近快照恢复，否则隔离到 `archive/quarantine-*`；损坏 `session.json` 隔离后由宿主重新发现唯一会话；记忆坏行隔离并保留原始副本；陈旧写锁自动清理。
   - `IDENTITY.md` / `SOUL.md` / `RULES.md` 等核心文件绝不自动改写；`RULES.md` 哈希不匹配时 `safeRepair` 不做修改，仅标记 `blocked` 并等待 owner 显式恢复。
2. **外部快照与 owner 恢复**
   - 快照默认存于 `~/.alyx-backups/<人格目录哈希>/`，不污染人格 git 仓库；每份含 `manifest.json` 与逐文件 SHA-256；默认保留 7 份；启动快照按 12 小时节流。
   - `restore` 默认只恢复核心人格文件，不覆盖较新的分事件记忆与审计；`--all` 恢复全部；恢复前自动留 `pre-restore` 安全快照；默认 `latest` 跳过 `pre-restore` 副本。
   - CLI 新增：`health` / `repair [--restore-core]` / `snapshot` / `snapshots` / `restore [latest|<id>] [--all]`；`alyx_status.maintenance` 暴露健康状态、问题列表与最近快照。
3. **DSH 外部守护** `bin/alyx-guardian.mjs`
   - 独立于 DSH 运行，不依赖 DSH 进程；默认启动并守护 `dsh web`。
   - HTTP 健康探测（默认 `http://127.0.0.1:18799/`，启动宽限期 60s，连续 3 次失败重启）；进程退出后延迟重启；10 分钟内超过 5 次异常时恢复最早一份 profile 顶层配置备份并重试一次，仍失败则写告警日志/可选飞书 Webhook 后以退出码 2 停止。
   - 提供 `run` / `check` / `backup-profile` / `restore-profile` / `list-profile-backups`；systemd 用户服务模板见 `deploy/alyx-guardian.service` 与 `deploy/README.md`。
4. **客户端故障隔离** `web-client/src/client.js`
   - 唯一会话跳回、桌面通知、通知授权按钮各自独立安装/清理；某一能力因 DSH 接口变化安装失败时只降级该能力，不影响其他能力与标准模式。

## 实测结果
- `bun test test/maintenance.test.ts`：9/9 通过，65 断言。覆盖健康自检、快照 manifest 哈希、`state.json` 损坏自动恢复、无快照隔离、RULES 篡改不自动改核心 + owner 恢复、核心恢复不覆盖新记忆、陈旧锁清理、记忆坏行清理、启动自维护节流与审计。
- `node --test test/guardian.test.mjs`：3/3 通过。覆盖 profile 备份/恢复与安全备份、HTTP 健康探测、崩溃循环触发 profile 恢复与最终告警退出。
- `node test/e2e.mjs`：27/27 通过。真实 DSH headless 进程启动触发 `maintenance.startup` 审计；`alyx_status` 仍正常返回并包含 `maintenance` 字段。
- `node --test web-client/test/client.test.mjs`：10/10 通过，新增 DSH 接口异常时的独立降级用例。
- 其余既有套件：unit 11/11、interference 37/37、stress 17/17、user-sim 16/16 全部通过；合计 130 项。

## 边界
- 插件无法在 DSH 起不来时自救；这一场景由外部守护进程覆盖，需由用户安装为 systemd/launchd 服务（仓库只提供模板，不自动改系统服务）。
- `RULES.md` / 身份核心 / 插件源码不会自动改写；Alyx 可通过工作台在独立分支诊断与提交修复提案，最终启用仍需 owner 审批。
- 外部守护的告警默认写本地 `alerts.log`；飞书 Webhook 需配置 `ALYX_FEISHU_WEBHOOK`。
