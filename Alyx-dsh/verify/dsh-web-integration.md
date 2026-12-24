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
