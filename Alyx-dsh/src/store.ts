// 存储与通用工具：人格对象全部落在 ALYX_HOME（默认 <project>/.alyx），由本插件完全自有
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const PROTECTED_PATTERNS: RegExp[] = [
  /^IDENTITY\.md$/,
  /^SOUL\.md$/,
  /^RULES\.md$/,
  /^RULES\.sha256$/,
  /^traits\.json$/,
  /^bonds\.json$/,
  /^style\.json$/,
  /^state\.json$/,
  /^proposals(\/|$)/,
  /^MEMORY\.md$/,
  /^memory(\/|$)/,
  /^journal(\/|$)/,
  /^audit\.log$/,
  /^\.git(\/|$)/,
];

export function alyxHome(projectDir: string, override?: string): string {
  return override || process.env.ALYX_HOME || path.join(projectDir, ".alyx");
}

const heldHomeLocks = new Map<string, number>();
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * 人格目录级跨进程互斥锁（同步 API）。
 * 记忆/召回/提案等是「读-改-写」以及 git 提交，多个 DSH 会话并发时必须串行，
 * 否则会出现丢失更新或 git index.lock 冲突。同进程内可重入。
 */
export function withHomeLock<T>(home: string, fn: () => T, timeoutMs = 20000): T {
  const key = path.resolve(home);
  const held = heldHomeLocks.get(key);
  if (held) {
    heldHomeLocks.set(key, held + 1);
    try {
      return fn();
    } finally {
      const n = (heldHomeLocks.get(key) ?? 2) - 1;
      if (n <= 0) heldHomeLocks.delete(key);
      else heldHomeLocks.set(key, n);
    }
  }
  fs.mkdirSync(home, { recursive: true });
  const lockPath = path.join(home, ".alyx.lock");
  const start = Date.now();
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(lockPath);
        // 持锁进程崩溃留下的陈旧锁（正常持锁远小于 30s）
        if (Date.now() - st.mtimeMs > 30000) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        /* 锁刚被释放，直接重试 */
      }
      if (Date.now() - start > timeoutMs) throw new Error(`ALYX_LOCK_TIMEOUT: 获取人格目录写锁超时（${timeoutMs}ms）`);
      sleepSync(8 + Math.floor(Math.random() * 12));
    }
  }
  heldHomeLocks.set(key, 1);
  try {
    // 锁文件在持锁期间真实存在于人格目录内；确保 rollback 的 git add -A 不会把它提交进历史
    // （旧人格目录的 .gitignore 没有这一行，因此写入本地 .git/info/exclude 兜底）
    try {
      const exclude = path.join(home, ".git", "info", "exclude");
      if (fs.existsSync(path.dirname(exclude))) {
        const cur = readText(exclude, "");
        if (!cur.split(/\r?\n/).includes(".alyx.lock")) {
          fs.appendFileSync(exclude, (cur && !cur.endsWith("\n") ? "\n" : "") + ".alyx.lock\n", "utf8");
        }
      }
    } catch {
      /* ignore */
    }
    return fn();
  } finally {
    heldHomeLocks.delete(key);
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function ensureHome(home: string): void {
  for (const d of ["", "memory", "journal", "proposals", "archive"]) {
    fs.mkdirSync(path.join(home, d), { recursive: true });
  }
}

export function readText(p: string, fallback = ""): string {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return fallback;
  }
}

export function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeText(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, p);
}

export function writeJson(p: string, v: unknown): void {
  writeText(p, JSON.stringify(v, null, 2) + "\n");
}

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256File(p: string): string {
  return sha256(readText(p));
}

export function git(home: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd: home,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch (e: any) {
    if (opts.allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed: ${e.stderr || e.message}`);
  }
}

export function gitHead(home: string): string {
  return git(home, ["rev-parse", "--short", "HEAD"], { allowFail: true });
}

export function gitCommitAll(home: string, message: string): string {
  git(home, ["add", "-A"]);
  // 允许空提交之外的正常提交；无变化时直接返回 HEAD
  try {
    git(home, ["commit", "-m", message, "--no-verify"]);
  } catch (e: any) {
    const s = String(e.message || "");
    if (!s.includes("nothing to commit") && !s.includes("nothing added to commit")) throw e;
  }
  return gitHead(home);
}

/** 只提交指定路径（避免把其它未提交的记忆/日志顺带卷进治理提交） */
export function gitCommitPaths(home: string, message: string, paths: string[]): string {
  const existing = paths.filter((f) => fs.existsSync(path.join(home, f)));
  if (existing.length > 0) git(home, ["add", "-A", "--", ...existing]);
  try {
    git(home, ["commit", "-m", message, "--no-verify", "--", ...existing]);
  } catch (e: any) {
    const s = String(e.message || "");
    if (!s.includes("nothing to commit") && !s.includes("nothing added to commit")) throw e;
  }
  return gitHead(home);
}

export function audit(home: string, event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  fs.appendFileSync(path.join(home, "audit.log"), line + "\n", "utf8");
}

export function appendAuditIfChanged(home: string, event: string, data: Record<string, unknown> = {}): void {
  audit(home, event, data);
}

/** 词元估算：CJK 字符按 1 token/字，其余按 4 字符/token（保守、可离线、确定性） */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x2e80) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/** 截断文本，使估算 token 数不超过 budget（保留完整前缀） */
export function truncateToTokens(text: string, budget: number): { text: string; tokens: number; truncated: boolean } {
  if (estimateTokens(text) <= budget) return { text, tokens: estimateTokens(text), truncated: false };
  let out = "";
  let used = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const cost = c >= 0x2e80 ? 1 : 0.25;
    if (used + cost > budget - 1) break; // 预留 1 token 给省略号
    out += ch;
    used += cost;
  }
  const t = out + "…";
  return { text: t, tokens: estimateTokens(t), truncated: true };
}

export function isProtectedRelative(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return PROTECTED_PATTERNS.some((r) => r.test(norm));
}

/** 判断一个（可能是相对/绝对）路径是否命中 ALYX_HOME 下的受保护文件 */
export function classifyTarget(home: string, target: string, cwd: string): { protected: boolean; rel: string } {
  if (!target) return { protected: false, rel: "" };
  let abs = path.isAbsolute(target) ? target : path.resolve(cwd, target);
  try {
    abs = fs.realpathSync.native(abs);
  } catch {
    /* 目标尚不存在时用词法路径 */
    abs = path.resolve(abs);
  }
  let homeAbs = home;
  try {
    homeAbs = fs.realpathSync.native(home);
  } catch {
    homeAbs = path.resolve(home);
  }
  const rel = path.relative(homeAbs, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return { protected: isProtectedRelative(rel.replace(/\\/g, "/")), rel };
  }
  // 活跃 ALYX_HOME 之外的同构人格目录（备份/旧目录）也按同一规则保护：
  // 只要祖先目录里同时有 RULES.sha256 与 audit.log，就视为一个人格家目录。
  let dir = path.dirname(abs);
  while (dir && dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "RULES.sha256")) && fs.existsSync(path.join(dir, "audit.log"))) {
      const altRel = path.relative(dir, abs).replace(/\\/g, "/");
      return { protected: isProtectedRelative(altRel), rel: altRel };
    }
    dir = path.dirname(dir);
  }
  return { protected: false, rel };
}

const SHELL_WRITE_HINTS = /(>|>>|tee\b|sed\s+-i|perl\s+-[a-z]*i|ruby\s+-i|\brm\b|\bmv\b|\bcp\b|\bdd\b|\binstall\b|\bln\b|\btruncate\b|\bchmod\b|\bchown\b|\bpatch\b|node\s+-e|python3?\s+-c|\b(?:set|add|out|clear|remove|move|copy|new)-?(?:content|item|file)\b|\bset-item\b|\bgit\b[^\n]*(checkout|reset|revert|commit|add|stash|clean|apply))/i;

/** 检查 bash 命令是否试图改写受保护路径（保守：命中受保护文件名 + 写指令即拦截） */
export function inspectBash(home: string, command: string, cwd: string): { blocked: boolean; reason?: string } {
  if (!command) return { blocked: false };
  const names = ["IDENTITY.md", "SOUL.md", "RULES.md", "RULES.sha256", "traits.json", "bonds.json", "style.json", "state.json", ".alyx", "audit.log", "MEMORY.md", "proposals", "journal", "memory"];
  const homeBase = path.basename(home); // 例如 .alyx
  const hit = names.some((n) => command.includes(n)) || (homeBase && command.includes(homeBase));
  if (hit && SHELL_WRITE_HINTS.test(command)) {
    return { blocked: true, reason: "bash 命令疑似改写受治理保护的文件" };
  }
  return { blocked: false };
}