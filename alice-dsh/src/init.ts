// 初始化人格对象（从 seed 目录拷贝种子文件 + git 初始化 + 封印 RULES.md）
import fs from "node:fs";
import path from "node:path";
import { audit, ensureHome, git, gitCommitAll, sha256File } from "./store.ts";
import { sealRules, verifyRules } from "./governance.ts";

export const SEED_FILES = ["IDENTITY.md", "SOUL.md", "RULES.md", "traits.json", "bonds.json", "style.json", "MEMORY.md"];

export function initPersona(home: string, seedDir: string, opts: { force?: boolean } = {}): { home: string; commit: string; rulesSealed: boolean } {
  ensureHome(home);
  for (const f of SEED_FILES) {
    const src = path.join(seedDir, f);
    const dst = path.join(home, f);
    if (!fs.existsSync(src)) continue;
    if (opts.force || !fs.existsSync(dst)) fs.copyFileSync(src, dst);
  }
  if (!fs.existsSync(path.join(home, ".gitignore"))) {
    fs.writeFileSync(path.join(home, ".gitignore"), "state.json\nnode_modules/\n*.tmp-*\n.alice.lock\n", "utf8");
  }
  if (!fs.existsSync(path.join(home, ".git"))) {
    git(home, ["init", "-q"]);
    git(home, ["config", "user.email", "alice@local"]);
    git(home, ["config", "user.name", "Alice Runtime"]);
    git(home, ["config", "commit.gpgsign", "false"]);
  }
  audit(home, "persona.init", { rules_sha256: sha256File(path.join(home, "RULES.md")) });
  const commit = gitCommitAll(home, "init: Alice persona object (seed)");
  // 封印 RULES.md 哈希（锚点）
  if (!fs.existsSync(path.join(home, "RULES.sha256")) || opts.force) {
    sealRules(home);
    gitCommitAll(home, "governance: seal RULES.md (read-only anchor)");
  }
  return { home, commit, rulesSealed: verifyRules(home).ok };
}