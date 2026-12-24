# DSH Web 真实联调记录（2026-12-24）

## 挂载方式
- Web profile 通过 `dsh plugin --profile web add link:<repo>/Alyx-dsh` 安装自有插件。
- 插件不加入全局 bundles，只通过 `presets/alyx.patch.yml` 声明的 `preset-alyx` 加载，标准模式不受影响。
- Web provider 指向自有 top_p 注入代理 `http://127.0.0.1:18901/v1`，代理上游为本地 mock 模型 `http://127.0.0.1:18900/v1`。

## 实测结果
1. Web 预设选择器出现「爱丽丝 / Alyx」，新建会话记录 `agent-preset/selected: alyx`。
2. 首轮请求系统提示含 `<alyx_persona ... rules_ok="true">`；工具面仅 13 个 Alyx 工具（无 subagent / bash）。
3. 请求参数实测 `temperature=0.8`、`top_p=0.86`。
4. `alyx_workbench_list` 在 Web 宿主内真实执行成功。
5. `alyx_workbench_open` 在同工作区创建 `agentPreset=standard` 的独立工作台会话并投递任务；工作台会话真实收到 `web workbench ping` 并完成回复。

## 联调发现并修复的问题
- `sessionController.prompt(request, signal)` 必须传入 `AbortSignal`；此前未传导致 `Cannot read properties of undefined (reading 'throwIfAborted')`。
- 工作台 cwd 应读取 `exec.agent.session.header.cwd`，否则会落到插件进程 cwd 而非当前会话工作区。

## 尚未接入
- 唯一 Alyx 主会话的客户端约束（阻止重复打开第二个 Alyx 会话）。
- 后台心跳宿主定时循环、系统/桌面通知桥接、自动工作台调度。

## 第二轮联调（唯一会话 + 后台心跳 + 通知桥接）
1. `alyx-host` 作为 profile 级插件挂载成功；Web 创建 Alyx 会话后写入 `~/.alyx/home/session.json`。
2. 再次新建会话并选择「爱丽丝 / Alyx」被服务端拦截，界面提示 `ALYX_UNIQUE_SESSION`，未产生第二个 Alyx 会话。
3. `alyx_background_enqueue` 入队后，心跳在 3 秒测试间隔内自动创建 `source=background`、`agentPreset=standard` 的工作台并投递任务。
4. 工作台完成后写入 `background/inbox` 运行报告，并调用 `sessionStatus.mark(uniqueSessionId, {type:'unread'})`；侧边栏真实出现「未读」徽标。
5. 主人下次发言前，系统提示注入 `<alyx_background_briefing>`；回合结束将收件箱标为已读并写审计 `plugin.briefing.delivered`。

### 本轮修复
- `sessionController.wait(request, signal)` 同样必须传 `AbortSignal`（后台等待工作台曾因此失败）。
- Web 客户端先创建空白会话再调用 `agentPresets.select('alyx')`，唯一会话守卫需同时拦截 create 与 select。
- 自动工作台的并发限制只统计 open/running，避免已完成的 idle 记录阻塞后续任务。

### 仍受限
- 服务端只能拦截第二个 Alyx 会话并给出提示，无法主动把浏览器切回原会话；自动跳回需要 DSH 客户端插件。
- DSH 原生只有未读徽标/状态表，没有系统级桌面通知接口；当前通知桥接止于真实未读徽标与醒来简报。

## 第三轮联调（自有 Web 客户端插件：自动跳回 + 桌面通知）

新增完全自有的 Web 客户端插件包 `Alyx-dsh/web-client`（`alyx-web-client`），通过 `dsh.client` 的 `platform: "web"` 与 `exports["./client"]` 挂载到 DSH Web：

- 功能一：包装客户端 `remote.agentPresets.select`；选择 `alyx` 预设且存在唯一 Alyx 会话时，直接 `uiWorkspace.openSession(existingId)` 跳回原会话；若宿主返回 `ALYX_UNIQUE_SESSION`，解析其中会话 id 并跳回。
- 功能二：监听 `uiSession.sessionStatus` 的 `completionUnread`；当页面隐藏/窗口失焦、非免打扰（23:30–08:00）、通知权限已授权时，调用浏览器 `Notification` 发出「爱丽丝 · Alyx」系统通知；点击通知聚焦窗口并跳回未读的 Alyx 会话。
- 页面底部提供「开启爱丽丝桌面通知」按钮，点击触发浏览器 `Notification.requestPermission()`。
- 宿主 `alyx-host` 增加已有 Alyx 会话自动发现：若 `session.json` 缺失（例如客户端直接跳回旧会话未经过服务端 select），从 `sessionController.list` 中按 `projections.values.agentPreset === "alyx"` 恢复并写入 `session.json`。

### 真实浏览器验证结果
1. `dsh web` 加载 `alyx-web-client` 客户端 bundle，页面出现「开启爱丽丝桌面通知」按钮。
2. 新建会话中选择「爱丽丝 / Alyx」：页面自动跳回唯一 Alyx 会话（标题「入队后台任务」，主视图 row `session-0f0d…`，`projectionValues.agentPreset=alyx`），未出现 `ALYX_UNIQUE_SESSION` 错误提示，审计无 `session.unique.blocked`。
3. 宿主重启后自动从已有会话恢复唯一会话记录 `session-0f0d…` 到 `~/.alyx/home/session.json`（审计 `session.unique.discover`）。
4. 入队后台任务 → 宿主心跳自动创建标准工作台 → 工作台完成 → 写入收件箱并调用 `sessionStatus.mark(..., {type:'unread'})`，审计 `background.notify ok:true`，侧边栏出现「未读」。
5. 在页面主世界模拟浏览器已授权通知且窗口隐藏/失焦：客户端插件收到未读并构造 `Notification("爱丽丝 · Alyx", {body:"她有了新的后台进展，点击回到你们的会话。", tag:"alyx-background"})`。
6. 点击该通知：主视图切换回唯一 Alyx 会话 `session-0f0d…`（标题恢复「入队后台任务」）。

### 仍存在的边界
- 浏览器完全关闭时 Web Notification 不会触发，需要 PWA Service Worker 推送或外部通知通道（飞书/邮件/Webhook）。
- 桌面通知在页面可见且有焦点时不会弹出，只保留 DSH 侧边栏未读徽标与下次进入的醒来简报。
