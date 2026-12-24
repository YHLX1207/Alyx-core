// 外部守护测试：profile 配置备份/恢复、HTTP 健康探测、崩溃循环重启上限与告警。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  backupProfile,
  checkHealth,
  guardianConfig,
  listProfileBackups,
  profileDir,
  restoreProfile,
} from "../bin/alyx-guardian.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARDIAN = path.join(HERE, "..", "bin", "alyx-guardian.mjs");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCfg(proj) {
  return guardianConfig({
    home: path.join(proj, "home"),
    dshHome: path.join(proj, "dsh-home"),
    profile: "web",
    stateDir: path.join(proj, "guardian-state"),
    healthUrl: "",
  });
}

test("profile 配置备份与恢复：只备份顶层配置，恢复前自动留安全备份", () => {
  const proj = tmp("alyx-guardian-profile-");
  try {
    const cfg = makeCfg(proj);
    const dir = profileDir(cfg);
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"web-profile","v":1}\n');
    fs.writeFileSync(path.join(dir, "cordis.patch.yml"), "- id: original\n");
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "big\n");

    const b = backupProfile(cfg, "unit");
    assert.ok(b);
    assert.deepEqual(b.files.sort(), ["cordis.patch.yml", "package.json"]);
    assert.equal(listProfileBackups(cfg).length, 1);

    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"web-profile","v":2}\n');
    fs.writeFileSync(path.join(dir, "cordis.patch.yml"), "- id: broken\n");
    const restored = restoreProfile(cfg, b.id);
    assert.equal(restored.backupId, b.id);
    assert.ok(restored.safetyBackup);
    assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), '{"name":"web-profile","v":1}\n');
    assert.equal(fs.readFileSync(path.join(dir, "cordis.patch.yml"), "utf8"), "- id: original\n");
    // 恢复前安全备份保存了恢复前的新状态
    const safety = listProfileBackups(cfg).find((x) => x.id === restored.safetyBackup);
    assert.ok(safety);
    assert.equal(fs.readFileSync(path.join(safety.dir, "package.json"), "utf8"), '{"name":"web-profile","v":2}\n');
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("HTTP 健康检查：2xx 通过，连接失败不通过", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const ok = await checkHealth(`http://127.0.0.1:${port}/`, 1000);
    assert.equal(ok.ok, true);
    assert.equal(ok.statusCode, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const bad = await checkHealth(`http://127.0.0.1:${port}/`, 500);
  assert.equal(bad.ok, false);
});

test("崩溃循环：超过重启上限后尝试恢复 profile，仍失败则告警并以退出码 2 停止", async () => {
  const proj = tmp("alyx-guardian-run-");
  try {
    const cfg = makeCfg(proj);
    fs.mkdirSync(profileDir(cfg), { recursive: true });
    fs.writeFileSync(path.join(profileDir(cfg), "package.json"), '{"name":"web-profile"}\n');
    const args = [
      GUARDIAN,
      "run",
      "--home",
      cfg.home,
      "--dsh-home",
      cfg.dshHome,
      "--profile",
      "web",
      "--state-dir",
      cfg.stateDir,
      "--cmd",
      `node -e 'process.exit(1)'`,
      "--no-health",
      "--restart-delay",
      "25",
      "--max-restarts",
      "1",
      "--restart-window",
      "60000",
    ];
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        env: { ...process.env, ALYX_BUN: "/bin/true", ALYX_FEISHU_WEBHOOK: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`guardian did not exit in time: ${stderr}`));
      }, 12000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(res.code, 2, res.stderr);
    const alerts = fs.readFileSync(path.join(cfg.stateDir, "alerts.log"), "utf8");
    assert.match(alerts, /恢复 profile 配置备份/);
    assert.match(alerts, /已停止自动重启/);
    const log = fs.readFileSync(path.join(cfg.stateDir, "guardian.log"), "utf8");
    assert.match(log, /"event":"guardian.profile.restore"/);
    assert.match(log, /"event":"guardian.exit"/);
    const state = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8"));
    assert.equal(state.gaveUp, true);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});