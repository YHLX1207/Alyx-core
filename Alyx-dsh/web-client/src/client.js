/* eslint-disable */
// Alyx 自有 DSH Web 客户端插件（浏览器半侧）。
// 功能：
// 1) 用户选择「爱丽丝 / Alyx」预设时，若已有唯一 Alyx 会话，直接跳回该会话，不创建第二个窗口。
// 2) 监听 DSH 未读状态；当窗口隐藏/失焦、非免打扰、且用户已授权通知时，发浏览器系统通知；点击通知跳回唯一会话。
window.__ModuleLoader__.load({
  id: "alyx-web-client",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var QUIET_START_MINUTES = 23 * 60 + 30; // 23:30
    var QUIET_END_MINUTES = 8 * 60; // 08:00
    var PRESET_ALYX = "alyx";

    function isQuietNow(now) {
      var date = now || new Date();
      var minutes = date.getHours() * 60 + date.getMinutes();
      if (QUIET_START_MINUTES > QUIET_END_MINUTES) {
        return minutes >= QUIET_START_MINUTES || minutes < QUIET_END_MINUTES;
      }
      return minutes >= QUIET_START_MINUTES && minutes < QUIET_END_MINUTES;
    }

    function sessionRows(ctx) {
      try {
        var list = ctx.sessions && ctx.sessions.list && ctx.sessions.list.getSnapshot();
        var byId = (list && list.byId) || {};
        var rows = [];
        Object.keys(byId).forEach(function (key) {
          var row = byId[key];
          if (row) rows.push(row);
        });
        return rows;
      } catch (err) {
        return [];
      }
    }

    function isAlyxRow(row) {
      if (!row) return false;
      var preset = row.projectionValues && row.projectionValues.agentPreset;
      if (!preset && row.agentPreset) preset = row.agentPreset;
      return preset === PRESET_ALYX;
    }

    function alyxSessionRows(ctx, excludeId) {
      return sessionRows(ctx).filter(function (row) {
        var id = row.id || row.sessionId;
        return id && id !== excludeId && isAlyxRow(row);
      });
    }

    function findAlyxSession(ctx, excludeId) {
      var matches = alyxSessionRows(ctx, excludeId);
      if (matches.length === 0) return undefined;
      matches.sort(function (a, b) {
        var am = (a.retainedBy && a.retainedBy.mainView) || 0;
        var bm = (b.retainedBy && b.retainedBy.mainView) || 0;
        return bm - am;
      });
      return matches[0];
    }

    function openUniqueSession(ctx, sessionId) {
      try {
        if (ctx.uiWorkspace && typeof ctx.uiWorkspace.openSession === "function") {
          ctx.uiWorkspace.openSession(sessionId);
          return true;
        }
      } catch (err) {
        console.warn("[alyx-web] 无法自动跳回唯一 Alyx 会话：", err);
      }
      return false;
    }

    function errorMessageOf(value) {
      if (!value) return "";
      if (typeof value === "string") return value;
      if (typeof value.message === "string") return value.message;
      if (value.error) return errorMessageOf(value.error);
      if (value.cause) return errorMessageOf(value.cause);
      try {
        return JSON.stringify(value);
      } catch (err) {
        return String(value);
      }
    }

    function tryRedirectFromUniqueError(ctx, value) {
      var message = errorMessageOf(value);
      if (message.indexOf("ALYX_UNIQUE_SESSION") === -1) return false;
      var match = message.match(/session-[A-Za-z0-9_-]+/);
      if (!match) return false;
      return openUniqueSession(ctx, match[0]);
    }

    function installPresetRedirect(ctx) {
      var restore = null;
      var timer = null;
      var stopped = false;

      function attempt() {
        if (stopped || restore) return true;
        var namespace = ctx.remote && ctx.remote.agentPresets;
        if (!namespace) return false;
        var descriptor = Object.getOwnPropertyDescriptor(namespace, "select");
        if (!descriptor) return false;
        var original = descriptor.get ? descriptor.get.call(namespace) : namespace.select;
        if (typeof original !== "function") return false;

        var wrapped = async function (sessionId, presetId) {
          if (presetId === PRESET_ALYX) {
            var existing = findAlyxSession(ctx, sessionId);
            if (existing) {
              var existingId = existing.id || existing.sessionId;
              console.info("[alyx-web] 已存在唯一 Alyx 会话，自动跳回：", existingId);
              openUniqueSession(ctx, existingId);
              return { ok: true, value: PRESET_ALYX };
            }
          }

          var result;
          try {
            result = await original(sessionId, presetId);
          } catch (err) {
            if (presetId === PRESET_ALYX && tryRedirectFromUniqueError(ctx, err)) {
              return { ok: true, value: PRESET_ALYX };
            }
            throw err;
          }

          if (presetId === PRESET_ALYX && result && result.ok === false) {
            if (tryRedirectFromUniqueError(ctx, result)) {
              return { ok: true, value: PRESET_ALYX };
            }
          }
          return result;
        };

        try {
          if (descriptor.get) {
            var getter = function () {
              return wrapped;
            };
            Object.defineProperty(namespace, "select", {
              configurable: true,
              enumerable: descriptor.enumerable !== false,
              get: getter,
            });
            restore = function () {
              try {
                var current = Object.getOwnPropertyDescriptor(namespace, "select");
                if (current && current.get === getter) {
                  Object.defineProperty(namespace, "select", descriptor);
                }
              } catch (err) {
                /* 忽略卸载恢复失败 */
              }
            };
          } else {
            Object.defineProperty(namespace, "select", {
              configurable: true,
              enumerable: descriptor.enumerable !== false,
              writable: true,
              value: wrapped,
            });
            restore = function () {
              try {
                Object.defineProperty(namespace, "select", descriptor);
              } catch (err) {
                /* 忽略卸载恢复失败 */
              }
            };
          }
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          return true;
        } catch (err) {
          console.warn("[alyx-web] 无法包装 agentPresets.select：", err);
          return false;
        }
      }

      if (!attempt()) {
        timer = setInterval(function () {
          attempt();
        }, 250);
      }

      return function dispose() {
        stopped = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        if (restore) {
          restore();
          restore = null;
        }
      };
    }

    function installNotifications(ctx) {
      var notified = new Set();

      function check() {
        // 可能因历史残留存在多个 Alyx 会话，通知必须检查所有 Alyx 会话的未读并绑定真正未读的那个。
        var alyxRows = alyxSessionRows(ctx);
        var unreadIds = new Set();
        var statusMap = ctx.uiSession && ctx.uiSession.sessionStatus
          && ctx.uiSession.sessionStatus.getSnapshot();
        alyxRows.forEach(function (row) {
          var id = row.id || row.sessionId;
          var status = statusMap && typeof statusMap.get === "function" ? statusMap.get(id) : undefined;
          if (status && status.completionUnread) unreadIds.add(id);
        });

        notified.forEach(function (id) {
          if (!unreadIds.has(id)) notified.delete(id);
        });
        if (unreadIds.size === 0) return;

        // 页面可见且有焦点时交给 DSH 未读徽标，不重复弹系统通知。
        if (document.visibilityState === "visible" && document.hasFocus()) return;
        if (isQuietNow()) return;
        if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

        var alyxId = alyxRows
          .map(function (row) { return row.id || row.sessionId; })
          .find(function (id) { return unreadIds.has(id) && !notified.has(id); });
        if (!alyxId) return;

        notified.add(alyxId);
        try {
          var notification = new Notification("爱丽丝 · Alyx", {
            body: "她有了新的后台进展，点击回到你们的会话。",
            tag: "alyx-background",
          });
          notification.onclick = function () {
            try {
              window.focus();
            } catch (err) {
              /* 浏览器可能禁止脚本聚焦 */
            }
            openUniqueSession(ctx, alyxId);
            try {
              notification.close();
            } catch (err) {
              /* 忽略关闭失败 */
            }
          };
        } catch (err) {
          notified.delete(alyxId);
          console.warn("[alyx-web] 无法弹出桌面通知：", err);
        }
      }

      var releases = [];
      function listen(target, event, handler) {
        if (target && typeof target.addEventListener === "function") {
          target.addEventListener(event, handler);
          releases.push(function () {
            try {
              target.removeEventListener(event, handler);
            } catch (err) {
              /* 忽略 */
            }
          });
        }
      }

      try {
        if (ctx.uiSession && ctx.uiSession.sessionStatus && typeof ctx.uiSession.sessionStatus.subscribe === "function") {
          var offStatus = ctx.uiSession.sessionStatus.subscribe(check);
          if (typeof offStatus === "function") releases.push(offStatus);
        }
      } catch (err) {
        console.warn("[alyx-web] 无法订阅 sessionStatus：", err);
      }
      try {
        if (ctx.sessions && ctx.sessions.list && typeof ctx.sessions.list.subscribe === "function") {
          var offList = ctx.sessions.list.subscribe(check);
          if (typeof offList === "function") releases.push(offList);
        }
      } catch (err) {
        console.warn("[alyx-web] 无法订阅 sessions.list：", err);
      }
      listen(document, "visibilitychange", check);
      listen(window, "focus", check);
      listen(window, "blur", check);

      return {
        check: check,
        dispose: function () {
          releases.forEach(function (release) {
            try {
              release();
            } catch (err) {
              /* 忽略 */
            }
          });
          notified.clear();
        },
      };
    }

    function installNotifyButton(onPermissionGranted) {
      if (typeof Notification === "undefined" || typeof document === "undefined") {
        return function () {};
      }
      if (Notification.permission !== "default") {
        return function () {};
      }

      var button = null;
      var removeTimer = null;

      function createButton() {
        if (button || !document.body) return;
        button = document.createElement("button");
        button.type = "button";
        button.id = "alyx-notify-enable";
        button.textContent = "开启爱丽丝桌面通知";
        button.title = "允许 Alyx 在后台工作完成后弹出系统通知";
        button.setAttribute("aria-label", "开启爱丽丝桌面通知");
        button.style.cssText = [
          "position:fixed",
          "right:16px",
          "bottom:16px",
          "z-index:2147483646",
          "border:0",
          "border-radius:999px",
          "padding:8px 14px",
          "font-size:12px",
          "line-height:18px",
          "color:#fff",
          "background:#1f2937",
          "box-shadow:0 4px 14px rgba(0,0,0,.22)",
          "cursor:pointer",
          "opacity:.92",
        ].join(";");
        button.addEventListener("click", function () {
          if (typeof Notification.requestPermission !== "function") return;
          Promise.resolve(Notification.requestPermission()).then(function (permission) {
            if (permission === "granted") {
              button.textContent = "爱丽丝桌面通知已开启";
              if (onPermissionGranted) onPermissionGranted();
              removeTimer = setTimeout(function () {
                if (button && button.parentNode) button.parentNode.removeChild(button);
              }, 2600);
            } else {
              button.textContent = "桌面通知未获授权";
              removeTimer = setTimeout(function () {
                if (button && button.parentNode) button.parentNode.removeChild(button);
              }, 3200);
            }
          }).catch(function (err) {
            console.warn("[alyx-web] 请求通知权限失败：", err);
          });
        });
        document.body.appendChild(button);
      }

      if (document.body) {
        createButton();
      } else if (typeof document.addEventListener === "function") {
        document.addEventListener("DOMContentLoaded", createButton, { once: true });
      }

      return function dispose() {
        if (removeTimer !== null) clearTimeout(removeTimer);
        if (button && button.parentNode) button.parentNode.removeChild(button);
        button = null;
      };
    }

    function apply(ctx) {
      ctx.effect(function () {
        // DSH 升级可能改变内部接口：每个增强能力独立安装/降级，任一失败都不影响标准模式。
        var disposers = [];
        function safeInstall(label, install, fallback) {
          try {
            var result = install();
            if (typeof result === "function") {
              disposers.push(result);
            } else if (result && typeof result.dispose === "function") {
              disposers.push(function () { result.dispose(); });
            }
            return result || fallback;
          } catch (err) {
            console.warn("[alyx-web] " + label + " 不可用，已降级：", err);
            return fallback;
          }
        }
        safeInstall("唯一会话自动跳回", function () {
          return installPresetRedirect(ctx);
        }, function () {});
        var notifications = safeInstall("桌面通知", function () {
          return installNotifications(ctx);
        }, null);
        if (notifications) {
          safeInstall("通知授权按钮", function () {
            return installNotifyButton(notifications.check);
          }, function () {});
          safeInstall("初始未读检查", function () {
            notifications.check();
          }, null);
        }
        return function () {
          for (var i = disposers.length - 1; i >= 0; i--) {
            try {
              disposers[i]();
            } catch (err) {
              console.warn("[alyx-web] 清理失败（已忽略）：", err);
            }
          }
        };
      }, "alyx-web-client: unique session redirect + desktop notifications");
    }

    exports.inject = [
      "remote",
      "remote.agentPresets",
      "sessions",
      "uiWorkspace",
      "uiSession",
      "uiSession.sessionStatus",
    ];
    exports.apply = apply;
    return module.exports;
  },
});