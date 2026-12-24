# Alyx 外部守护（DSH 之外）

插件运行在 DSH 内部；DSH 更新后起不来或 profile 配置损坏时，需要 DSH 之外的守护进程。`bin/alyx-guardian.mjs` 只依赖 Node.js 标准库，不依赖 DSH。

## 安装为用户级 systemd 服务（Linux）

```bash
cd <repo>/Alyx-dsh
# 1. 按实际路径修改 deploy/alyx-guardian.service 里的 WorkingDirectory、PATH 等
# 2. 安装并启动
mkdir -p ~/.config/systemd/user
cp deploy/alyx-guardian.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now alyx-guardian
systemctl --user status alyx-guardian
journalctl --user -u alyx-guardian -f
```

默认行为：
- 启动 DSH Web（`ALYX_DSH_CMD="dsh web"`），进程退出后延迟 3 秒重启；
- 每 15 秒检查 `ALYX_DSH_HEALTH_URL`（默认 `http://127.0.0.1:18799/`），超过启动宽限期后连续 3 次失败会重启 DSH；
- 10 分钟内超过 5 次异常时，恢复最早一份 profile 配置备份并重试一次；仍失败则写 `alerts.log`、可选发飞书 Webhook，并以退出码 2 停止，交给 systemd 决定是否拉起；
- 启动前自动进行人格快照与 profile 顶层配置备份（位于 `~/.alyx-guardian/profile-backups/`）。

## 手动命令

```bash
node bin/alyx-guardian.mjs backup-profile          # DSH 更新前备份 profile
node bin/alyx-guardian.mjs list-profile-backups
node bin/alyx-guardian.mjs restore-profile latest  # 恢复前自动留安全备份
node bin/alyx-guardian.mjs check                   # 单次健康检查
node bin/alyx-guardian.mjs run                     # 前台运行守护（调试）
```

## 可选告警

```bash
export ALYX_FEISHU_WEBHOOK="https://open.feishu.cn/open-apis/bot/v2/hook/..."
# 或自定义命令，消息通过 ALYX_GUARDIAN_MESSAGE 环境变量传入
export ALYX_GUARDIAN_NOTIFY_CMD='notify-send "Alyx" "$ALYX_GUARDIAN_MESSAGE"'
```
