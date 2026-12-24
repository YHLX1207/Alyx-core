import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.join(here, "..", "src", "client.js");
const bundleCode = fs.readFileSync(bundlePath, "utf8");

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.style = { cssText: "" };
    this.children = [];
    this.listeners = new Map();
    this.parentNode = null;
    this.textContent = "";
  }
  setAttribute(key, value) {
    this[key] = value;
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn);
  }
  removeEventListener(type) {
    this.listeners.delete(type);
  }
  dispatch(type, event = {}) {
    const fn = this.listeners.get(type);
    return fn ? fn(event) : undefined;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

function createHarness(options = {}) {
  let fakeNow = options.now ?? new Date(2026, 11, 24, 12, 0, 0);
  const notifications = [];
  class FakeNotification {
    static permission = options.permission ?? "default";
    static requestPermission = async () => FakeNotification.permission;
    static setPermission(permission) {
      FakeNotification.permission = permission;
    }
    constructor(title, init) {
      this.title = title;
      this.init = init;
      this.onclick = null;
      this.closed = false;
      notifications.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const body = new FakeElement("body");
  const documentListeners = new Map();
  const document = {
    body,
    visibilityState: options.visibilityState ?? "hidden",
    hasFocus: () => options.focused ?? false,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => documentListeners.set(type, fn),
    removeEventListener: (type) => documentListeners.delete(type),
  };
  const windowListeners = new Map();
  const window = {
    __ModuleLoader__: {
      load(def) {
        loaded = def;
      },
    },
    addEventListener: (type, fn) => windowListeners.set(type, fn),
    removeEventListener: (type) => windowListeners.delete(type),
    focus: () => {
      window.focusCalls = (window.focusCalls ?? 0) + 1;
    },
  };
  let loaded;
  const context = {
    window,
    document,
    Notification: FakeNotification,
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    Date: class FakeDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(fakeNow.getTime());
        else super(...args);
      }
      static now() {
        return fakeNow.getTime();
      }
    },
  };
  context.globalThis = context;
  vm.runInNewContext(bundleCode, context);

  const sessionList = {
    byId: options.byId ?? {
      "session-alyx": {
        id: "session-alyx",
        projectionValues: { agentPreset: "alyx" },
        retainedBy: { mainView: 1 },
      },
    },
    subscribe: (fn) => {
      sessionList.listeners.add(fn);
      return () => sessionList.listeners.delete(fn);
    },
    listeners: new Set(),
    getSnapshot() {
      return { byId: sessionList.byId };
    },
  };

  const statusMap = new Map(options.statusEntries ?? []);
  const statusListeners = new Set();
  const sessionStatus = {
    getSnapshot: () => statusMap,
    subscribe: (fn) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    emit(statusEntries) {
      statusMap.clear();
      for (const [key, value] of statusEntries) statusMap.set(key, value);
      for (const fn of statusListeners) fn();
    },
  };

  const selectCalls = [];
  let originalSelect =
    options.originalSelect ??
    (async (sessionId, presetId) => {
      selectCalls.push([sessionId, presetId]);
      return { ok: true, value: presetId };
    });
  const namespace = {};
  Object.defineProperty(namespace, "select", {
    configurable: true,
    enumerable: true,
    get() {
      return (...args) => originalSelect(...args);
    },
  });

  const opened = [];
  const cleanups = [];
  const ctx = {
    remote: options.remote ?? { agentPresets: namespace },
    sessions: { list: sessionList },
    uiSession: { sessionStatus },
    uiWorkspace: {
      openSession: (id) => opened.push(id),
    },
    effect(fn) {
      cleanups.push(fn());
    },
  };

  const plugin = loaded.factory(() => {});
  const exports = plugin;
  exports.apply(ctx);

  return {
    exports,
    ctx,
    namespace,
    sessionList,
    sessionStatus,
    notifications,
    FakeNotification,
    opened,
    selectCalls,
    body,
    window,
    document,
    setOriginalSelect(fn) {
      originalSelect = fn;
    },
    setNow(date) {
      fakeNow = date;
    },
    dispose() {
      for (const fn of cleanups.splice(0)) fn?.();
    },
  };
}

test("bundle 以正确包名注册并声明所需客户端服务", () => {
  const h = createHarness();
  assert.equal(h.exports.inject.includes("remote.agentPresets"), true);
  assert.equal(h.exports.inject.includes("uiWorkspace"), true);
  assert.equal(h.exports.inject.includes("uiSession.sessionStatus"), true);
  h.dispose();
});

test("选择 Alyx 预设时自动跳回唯一会话，且不调用宿主 select", async () => {
  const h = createHarness();
  const result = await h.namespace.select("session-blank", "alyx");
  assert.equal(result.ok, true);
  assert.equal(result.value, "alyx");
  assert.deepEqual(h.opened, ["session-alyx"]);
  assert.deepEqual(h.selectCalls, []);
  h.dispose();
});

test("非 Alyx 预设仍正常走宿主 select", async () => {
  const h = createHarness();
  const result = await h.namespace.select("session-blank", "standard");
  assert.deepEqual(result, { ok: true, value: "standard" });
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.selectCalls, [["session-blank", "standard"]]);
  h.dispose();
});

test("宿主返回 ALYX_UNIQUE_SESSION 时解析会话 id 并自动跳回", async () => {
  const h = createHarness({
    byId: {},
    originalSelect: async () => ({
      ok: false,
      error: { message: "ALYX_UNIQUE_SESSION: 已存在唯一 Alyx 会话 session-abc123，请直接打开该会话。" },
    }),
  });
  const result = await h.namespace.select("session-blank", "alyx");
  assert.equal(result.ok, true);
  assert.equal(result.value, "alyx");
  assert.deepEqual(h.opened, ["session-abc123"]);
  h.dispose();
});

test("页面隐藏且已授权时，Alyx 未读触发系统通知，点击通知跳回会话", () => {
  const h = createHarness({
    permission: "granted",
    visibilityState: "hidden",
    focused: false,
    statusEntries: [["session-alyx", { completionUnread: false }]],
  });
  assert.equal(h.notifications.length, 0);

  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].title, /爱丽丝/);
  const notification = h.notifications[0];
  notification.onclick();
  assert.deepEqual(h.opened, ["session-alyx"]);
  assert.equal(h.window.focusCalls, 1);
  assert.equal(notification.closed, true);

  // 同一条未读不重复弹
  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 1);

  // 已读后再次未读，允许再次通知
  h.sessionStatus.emit([["session-alyx", { completionUnread: false }]]);
  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 2);
  h.dispose();
});

test("多个 Alyx 会话时通知绑定真正未读的那个，并点击跳转到它", () => {
  const h = createHarness({
    permission: "granted",
    visibilityState: "hidden",
    focused: false,
    byId: {
      "session-alyx-main": {
        id: "session-alyx-main",
        projectionValues: { agentPreset: "alyx" },
        retainedBy: { mainView: 1 },
      },
      "session-alyx-unread": {
        id: "session-alyx-unread",
        projectionValues: { agentPreset: "alyx" },
        retainedBy: {},
      },
    },
    statusEntries: [
      ["session-alyx-main", { completionUnread: false }],
      ["session-alyx-unread", { completionUnread: true }],
    ],
  });
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].title, /爱丽丝/);
  h.notifications[0].onclick();
  assert.deepEqual(h.opened, ["session-alyx-unread"]);
  h.dispose();
});

test("页面可见且有焦点时不弹系统通知，交给未读徽标", () => {
  const h = createHarness({
    permission: "granted",
    visibilityState: "visible",
    focused: true,
    statusEntries: [["session-alyx", { completionUnread: false }]],
  });
  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 0);
  h.dispose();
});

test("免打扰时段（23:30–08:00）不弹通知", () => {
  const h = createHarness({
    permission: "granted",
    visibilityState: "hidden",
    focused: false,
    now: new Date(2026, 11, 24, 2, 0, 0),
    statusEntries: [["session-alyx", { completionUnread: false }]],
  });
  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 0);

  h.setNow(new Date(2026, 11, 24, 9, 0, 0));
  h.sessionStatus.emit([["session-alyx", { completionUnread: true }]]);
  assert.equal(h.notifications.length, 1);
  h.dispose();
});

test("通知权限为 default 时显示开启按钮，点击后请求权限并在授予后更新文案", async () => {
  const h = createHarness({ permission: "default" });
  const button = h.body.children.find((el) => el.id === "alyx-notify-enable");
  assert.ok(button, "应绘制通知开启按钮");
  assert.equal(button.textContent, "开启爱丽丝桌面通知");

  h.FakeNotification.setPermission("granted");
  button.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(button.textContent, "爱丽丝桌面通知已开启");
  h.dispose();
});

test("DSH 接口变化导致跳回能力安装失败时，通知能力仍独立可用", () => {
  const h = createHarness({
    permission: "granted",
    visibilityState: "hidden",
    focused: false,
    statusEntries: [["session-alyx", { completionUnread: true }]],
    remote: {
      get agentPresets() {
        throw new Error("simulated DSH API change");
      },
    },
  });
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].title, "爱丽丝 · Alyx");
  h.dispose();
});
