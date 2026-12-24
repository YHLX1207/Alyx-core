# alyx-web-client

Alyx 自有的 DSH Web 客户端插件（不依赖任何第三方插件）。

## 能力

- **唯一 Alyx 会话自动跳回**：在浏览器端包装 `remote.agentPresets.select`。当用户选择 `alyx` 预设且已经存在唯一 Alyx 会话（`projectionValues.agentPreset === "alyx"`）时，直接调用 `uiWorkspace.openSession(existingId)` 跳回原会话，不再创建第二个 Alyx 窗口；若仍收到宿主 `ALYX_UNIQUE_SESSION` 错误，则解析其中会话 id 并跳回。
- **桌面通知**：监听 `uiSession.sessionStatus` 的未读状态；当页面隐藏或窗口失焦、非免打扰时段（23:30–08:00）、浏览器已授权通知时，调用 Web Notification API 弹出系统通知；点击通知会聚焦窗口并跳回唯一 Alyx 会话。
- 页面底部提供「开启爱丽丝桌面通知」按钮，由用户点击触发 `Notification.requestPermission()`（浏览器要求权限请求必须来自用户手势）。

## 边界

- 浏览器完全关闭时 Web Notification 无法触发；需要 PWA Service Worker 推送或外部通知通道。
- 桌面通知只在页面隐藏/窗口失焦时触发；页面可见时由 DSH 侧边栏未读徽标与醒来简报提醒。

## 挂载

```bash
dsh plugin --profile web add link:/path/to/Alyx-dsh/web-client
```

并在 Web profile 的 `cordis.patch.yml` 中插入：

```yaml
- insert:
    - id: alyx-web-client
      name: alyx-web-client
```