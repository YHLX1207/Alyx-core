// owner 专用 CLI（不在 agent 工具面暴露）：init / status / proposals / approve / reject / rollback / log / seal-rules
import fs from "node:fs";
import path from "node:path";
import { alyxHome, audit, ensureHome, git, gitCommitPaths, gitHead, readText } from "./store.ts";
import { initPersona } from "./init.ts";
import { approveProposal, getProposal, listProposals, rejectProposal, rollbackCommit, sealRules, verifyRules, rulesHash } from "./governance.ts";
import { buildCapsule } from "./capsule.ts";
import { recall } from "./memory.ts";
import { healthCheck, safeRepair, createSnapshot, listSnapshots, restoreSnapshot } from "./maintenance.ts";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const pref = process.argv.find((a) => a.startsWith(`--${name}=`));
  return pref ? pref.slice(name.length + 3) : def;
}

function home(): string {
  const p = arg("home") || process.env.ALYX_HOME || path.join(process.cwd(), ".alyx");
  return p;
}

function main() {
  const cmd = process.argv[2] || "help";
  const h = home();
  ensureHome(h);
  switch (cmd) {
    case "init": {
      const seed = arg("seed") || path.join(process.cwd(), "persona-seed");
      const r = initPersona(h, seed, { force: process.argv.includes("--force") });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case "status": {
      const cap = buildCapsule(h);
      console.log(
        JSON.stringify(
          {
            home: h,
            version: gitHead(h) || "unborn",
            rules: verifyRules(h),
            capsuleTokens: cap.tokens,
            breakdown: cap.breakdown,
            proposals: listProposals(h).map((p) => ({ id: p.id, target: p.target, status: p.status, rationale: p.rationale })),
            health: healthCheck(h),
          },
          null,
          2,
        ),
      );
      break;
    }
    case "proposals": {
      console.log(JSON.stringify(listProposals(h), null, 2));
      break;
    }
    case "approve": {
      const id = process.argv[3];
      if (!id) throw new Error("usage: alyx.ts approve <proposalId>");
      const p = approveProposal(h, id);
      console.log(JSON.stringify(p, null, 2));
      break;
    }
    case "reject": {
      const id = process.argv[3];
      if (!id) throw new Error("usage: alyx.ts reject <proposalId>");
      console.log(JSON.stringify(rejectProposal(h, id), null, 2));
      break;
    }
    case "rollback": {
      const commit = process.argv[3];
      if (!commit) throw new Error("usage: alyx.ts rollback <commit>");
      console.log(JSON.stringify(rollbackCommit(h, commit), null, 2));
      break;
    }
    case "seal-rules": {
      const sha256 = sealRules(h);
      const commit = gitCommitPaths(h, "governance: re-seal RULES.md after owner edit", ["RULES.md", "RULES.sha256", "audit.log"]);
      console.log(JSON.stringify({ sha256, commit }, null, 2));
      break;
    }
    case "health": {
      console.log(JSON.stringify(healthCheck(h), null, 2));
      break;
    }
    case "repair": {
      if (process.argv.includes("--restore-core")) {
        const r = restoreSnapshot(h, { snapshot: arg("snapshot") || "latest" });
        console.log(JSON.stringify({ restored: r.restored, snapshot: r.snapshot, safetySnapshot: r.safetySnapshot }, null, 2));
      }
      const r = safeRepair(h);
      console.log(JSON.stringify({ actions: r.actions, blocked: r.blocked, health: r.health }, null, 2));
      break;
    }
    case "snapshot": {
      const r = createSnapshot(h, { reason: arg("reason") || "manual", minIntervalMs: 0 });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case "snapshots": {
      console.log(JSON.stringify(listSnapshots(h).map((s) => s.manifest), null, 2));
      break;
    }
    case "restore": {
      const target = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "latest";
      const r = restoreSnapshot(h, { snapshot: target, all: process.argv.includes("--all") });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case "log": {
      const revs = git(h, ["log", "--oneline", "--decorate", "-n", "30"]);
      console.log(revs);
      break;
    }
    case "capsule": {
      console.log(buildCapsule(h).text);
      break;
    }
    case "recall": {
      console.log(JSON.stringify(recall(h, process.argv.slice(3).join(" ")), null, 2));
      break;
    }
    case "audit": {
      console.log(readText(path.join(h, "audit.log"), "").split("\n").slice(-20).join("\n"));
      break;
    }
    default:
      console.log(`alyx persona CLI (owner-only)
  init [--seed dir] [--force]
  status
  proposals
  approve <id>
  reject <id>
  rollback <commit>
  health
  repair [--restore-core] [--snapshot latest|<id>]
  snapshot [--reason <text>]
  snapshots
  restore [latest|<snapshotId>] [--all]
  seal-rules
  log
  capsule
  recall <query...>
  audit`);
  }
}

try {
  main();
} catch (e: any) {
  console.error("ERROR:", e.message);
  process.exit(1);
}