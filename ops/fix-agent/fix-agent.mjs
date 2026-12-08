#!/usr/bin/env node
// Host-side self-fix helper for hlidac-pronajmu. Run by the systemd user units in this folder.
//
// For each incident file in data/incidents/ (written by the bot when a source breaks):
//   new             → creates a git worktree on branch fix/<id>, asks Claude Code (your subscription,
//                     locked down) to repair the parser, runs `npm run check`, commits → fixed | failed
//   apply_requested → merges fix/<id> into the deployed branch and rebuilds the container → applied | apply_failed
//   dismissed       → removes the worktree and the branch
// Nothing is pushed. Only the bot's "Nasadit" button deploys a fix.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEPLOY = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INC = join(DEPLOY, "data", "incidents");
const WT_ROOT = join(homedir(), ".cache", "hlidac-pronajmu", "fix-worktrees");
const LOCK = join(INC, ".lock");
const CLAUDE_TIMEOUT_MS = 30 * 60_000;
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "", error: r.error };
}

function tail(s, n = 1500) {
  return s.length > n ? `…${s.slice(-n)}` : s;
}

function read(id) {
  return JSON.parse(readFileSync(join(INC, `${id}.json`), "utf8"));
}

function write(inc) {
  inc.updatedAt = new Date().toISOString();
  const tmp = join(INC, `.${inc.id}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(inc, null, 2));
  renameSync(tmp, join(INC, `${inc.id}.json`));
}

function lock() {
  mkdirSync(INC, { recursive: true });
  try {
    mkdirSync(LOCK);
    return true;
  } catch {
    // A lock older than 2 h belongs to a crashed run.
    if (Date.now() - statSync(LOCK).mtimeMs > 2 * 3_600_000) {
      rmSync(LOCK, { recursive: true, force: true });
      mkdirSync(LOCK);
      return true;
    }
    return false;
  }
}

function prompt(inc) {
  return `You are repairing one broken data source of a personal tool that collects flat-rental listings in Brno and alerts its owner on Telegram.
You are in a git worktree of the project (TypeScript, Node 24 runs .ts directly). Read README.md first if you need orientation.

The source "${inc.source}" (src/sources/${inc.source}.ts) failed with outcome "${inc.outcome}":
${inc.detail}
${inc.sample ? `\nPart of the unexpected response (may be truncated):\n<<<\n${inc.sample.slice(0, 15_000)}\n>>>\n` : ""}
What to do:
1. Find out what changed. To see the portal's current response, use \`npm run -s dry -- ${inc.source}\` (runs the source live and prints the result or the error) and \`npm run -s raw -- <url>\` (saves one page from a known portal host under tmp/raw/). Use at most ~10 live requests in total.
2. Change the parser minimally so it handles the new format. Keep the house style (zod checks, SourceError("schema_changed") when the structure is missing, null for unknown fields).
3. Update the fixture(s) in test/fixtures/${inc.source}/ to the new real format and adjust the tests. Replace every real person's name, phone number and e-mail in fixtures with fakes ("Petra Testová", "+420 777 123 456", "makler@example.com").
4. Make \`npm run -s check\` pass (typecheck, lint, all tests).

Rules: never try to bypass bot protection (captcha, Cloudflare, Anubis, Vercel checkpoints); if the portal now blocks plain requests, stop and say so. Never send GraphQL introspection/schema queries. Do not touch unrelated files, do not commit and do not push: the helper commits after you finish.
Finish with a short summary in Czech (max 4 lines): what changed on the portal and what you changed.`;
}

function fix(inc) {
  inc.status = "working";
  write(inc);
  const branch = `fix/${inc.id}`;
  const wt = join(WT_ROOT, inc.id);
  mkdirSync(WT_ROOT, { recursive: true });
  if (existsSync(wt)) run("git", ["-C", DEPLOY, "worktree", "remove", "--force", wt]);
  run("git", ["-C", DEPLOY, "branch", "-D", branch]);
  const add = run("git", ["-C", DEPLOY, "worktree", "add", "-b", branch, wt, "HEAD"]);
  if (!add.ok) return fail(inc, `git worktree add failed: ${tail(add.out, 600)}`);

  log(inc.id, "installing dependencies");
  const ci = run("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: wt });
  if (!ci.ok) return fail(inc, `npm ci failed: ${tail(ci.out, 600)}`);
  // Tests read the example profile; a local profile is not needed.

  log(inc.id, "running Claude Code");
  // The worktree has no private profile or data: point `npm run dry` at the example profile and a scratch DB folder.
  const env = { ...process.env, PROFILE_PATH: join(wt, "config", "profile.example.yaml"), DATA_DIR: join(wt, "tmp", "data"), LOG_LEVEL: "warn" };
  delete env.ANTHROPIC_API_KEY; // use the Claude subscription login, never an API key
  const allowed = [
    "Read", "Edit", "Write", "Glob", "Grep",
    "Bash(npm run -s check)", "Bash(npm run check)", "Bash(npm test)", "Bash(npm run -s dry *)", "Bash(npm run dry *)",
    "Bash(npm run -s raw *)", "Bash(npm run raw *)", "Bash(npx vitest *)", "Bash(npx tsc *)", "Bash(npx eslint *)",
    "Bash(git diff *)", "Bash(git diff)", "Bash(git status *)", "Bash(git status)", "Bash(ls *)", "Bash(head *)", "Bash(wc *)",
  ];
  const c = run(
    CLAUDE_BIN,
    [
      "-p", prompt(inc),
      "--output-format", "json",
      "--permission-mode", "dontAsk",
      "--tools", "Read,Edit,Write,Glob,Grep,Bash",
      "--allowedTools", ...allowed,
      "--disallowedTools", "Bash(git push *)", "Bash(git commit *)", "Bash(curl *)", "Bash(wget *)", "WebFetch", "WebSearch", "mcp__*",
      "--strict-mcp-config",
      "--setting-sources", "project",
      "--no-session-persistence",
      "--max-budget-usd", "2",
    ],
    { cwd: wt, env, timeout: CLAUDE_TIMEOUT_MS },
  );
  let summary;
  try {
    const j = JSON.parse(c.stdout);
    summary = String(j.result ?? "").trim();
    if (j.is_error) return fail(inc, `Claude: ${tail(summary || c.out, 600)}`);
  } catch {
    return fail(inc, `Claude did not finish (${c.error?.message ?? `exit ${c.status}`}): ${tail(c.out, 600)}`);
  }

  log(inc.id, "checking");
  const check = run("npm", ["run", "-s", "check"], { cwd: wt });
  run("git", ["-C", wt, "add", "-A", "--", ".", ":!node_modules", ":!tmp"]);
  const stat = run("git", ["-C", wt, "diff", "--cached", "--stat"]).stdout.trim();
  if (!stat) {
    cleanup(inc, true);
    return fail(inc, `Claude made no changes. ${summary}`.trim());
  }
  writeFileSync(join(INC, `${inc.id}.diff`), run("git", ["-C", wt, "diff", "--cached"]).stdout);
  inc.diffstat = stat.split("\n").slice(-12).join("\n");
  inc.summary = summary;
  if (!check.ok) return fail(inc, `Checks fail after Claude's change:\n${tail(check.out, 1200)}`);
  const commit = run("git", ["-C", wt, "commit", "-q", "-m", `fix(${inc.source}): ${inc.outcome} – automatic repair\n\n${summary}`]);
  if (!commit.ok) return fail(inc, `git commit failed: ${tail(commit.out, 600)}`);
  inc.branch = branch;
  inc.status = "fixed";
  write(inc);
  log(inc.id, "fixed on", branch);
}

function fail(inc, error) {
  inc.status = "failed";
  inc.error = error;
  write(inc);
  log(inc.id, "failed:", error.slice(0, 300));
}

function apply(inc) {
  inc.status = "applying";
  write(inc);
  const branch = inc.branch ?? `fix/${inc.id}`;
  const merge = run("git", ["-C", DEPLOY, "merge", "--no-edit", branch]);
  if (!merge.ok) {
    run("git", ["-C", DEPLOY, "merge", "--abort"]);
    inc.status = "apply_failed";
    inc.error = `git merge failed: ${tail(merge.out, 800)}`;
    return write(inc);
  }
  const up = run("docker", ["compose", "up", "-d", "--build"], { cwd: DEPLOY, timeout: 20 * 60_000 });
  if (!up.ok) {
    inc.status = "apply_failed";
    inc.error = `docker compose up failed (the merge is in place): ${tail(up.out, 800)}`;
    return write(inc);
  }
  cleanup(inc, false);
  inc.status = "applied";
  write(inc);
  log(inc.id, "applied");
}

function cleanup(inc, deleteBranch) {
  const wt = join(WT_ROOT, inc.id);
  if (existsSync(wt)) run("git", ["-C", DEPLOY, "worktree", "remove", "--force", wt]);
  if (deleteBranch) run("git", ["-C", DEPLOY, "branch", "-D", inc.branch ?? `fix/${inc.id}`]);
}

if (!lock()) {
  log("another run is in progress");
  process.exit(0);
}
try {
  const ids = existsSync(INC) ? readdirSync(INC).filter((f) => f.endsWith(".json") && !f.startsWith(".")).map((f) => f.slice(0, -5)) : [];
  for (const id of ids) {
    let inc;
    try {
      inc = read(id);
    } catch {
      continue;
    }
    try {
      if (inc.status === "new") fix(inc);
      else if (inc.status === "apply_requested") apply(inc);
      else if (inc.status === "dismissed" && !inc.cleanedUp) {
        cleanup(inc, true);
        inc.cleanedUp = true;
        write(inc);
      }
    } catch (err) {
      fail(inc, `helper crashed: ${err?.stack ?? err}`);
    }
  }
} finally {
  rmSync(LOCK, { recursive: true, force: true });
}
