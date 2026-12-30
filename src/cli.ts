#!/usr/bin/env node
import { Command } from "commander";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import pc from "picocolors";
import { Store } from "./state.js";
import { changedPaths, repoRoot, shortHead, headSha, pathIsTracked } from "./git.js";
import { activeContext } from "./session.js";
import { reconcile, buildModel } from "./engine.js";
import { initSymbols } from "./symbols.js";
import { dependencyWarnings, formatWarning } from "./push.js";
import { fleetSnapshot, renderFleet } from "./fleet.js";
import { planUndo } from "./undo.js";
import { selectOwned, commitSelection } from "./commit.js";
import { renderStatus, renderPreview } from "./render.js";
import { statusJson, mineJson, conflictsJson } from "./json.js";
import { runWatch, watcherRunning } from "./watch.js";
import { DEFAULT_UI_PORT, openInBrowser, startUiServer } from "./ui.js";
import {
  TELEMETRY_DISCLOSURE,
  configDir,
  heartbeatEnabled,
  maybePromptForTelemetry,
  maybeSendHeartbeat,
  recordEvent,
  telemetryDecided,
  telemetryEnabled,
  writeTelemetryConfig,
} from "./telemetry.js";
import { acquireClaims, acquireClaimsWait, bindClaims, releaseClaims, listClaims, claimLabel, pathsClaimedByOthers, pathsClaimedBySelf, pathsClaimedBySelfAny, othersHoldLiveClaims, pendingGrants, markGrantsNotified, waitersBehind } from "./claims.js";
import { recordOutcome, takeOwnership } from "./outcomes.js";
import { runMcpServer } from "./mcp.js";
import { diagnose, probeMcpServer, type Check, type McpProbeResult } from "./doctor.js";
import { checkLatestVersion, compareVersions, detectInstallManager, everydayNudge, versionStanding, NPM_UPDATE_COMMAND, MIN_SAFE_REASON } from "./update.js";
import { parseHookInput, runHookPre, runHookPost, sessionActorId, agentActorId, parseCodexHookInput, codexActorId, runCodexHookPre, runCodexHookPost, type CodexHookInput } from "./hooks.js";
import {
  PASSTHROUGH_ENV,
  REFUSAL_EXIT,
  attributionCoverage,
  captureLooksDark,
  type GitMutation,
  hiddenTargetReason,
  namedActors,
  unknownRepoReason,
  sharedRepos,
  darkCaptureWarning,
  hooksDirFor,
  classifyTokens,
  denyReason,
  dirtyActors,
  installPreCommitHook,
  logGuardEvent,
  parseBashHookInput,
  preCommitRefusal,
  readIndexSnapshots,
  recordIndexSnapshot,
  stagedActorSpan,
} from "./gitguard.js";
import { captureBashDelta, writeBashBaseline } from "./bashcapture.js";
import {
  detect,
  planSetup,
  applySetup,
  mergeHookSettings,
  planUserSetup,
  claudeDir,
  userHooksWired,
  userSettingsPath,
  appendCoordination,
  newToGit,
  planGitignore,
  repoVisibility,
  type RepoVisibility,
  type SetupStep,
} from "./onboard.js";
import { adoptClaimHolder, recordAuthorship, capturedBySelf, readAuthorship, settleCommittedAuthorship } from "./authorship.js";
import type { ActiveContext } from "./session.js";
import { repoRelative } from "./paths.js";
import { commandTargets, knownRepos, unknownRoots, quiltRootOf, quiltRoots, recallRoots, registerRepo, rememberRoots, targetRoots } from "./shelltargets.js";
import { buildCommitProvenance, readCommitProvenance } from "./provenance.js";
import { VERSION } from "./version.js";
import type { Actor, ActorType, Config, Session } from "./types.js";

// Exit quietly when output is piped into a process that closes early
// (e.g. `quilt preview | head`) instead of crashing with EPIPE. The MCP command
// removes this so a transient pipe error can't kill a long-running server.
const epipeExit = (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
};
process.stdout.on("error", epipeExit);

function fail(msg: string): never {
  process.stderr.write(pc.red("error: ") + msg + "\n");
  process.exit(1);
}

/** Immediate child directories of `cwd` that are git repos — the "you're one
 * level ABOVE the repo" case (a checkout root whose app lives in a subfolder).
 * Capped at 3: enough to name the right place without scanning forever. */
function childGitRepos(cwd: string, limit = 3): string[] {
  const out: string[] = [];
  try {
    for (const e of readdirSync(cwd, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      if (existsSync(join(cwd, e.name, ".git"))) out.push(e.name);
      if (out.length >= limit) break;
    }
  } catch {
    /* unreadable dir — fall through to the generic error */
  }
  return out;
}

function findRepo(): string {
  const root = repoRoot(process.cwd());
  if (!root) {
    // When a child IS a repo, name it instead of leaving the user to guess.
    // (`quilt setup` handles this shape itself — it wires the whole workspace —
    // so this guidance is for the repo-scoped commands: doctor, init, status…)
    const children = childGitRepos(process.cwd());
    if (children.length > 0) {
      fail(
        "not inside a git repository, but " +
          children.map((c) => `${c}/`).join(", ") +
          ` ${children.length === 1 ? "is one" : "are"}. Quilt commands run inside a repo:\n` +
          `  cd ${children[0]} && quilt ${process.argv[2] ?? "doctor"}\n` +
          "  (or run `quilt setup` HERE to wire this directory as a workspace)",
      );
    }
    fail("not inside a git repository. Run this from a git working tree.");
  }
  return root;
}

/** The `quilt` server invocation wired in .mcp.json (for the doctor self-test),
 * or the default when the file can't be read. */
function wiredMcpCommand(mcpJsonPath: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(mcpJsonPath, "utf8")) as {
      mcpServers?: { quilt?: { command?: unknown; args?: unknown } };
    };
    const q = parsed.mcpServers?.quilt;
    if (q && typeof q.command === "string") {
      const args = Array.isArray(q.args) ? q.args.filter((a): a is string => typeof a === "string") : [];
      return [q.command, ...args];
    }
  } catch {
    /* fall through */
  }
  return ["quilt", "mcp"];
}

/** The daily staleness check, unless opted out. Fail-silent: null when offline,
 * disabled, or already checked today with no answer. Never throws. */
async function latestVersionOrNull(): Promise<string | null> {
  if (process.env.QUILT_NO_UPDATE_CHECK) return null;
  return checkLatestVersion();
}

function requireStore(): Store {
  const store = new Store(findRepo());
  if (!store.initialized) {
    fail("Quilt is not initialized here. Run `quilt init` first.");
  }
  return store;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Read all of stdin as a string (for the hook commands' JSON payload). */
function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

/**
 * Resolve the actor a hook acts as. The ladder: QUILT_ACTOR (an explicit,
 * per-process id — always wins) > an auto id from the payload's agent_id
 * (per-SUBAGENT — subagents share the session id, so this is what tells them
 * apart) > an auto id from the session id.
 *
 * Deliberately NOT in the ladder: the `.quilt/current` session pointer
 * (`quilt start`). It is a checkout-GLOBAL file, so whoever ran start last
 * would own every subsequent hook capture in the repo regardless of which
 * agent edited — the root cause behind both pilot misattribution rounds.
 * `quilt start` scopes the CLI commands you run in your own terminal;
 * per-edit capture identity comes from the payload (or QUILT_ACTOR, which is
 * per-process env and therefore actually scoped to one agent).
 *
 * Registers a first-seen actor so it shows up in the fleet. Returns null only
 * when there's no signal at all — the hook then no-ops rather than guess.
 * `auto` marks a derived id, which enables claim adoption downstream (an
 * anonymous edit inside claimed code is attributed to the claim's holder).
 */
function hookActor(
  store: Store,
  input: { sessionId: string | null; agentId: string | null; agentType: string | null },
): { id: string; auto: boolean } | null {
  const explicit = process.env.QUILT_ACTOR;
  const derived =
    (input.agentId ? agentActorId(input.agentId, input.agentType) : null) ??
    (input.sessionId ? sessionActorId(input.sessionId) : null);
  const id = explicit || derived;
  if (!id) return null;
  const known = store.findActor(id);
  if (!known || (!explicit && !known.derived)) {
    store.upsertActor({
      id,
      type: "agent",
      displayName: id.split("/").pop() ?? id,
      createdAt: nowIso(),
      ...(explicit ? {} : { derived: true }),
    });
  }
  return { id, auto: !explicit };
}

/**
 * PostToolUse output telling an agent its derived id, once per checkout. The id
 * exists only in the hook payload: without this the agent cannot know what to
 * pass as QUILT_ACTOR, and `commit --mine` has nobody to commit for.
 */
function introduceActor(met: { store: Store; actor: { id: string; auto: boolean } }[]): void {
  const notes: string[] = [];
  for (const { store, actor } of met) {
    if (!actor.auto) continue;
    const known = store.findActor(actor.id);
    if (!known || known.introduced) continue;
    store.upsertActor({ ...known, introduced: true });
    notes.push(
      `Quilt coordinates the agents sharing the checkout at ${store.paths.repoRoot}. Your id there is ${actor.id}. ` +
        `From inside that checkout, reserve files before you edit them: ` +
        `QUILT_ACTOR=${actor.id} quilt claim <files> --intent "<why>". ` +
        `Commit only your own lines: QUILT_ACTOR=${actor.id} quilt commit --mine -m "<message>". ` +
        `Do not use git add or git commit there.`,
    );
  }
  if (notes.length === 0) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n") },
    }) + "\n",
  );
}

const NO_ACTOR =
  "no active actor. Set QUILT_ACTOR=<id>. Your id is the one the Quilt hook reported after your first " +
  "command or edit here; `quilt status` lists every id with work (or run `quilt start --actor <id>`).";

/** Initialize Quilt's .quilt/ store. Returns false if it already existed. */
function doInit(root: string): boolean {
  const store = new Store(root);
  if (store.initialized) return false;
  store.ensureDirs();
  const config: Config = { version: 1, createdAt: nowIso() };
  store.writeConfig(config);
  store.writeObserved({ files: {} });
  store.writeOwnership({ files: {}, conflicts: {} });
  store.appendLedger({ ts: nowIso(), type: "repo.initialized", repoRoot: root });
  registerRepo(root);
  return true;
}

/** Print one setup step (create/update/skip) for `quilt setup`. */
function printSetupStep(step: SetupStep, dryRun: boolean): void {
  if (step.action === "skip") {
    process.stdout.write(pc.dim(`  • ${step.file}: ${step.detail}\n`));
    return;
  }
  const verb = dryRun ? pc.cyan("  would ") : pc.green("  ✓ ");
  process.stdout.write(verb + `${step.action} ${step.file} — ${step.detail}\n`);
}

/**
 * Apply setup steps and attribute Quilt's own writes to `quilt-setup`, so the
 * first `quilt status` a user ever sees doesn't flag Quilt's own files as
 * suspicious unattributed changes. Attribution is skipped when `root` has no
 * initialized store (e.g. a workspace root outside any repo — those files are
 * invisible to git and need no attribution). Returns the steps written.
 */
function applySetupAttributed(root: string, steps: SetupStep[]): SetupStep[] {
  const prior = new Map<string, string | null>();
  for (const s of steps) {
    if (s.action === "skip" || s.content === undefined) continue;
    prior.set(s.file, existsSync(s.path) ? readFileSync(s.path, "utf8") : null);
  }
  const written = applySetup(steps);
  if (written.length > 0) {
    const store = new Store(root);
    if (store.initialized) {
      if (!store.findActor("quilt-setup")) {
        store.upsertActor({ id: "quilt-setup", type: "bot", displayName: "quilt-setup", createdAt: nowIso() });
      }
      const rootPrefix = resolve(root) + sep;
      for (const s of written) {
        // User-global files (Codex's ~/.codex/hooks.json) live outside git's
        // view of this repo — nothing to attribute.
        if (!resolve(s.path).startsWith(rootPrefix)) continue;
        const before = prior.get(s.file) ?? null;
        recordAuthorship(store, {
          actor: "quilt-setup",
          path: s.file,
          oldText: before ?? "",
          newText: s.content!,
          whole: before === null,
          intent: "quilt setup wiring",
        });
      }
    }
  }
  return written;
}

/**
 * Printed when setup introduced files git has never seen. Quilt's default advice
 * is still to COMMIT the wiring — that is how a fleet shares it — but the files
 * land at the repo root and the next `git add -A` takes them whether or not the
 * user meant it. On a repo `gh` reports as public, that lands agent instructions
 * and local MCP config in public view, so name the stakes and name the way out.
 * Silent either way is the one option that isn't defensible.
 */
function printExposureNotice(labels: string[], visibility: RepoVisibility): void {
  if (labels.length === 0) return;
  const lead =
    visibility === "public"
      ? pc.yellow("⚠ ") + "This repo is PUBLIC. These Quilt setup files are not tracked by git yet:\n"
      : pc.cyan("→ ") + "These Quilt setup files are not tracked by git yet:\n";
  process.stdout.write(
    "\n" +
      lead +
      labels.map((l) => "    " + l + "\n").join("") +
      pc.dim("  Commit them to share the wiring with every checkout and teammate (Quilt's\n") +
      pc.dim("  default, and what a fleet needs), or keep them local with:\n") +
      pc.dim("    quilt setup --gitignore\n"),
  );
}

function printTrackedConfigNotice(labels: string[], dryRun: boolean): void {
  if (labels.length === 0) return;
  const state = dryRun ? "would update" : "updated";
  process.stdout.write(
    "\n" +
      pc.yellow("⚠ ") +
      `Git cannot ignore tracked files. Setup ${state}:\n` +
      labels.map((l) => "    " + l + "\n").join("") +
      pc.dim("  These files remain part of the repository. Review their changes with git diff.\n"),
  );
}

/**
 * The exposure/opt-out decision for ONE repo, shared by the single-repo and
 * workspace paths: fold in a .gitignore step when the user asked for one, and
 * otherwise report what git would newly pick up. Returns the labels to warn
 * about (empty when --gitignore handled them), prefixed for workspace output.
 */
interface GitignoreChoice {
  exposed: string[];
  tracked: string[];
}

function applyGitignoreChoice(root: string, steps: SetupStep[], gitignore: boolean, prefix = ""): GitignoreChoice {
  const exposed = newToGit(root, steps);
  if (!gitignore) return { exposed: exposed.map((s) => prefix + s.file), tracked: [] };
  const rootPrefix = resolve(root) + sep;
  const tracked = steps
    .filter((s) => s.content !== undefined && resolve(s.path).startsWith(rootPrefix) && pathIsTracked(root, s.file))
    .map((s) => prefix + s.file);
  const step = planGitignore(root, exposed);
  if (step) steps.push(step);
  return { exposed: [], tracked };
}

/** Printed when setup just WROTE the Codex hooks: Codex skips new hooks until
 * a one-time interactive approval, and silence here would recreate the exact
 * wired-but-not-working trap this release removes elsewhere. */
function printCodexTrustNote(steps: SetupStep[]): void {
  if (!steps.some((s) => s.file.includes(".codex") && s.action !== "skip")) return;
  process.stdout.write(
    "\n" +
      pc.yellow("⚠ ") +
      "Codex trust: Codex skips newly added hooks until you approve them once in an\n" +
      "  interactive Codex session (it will prompt on your next `codex`). Until then\n" +
      "  Codex edits are not captured. Claude Code capture works immediately.\n",
  );
}

/** The workspace-root wiring plan: capture hooks + coordination snippet at the
 * directory sessions START in. No .mcp.json here — the MCP server is
 * repo-bound and is wired inside each child repo instead. */
function planWorkspaceRoot(wsRoot: string): SetupStep[] {
  const steps: SetupStep[] = [];
  const settingsPath = join(wsRoot, ".claude", "settings.json");
  const settingsExisting = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : null;
  const hooks = mergeHookSettings(settingsExisting);
  if (hooks.error) {
    steps.push({ file: ".claude/settings.json", action: "skip", detail: `left untouched (${hooks.error}) — add the quilt hooks by hand`, path: settingsPath });
  } else if (!hooks.changed) {
    steps.push({ file: ".claude/settings.json", action: "skip", detail: "capture hooks already present", path: settingsPath });
  } else {
    steps.push({
      file: ".claude/settings.json",
      action: settingsExisting !== null ? "update" : "create",
      detail: "add the capture hooks and raw-git guard (loads for sessions started here)",
      content: hooks.content,
      path: settingsPath,
    });
  }
  const mdPath = join(wsRoot, "CLAUDE.md");
  const mdExisting = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : null;
  const md = appendCoordination(mdExisting);
  if (!md.changed) {
    steps.push({ file: "CLAUDE.md", action: "skip", detail: "coordination snippet already present", path: mdPath });
  } else {
    steps.push({
      file: "CLAUDE.md",
      action: mdExisting !== null ? "update" : "create",
      detail: mdExisting !== null ? "add the coordination snippet" : "create with the coordination snippet",
      content: md.content,
      path: mdPath,
    });
  }
  return steps;
}

const USER_HOOKS_HINT =
  "\nThe hooks load only for sessions started in this folder. To load them for sessions\n" +
  "started anywhere: quilt setup --global\n";

/** Offer only to Claude Code users who do not have the user-level hooks. */
function userHooksOffered(): boolean {
  return existsSync(claudeDir()) && !userHooksWired() && planUserSetup().wired !== false;
}

/**
 * Project hooks load only for sessions started in that project, so setup offers
 * the user-level hooks too. It asks once per machine and only at a terminal;
 * anywhere else it prints the command and leaves the user settings alone.
 */
async function offerUserHooks(): Promise<void> {
  if (!userHooksOffered()) return;
  const declined = join(configDir(), "global-hooks-declined");
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI || existsSync(declined)) {
    process.stdout.write(pc.dim(USER_HOOKS_HINT));
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    rl.once("close", () => done("n")); // Ctrl-D is not consent
    rl.question(
      `\nLoad these hooks for Claude Code sessions started in any folder?\n` +
        pc.dim(`  Adds them to ${userSettingsPath()}. They do nothing in repos without Quilt.\n`) +
        "[Y/n] ",
      done,
    );
  });
  rl.close();
  if (/^(y(es)?)?$/i.test(answer.trim())) {
    const step = planUserSetup();
    applySetup([step]);
    printSetupStep(step, false);
    return;
  }
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(declined, "");
  process.stdout.write(pc.dim("  Skipped. Add them any time: quilt setup --global\n"));
}

/**
 * `quilt setup` from a directory that isn't a repo but CONTAINS repos: treat it
 * as a workspace. Sessions started here load hooks/instructions from HERE, and
 * the hooks attribute each edit to the repo its file lives in — so the root
 * gets hooks + snippet, and every child repo gets the full per-repo wiring.
 *
 * The workspace root itself is outside any repo, so its files are invisible to
 * git and can't be exposed by it. Each CHILD repo can, and is judged on its own.
 * The public/private probe is skipped here: it costs a `gh` call per repo, and a
 * 50-repo workspace would pay it 50 times. The notice still names every exposed
 * file and the way out.
 */
async function workspaceSetup(wsRoot: string, children: string[], dryRun: boolean, gitignore: boolean): Promise<void> {
  process.stdout.write(
    pc.dim(`Not a git repo, but ${children.length} ${children.length === 1 ? "repo lives" : "repos live"} inside — wiring this directory as a workspace.\n`) +
      pc.dim("Sessions started here are captured into whichever repo each edit belongs to.\n\n"),
  );

  process.stdout.write(pc.bold("workspace root") + "\n");
  const rootSteps = planWorkspaceRoot(wsRoot);
  if (!dryRun) applySetupAttributed(wsRoot, rootSteps);
  for (const s of rootSteps) printSetupStep(s, dryRun);
  const written: SetupStep[] = [];

  const exposed: string[] = [];
  const tracked: string[] = [];

  for (const child of children) {
    const childRoot = join(wsRoot, child);
    process.stdout.write("\n" + pc.bold(child + "/") + "\n");
    const initNeeded = !new Store(childRoot).initialized;
    if (dryRun) {
      if (initNeeded) process.stdout.write(pc.cyan("  would ") + "initialize Quilt (.quilt/)\n");
      const planned = planSetup(childRoot);
      const choice = applyGitignoreChoice(childRoot, planned, gitignore, child + "/");
      exposed.push(...choice.exposed);
      tracked.push(...choice.tracked);
      for (const s of planned) printSetupStep(s, true);
      const prePlanned = installPreCommitHook(childRoot, true);
      const prePath = join(hooksDirFor(childRoot), "pre-commit");
      printSetupStep({ file: relative(childRoot, prePath), action: prePlanned.action, detail: prePlanned.detail, path: prePath }, true);
      continue;
    }
    if (initNeeded) {
      doInit(childRoot);
      process.stdout.write(pc.green("  ✓ ") + "initialized Quilt (.quilt/)\n");
    }
    const childSteps = planSetup(childRoot);
    const choice = applyGitignoreChoice(childRoot, childSteps, gitignore, child + "/");
    exposed.push(...choice.exposed);
    tracked.push(...choice.tracked);
    applySetupAttributed(childRoot, childSteps);
    for (const s of childSteps) printSetupStep(s, false);
    const preDone = installPreCommitHook(childRoot, false);
    const preDonePath = join(hooksDirFor(childRoot), "pre-commit");
    printSetupStep({ file: relative(childRoot, preDonePath), action: preDone.action, detail: preDone.detail, path: preDonePath }, false);
    written.push(...childSteps);
  }

  if (dryRun) {
    printExposureNotice(exposed, null);
    printTrackedConfigNotice(tracked, true);
    process.stdout.write("\n" + pc.dim("Run `quilt setup` to apply.\n"));
    return;
  }

  printExposureNotice(exposed, null);
  printTrackedConfigNotice(tracked, false);

  process.stdout.write(
    "\n" +
      pc.green("✓ ") +
      "Workspace wired. Start sessions here (or in any repo) — edits are captured\n" +
      "  by the hooks automatically, per repo. Claude hooks enforce claims;\n" +
      "  Codex uses claim-aware MCP edit tools for prevention.\n" +
      pc.dim("  Run quilt commands (status, fleet, commit --mine) inside a repo.\n") +
      pc.dim("  Note: the optional MCP claim tools load per repo, so sessions started at\n") +
      pc.dim("  the workspace root won't have them — the hooks and CLI carry everything.\n"),
  );

  printCodexTrustNote(written);

  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["quilt"], { stdio: "ignore" });
  if (probe.status !== 0) {
    process.stdout.write(
      "\n" + pc.yellow("⚠ ") + "`quilt` is not on your PATH — the hooks this setup wired invoke plain\n" +
        "  `quilt` and will silently do nothing until it resolves.\n" +
        pc.dim("  Install globally: npm install -g @quilt-dev/cli\n"),
    );
  }
  const latest = await latestVersionOrNull();
  if (latest && versionStanding(VERSION, latest) !== "current") {
    process.stdout.write(
      "\n" + pc.yellow("⚠ ") + `quilt ${VERSION} is behind the latest release (${latest}).\n` +
        pc.dim(`  Update: quilt update   (or: ${NPM_UPDATE_COMMAND})\n`),
    );
  }
  await offerUserHooks();
}

/** Print active advisory claims below a status view. When `forActor` is set,
 * annotate that actor's own claims with how many agents are queued behind them
 * — so a holder sees the pressure and commits promptly instead of releasing
 * blind. */
function printClaims(store: Store, forActor?: string | null): void {
  const now = Date.now();
  const claims = listClaims(store, now);
  if (claims.length === 0) return;
  process.stdout.write(pc.dim(pc.bold("  Claimed (reserved for editing):\n")));
  for (const c of claims) {
    let tail = pc.dim(c.actor);
    if (forActor && c.actor === forActor) {
      const behind = waitersBehind(store, c, now);
      if (behind.length) {
        tail += pc.yellow(`  ← ${behind.length} waiting (${behind.join(", ")}) — commit to hand off`);
      }
    }
    process.stdout.write(`    ${claimLabel(c)}   ${tail}${c.viaQueue ? pc.dim("  (from queue)") : ""}\n`);
  }
  process.stdout.write("\n");
}

/** Surface any claims auto-granted off the queue for `actorId` since it last
 * looked, and mark them announced (shout exactly once). Used by both `status`
 * and `claim`, so an agent discovers its grant on either natural check-back —
 * not only via status. Returns the grant labels (for JSON callers). */
function surfaceGrants(store: Store, actorId: string | null): string[] {
  if (!actorId) return [];
  const grants = pendingGrants(store, actorId, Date.now());
  if (grants.length === 0) return [];
  process.stdout.write(pc.green(pc.bold("  ✓ Granted while you waited:\n")));
  for (const c of grants) {
    process.stdout.write(`    ${claimLabel(c)}${c.intent ? pc.dim(`  (${c.intent})`) : ""}\n`);
  }
  process.stdout.write(pc.dim("    it's yours now — re-read the file and layer your change on top.\n\n"));
  markGrantsNotified(store, actorId, Date.now(), grants);
  return grants.map((c) => claimLabel(c));
}

/** Print any preserved (clobbered) work below a status view. */
function printClobbers(store: Store): void {
  const open = store.readClobbers().clobbers.filter((c) => !c.restored);
  if (open.length === 0) return;
  process.stdout.write(pc.red(pc.bold("  Overwrite preserved (work saved):\n")));
  for (const c of open) {
    process.stdout.write(
      `    ${c.path}   ${pc.dim(`${c.byActor} overwrote ${c.victimActor}`)}\n`,
    );
  }
  process.stdout.write(pc.dim("    recover with: quilt restore <path>\n\n"));
}

/** Normalize commit/preview path args to a repo-relative allow-list, or
 * undefined when none were given (commit all your owned files). Entries name a
 * file or a directory prefix. `.`/the repo root means "everything" (""). A path
 * that escapes the repo is a hard error — silently dropping it would shrink
 * the commit with no signal. */
function onlyPathsFrom(store: Store, paths: string[] | undefined): Set<string> | undefined {
  if (!paths || paths.length === 0) return undefined;
  const set = new Set<string>();
  for (const p of paths) {
    if (p === "." || resolve(store.paths.repoRoot, p) === resolve(store.paths.repoRoot)) {
      set.add("");
      continue;
    }
    const rel = repoRelative(store.paths.repoRoot, p);
    if (rel === null) fail(`path "${p}" is outside this repository`);
    set.add(rel!);
  }
  return set;
}

/** The ownership predicates every `selectOwned` caller must pass — claim and
 * capture signals plus the contested-tree flag. One builder so no command
 * forgets a predicate (a missing predicate reads as "not owned" and wrongly
 * skips a claimed or captured new file). */
function ownershipSignals(store: Store, actorId: string) {
  const now = Date.now();
  return {
    pathClaimedByOther: pathsClaimedByOthers(store, actorId, now),
    pathClaimedBySelf: pathsClaimedBySelf(store, actorId, now),
    pathClaimedBySelfAny: pathsClaimedBySelfAny(store, actorId, now),
    pathCapturedBySelf: capturedBySelf(store, actorId),
    othersActive: othersHoldLiveClaims(store, actorId, now),
  };
}

/** A checkout-global current-session pointer is safe for a solo tree, but in a
 * fleet it can name whichever actor ran `start` last. Refuse actor-sensitive
 * mutation before reconcile can assign uncaptured work to the wrong identity. */
function requireUnambiguousMutation(store: Store, ctx: ActiveContext): void {
  if (ctx.source !== "current-pointer" || !ctx.actorId) return;
  const dirty = new Set(changedPaths(store.paths.repoRoot));
  const actors = new Set<string>();
  for (const f of Object.values(store.readOwnership().files)) {
    for (const owner of [...Object.values(f.added), ...Object.values(f.removed)]) actors.add(owner);
  }
  for (const ev of readAuthorship(store)) if (dirty.has(ev.path)) actors.add(ev.actor);
  actors.delete(ctx.actorId);
  if (actors.size === 0) return;
  fail(
    `ambiguous actor in a shared checkout: current pointer says ${ctx.actorId}, ` +
      `but dirty work is attributed to ${[...actors].sort().join(", ")}. ` +
      `Re-run with --as <actor>, QUILT_ACTOR=<actor>, or QUILT_SESSION=<session>.`,
  );
}

const program = new Command();
program
  .name("quilt")
  .description("Actor-owned patches for Git. Same repo. Many agents. Clean commits.")
  .version(VERSION)
  // A uniform identity flag for every command — the ergonomic alternative to
  // prefixing `QUILT_ACTOR=<id>` on each call (which is easy to forget, and a
  // forgotten prefix misattributes silently). Named `--as` (not `--actor`) so
  // it never collides with `start --actor`. It just seeds the same env the rest
  // of the resolution already reads, so it composes with sessions and hooks
  // unchanged. An explicit env var still wins if both are set.
  .option("--as <id>", "act as this actor for this command (sets QUILT_ACTOR; an explicit QUILT_ACTOR env var wins)")
  .hook("preAction", (thisCommand, actionCommand) => {
    const as = thisCommand.opts().as as string | undefined;
    if (as && !process.env.QUILT_ACTOR) process.env.QUILT_ACTOR = as;
    // Daily heartbeat rides on ordinary command entries only. Every hook-*
    // command is the hot per-edit path and must stay fast, offline, and
    // uninstrumented. Setup sends its own heartbeat after printing the
    // disclosure: on a fresh install the first send must not precede the
    // first time the user could have read what is sent.
    const name = actionCommand.name();
    if (name.startsWith("hook-")) return;
    registerRepo(process.cwd());
    if (name !== "setup") maybeSendHeartbeat();
    // The everyday staleness nudge rides the same entries, once a day, on
    // stderr so stdout stays parseable. setup/doctor/update print their own
    // richer check; the MCP server owns its stdio for the protocol.
    if (!process.env.QUILT_NO_UPDATE_CHECK && !["setup", "doctor", "update", "mcp"].includes(name)) {
      const line = everydayNudge(VERSION);
      if (line) process.stderr.write(pc.yellow("⚠ ") + line + "\n");
    }
  });

program
  .command("init")
  .description("Initialize Quilt in this repository")
  .action(() => {
    const root = findRepo();
    const created = doInit(root);
    if (!created) {
      process.stdout.write(pc.dim("Quilt already initialized at .quilt/\n"));
    } else {
      process.stdout.write(
        pc.green("✓ ") + "Quilt initialized.\n" +
          pc.dim("  Next: quilt setup (wires your agents in — identity is automatic)\n"),
      );
    }
    // If this looks like an agent-orchestrated repo, point at one-step wiring.
    const d = detect(root);
    if (d.orchestrator && !(d.quiltWired && d.coordinationPresent)) {
      process.stdout.write(
        "\n" +
          pc.cyan("→ ") +
          `${d.orchestrator} detected. Wire the fleet up with ` +
          pc.bold("quilt setup") +
          pc.dim(" (adds the shared MCP server + coordination snippet).\n"),
      );
    }
  });

program
  .command("config")
  .description("Read or set repository Quilt configuration")
  .argument("<key>", "configuration key (author.email)")
  .argument("[value]", "new value; omit to read")
  .action((key: string, value?: string) => {
    const store = requireStore();
    if (key !== "author.email") fail(`unknown config key: ${key}`);
    const config = store.readConfig()!;
    if (value === undefined) {
      process.stdout.write((config.defaultAuthorEmail ?? "") + "\n");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail(`invalid email: ${value}`);
    store.writeConfig({ ...config, defaultAuthorEmail: value });
    process.stdout.write(pc.green("✓ ") + `Default author email set to ${value}.\n`);
  });

program
  .command("setup")
  .description("Wire Quilt into this repo's agent orchestrator (.mcp.json + CLAUDE.md + capture hooks)")
  .option("--dry-run", "show what would change without writing")
  .option("--gitignore", "gitignore newly untracked config files; existing tracked config stays tracked")
  .option("--global", "add the hooks to your Claude Code user settings, so sessions started in any folder load them")
  .action(async (opts) => {
    const dryRun = Boolean(opts.dryRun);
    if (opts.global) {
      const step = planUserSetup();
      if (!dryRun) applySetup([step]);
      printSetupStep(step, dryRun);
      if (step.wired === false) process.exitCode = 1;
      else if (!dryRun) {
        process.stdout.write(
          pc.dim("  The hooks do nothing outside repos where Quilt is initialized.\n") +
            pc.dim("  Run `quilt setup` once in each repo you want coordinated.\n"),
        );
      }
      return;
    }
    const gitignore = Boolean(opts.gitignore);
    // Workspace shape: not a repo, but repos inside. Sessions start HERE (this
    // is where their hooks and instructions load from), so wire here + each
    // child, instead of refusing and sending the user one level down.
    const cwd = process.cwd();
    if (!repoRoot(cwd)) {
      const children = childGitRepos(cwd, 50);
      if (children.length > 0) {
        await workspaceSetup(cwd, children, dryRun, gitignore);
        return;
      }
    }
    const root = findRepo();
    const store = new Store(root);

    const initNeeded = !store.initialized;
    if (initNeeded && !dryRun) doInit(root);

    const d = detect(root);
    const steps = planSetup(root);
    // Which of these files git has never seen. Writing a file doesn't track it,
    // so this set is the same before and after apply — --dry-run can report it.
    const stepCount = steps.length;
    const gitChoice = applyGitignoreChoice(root, steps, gitignore);
    const exposed = gitChoice.exposed;
    if (gitignore && steps.length === stepCount && gitChoice.tracked.length === 0) {
      process.stdout.write(pc.dim("Nothing to ignore — git already tracks or ignores the wired files.\n"));
    }
    // The pre-commit guard lives in .git/hooks — invisible to git, so it is
    // planned outside the exposure/gitignore accounting above.
    const preCommitPlanned = installPreCommitHook(root, true);
    const preCommitHookPath = join(hooksDirFor(root), "pre-commit");
    const preCommitStep = (r: { action: SetupStep["action"]; detail: string }): SetupStep => ({
      file: relative(root, preCommitHookPath),
      action: r.action,
      detail: r.detail,
      path: preCommitHookPath,
    });
    const willChange = steps.some((s) => s.action !== "skip") || preCommitPlanned.action !== "skip";

    if (d.orchestrator) {
      process.stdout.write(pc.dim(`Detected ${d.orchestrator}.\n`));
    } else {
      process.stdout.write(
        pc.dim("No orchestrator config detected — wiring up for Claude Code (.mcp.json + CLAUDE.md + hooks).\n"),
      );
    }

    if (dryRun) {
      if (initNeeded) {
        process.stdout.write(pc.cyan("  would ") + "initialize Quilt (.quilt/)\n");
      }
      for (const s of steps) printSetupStep(s, true);
      printSetupStep(preCommitStep(preCommitPlanned), true);
      if (userHooksOffered()) process.stdout.write(pc.dim(USER_HOOKS_HINT));
      if (exposed.length > 0) printExposureNotice(exposed, repoVisibility(root));
      printTrackedConfigNotice(gitChoice.tracked, true);
      process.stdout.write(
        "\n" + pc.dim(willChange || initNeeded ? "Run `quilt setup` to apply.\n" : "Already wired — nothing to do.\n"),
      );
      return;
    }

    const written = applySetupAttributed(root, steps);
    if (initNeeded) process.stdout.write(pc.green("✓ ") + "initialized Quilt (.quilt/)\n");
    for (const s of steps) printSetupStep(s, false);
    const preCommitDone = installPreCommitHook(root, false);
    printSetupStep(preCommitStep(preCommitDone), false);
    printTrackedConfigNotice(gitChoice.tracked, false);

    if (written.length === 0 && !initNeeded && preCommitDone.action === "skip") {
      process.stdout.write("\n" + pc.green("✓ ") + "Already wired up. Your fleet is ready.\n");
    } else {
      process.stdout.write(
        "\n" +
          pc.green("✓ ") +
          "Quilt is wired in. Edits are captured by the hooks automatically.\n" +
          pc.dim("  Claude hooks enforce claims; Codex uses claim-aware MCP edit tools\n") +
          pc.dim("  for prevention.\n") +
          pc.dim("  Agents are named automatically (per session/connection). Set QUILT_ACTOR\n") +
          pc.dim("  on an agent's process for a stable id that persists across sessions.\n") +
          (gitignore
            ? pc.dim("  --gitignore keeps newly untracked config out of git; existing tracked\n") +
              pc.dim("  config stays tracked. Each checkout runs setup for local-only wiring.\n")
            : pc.dim("  Commit the generated config files so every checkout and teammate shares\n") +
              pc.dim("  the wiring (.quilt/ stays local and is already ignored).\n")) +
          pc.dim("  Run `quilt doctor` to confirm capture is flowing.\n") +
          pc.dim("  Docs: https://github.com/wkoverfield/quilt/blob/main/docs/orchestrators.md\n"),
      );
    }

    // The wall the first external fleet hit: Claude Code loads .mcp.json
    // servers only after a restart + per-project approval, and nothing in
    // Quilt's output ever said so — workers saw no quilt tools and concluded
    // Quilt was broken, while the hooks were protecting every edit underneath.
    // Make the restart a stated non-event, not a silent trap.
    process.stdout.write(
      "\n" +
        pc.cyan("→ ") +
        "Capture is already live and needs nothing else. Claude hooks enforce claims.\n" +
        "  Codex hooks are capture-only; use Quilt's MCP edit tools for prevention.\n" +
        "  The optional MCP claim tools appear once Claude Code restarts and approves\n" +
        "  the server (/mcp shows it). Any agent can still use the CLI to inspect and\n" +
        "  commit its own captured lines with quilt commit --mine.\n",
    );

    if (exposed.length > 0) printExposureNotice(exposed, repoVisibility(root));

    // The generated config invokes plain `quilt` — if that doesn't resolve on
    // PATH (local/npx install), hooks and the MCP server would fail silently
    // (hooks fail open by design). Say so now instead of leaving `quilt doctor`
    // to notice zero captures later.
    printCodexTrustNote(steps);

    const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["quilt"], { stdio: "ignore" });
    if (probe.status !== 0) {
      process.stdout.write(
        "\n" +
          pc.yellow("⚠ ") +
          "`quilt` is not on your PATH — the hooks and MCP server this setup wired\n" +
          "  invoke plain `quilt` and will silently do nothing until it resolves.\n" +
          pc.dim("  Install globally: npm install -g @quilt-dev/cli\n"),
      );
    }

    // Staleness nudge: the first external user was five versions behind and
    // nothing ever told him. Cached daily, bounded, and fail-silent — offline
    // setup stays exactly as fast and quiet as before.
    const latest = await latestVersionOrNull();
    if (latest && versionStanding(VERSION, latest) !== "current") {
      process.stdout.write(
        "\n" +
          pc.yellow("⚠ ") +
          `quilt ${VERSION} is behind the latest release (${latest}).\n` +
          pc.dim(`  Update: quilt update   (or: ${NPM_UPDATE_COMMAND})\n`),
      );
    }

    await offerUserHooks();

    // Heartbeat disclosure prints unconditionally (TTY or not): default-on
    // telemetry that never announces itself is not disclosed telemetry.
    process.stdout.write(
      "\nTelemetry: a daily anonymous heartbeat (quilt version, OS, random id) is " +
        (heartbeatEnabled() ? "on" : pc.dim("off")) + ".\n" +
        pc.dim("  Everything else is opt-in. Turn it all off: quilt telemetry off\n"),
    );
    maybeSendHeartbeat();
    // The one-time command-events opt-in question (TTY only, never asked
    // twice, never in CI).
    const consented = await maybePromptForTelemetry();
    if (consented !== null) {
      process.stdout.write(
        pc.dim(
          consented
            ? "  Thanks. Anonymous counts only; opt out any time: quilt telemetry off\n"
            : "  Command events stay off. Opt in any time: quilt telemetry on\n",
        ),
      );
    }
    recordEvent("quilt_setup_completed", {
      orchestrator: d.orchestrator ?? "none",
      already_wired: written.length === 0 && !initNeeded,
    });
  });

program
  .command("start")
  .description("Start a session for an actor in this checkout (optional — agents are auto-named; QUILT_ACTOR also works)")
  .option("--actor <id>", "actor id, e.g. wilson")
  .option("--type <type>", "actor type: human | agent | bot", "human")
  .option("--name <displayName>", "human-readable display name")
  .option("--email <email>", "email used as the git author for this actor")
  .action((opts) => {
    if (!opts.actor) {
      fail(
        "start needs an identity: quilt start --actor <id>\n" +
          "  example: quilt start --actor wilson\n" +
          "  (you usually don't need this — agents are auto-named per session, and\n" +
          "   QUILT_ACTOR=<id> on any command works without a session)",
      );
    }
    const store = requireStore();
    const root = store.paths.repoRoot;
    const type = opts.type as ActorType;
    if (!["human", "agent", "bot"].includes(type)) {
      fail(`invalid --type "${type}". Use human, agent, or bot.`);
    }
    const displayName: string =
      opts.name ?? opts.actor.split("/").pop() ?? opts.actor;
    const actor: Actor = {
      id: opts.actor,
      type,
      displayName,
      email: opts.email,
      createdAt: nowIso(),
    };
    store.upsertActor(actor);

    const session: Session = {
      id: `sess_${randomUUID().slice(0, 12)}`,
      actorId: actor.id,
      actorType: type,
      repoRoot: root,
      baseSha: headSha(root),
      startedAt: nowIso(),
      status: "active",
    };
    store.writeSession(session);
    store.writeCurrentSessionId(session.id);
    // Seed the observed snapshot to the current tree so any pre-existing dirty
    // changes stay unattributed (unclaimed), not silently claimed by this actor.
    reconcile(store, null);
    store.appendLedger({
      ts: nowIso(),
      type: "session.started",
      actorId: actor.id,
      sessionId: session.id,
      baseSha: session.baseSha,
    });
    process.stdout.write(
      pc.green("✓ ") +
        `Session started for ${pc.bold(actor.id)} (${type}).\n` +
        pc.dim(`  session: ${session.id}\n  base:    ${shortHead(root)}\n`),
    );
    recordEvent("quilt_session_started", { actor_type: type });
  });

program
  .command("status")
  .description("Show who owns which working-tree changes")
  .option("--json", "emit stable JSON for agents")
  .action((opts) => {
    const store = requireStore();
    const ctx = activeContext(store);
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const warnings = ctx.actorId
      ? dependencyWarnings(store, ctx.actorId, Date.now())
      : [];
    // Async claims: surface anything auto-granted off the queue since this
    // actor last looked, then mark it announced so it shouts exactly once.
    if (opts.json) {
      const grants = ctx.actorId ? pendingGrants(store, ctx.actorId, Date.now()) : [];
      process.stdout.write(
        JSON.stringify(
          {
            ...statusJson(model, headSha(store.paths.repoRoot)),
            dependencyWarnings: warnings,
            grantedWhileWaiting: grants.map((c) => claimLabel(c)),
          },
          null,
          2,
        ) + "\n",
      );
      if (ctx.actorId && grants.length) markGrantsNotified(store, ctx.actorId, Date.now(), grants);
      return;
    }
    surfaceGrants(store, ctx.actorId);
    process.stdout.write(renderStatus(model, shortHead(store.paths.repoRoot)));
    if (watcherRunning(store)) {
      process.stdout.write(pc.dim("  watching: live (quilt watch)\n\n"));
    }
    printClaims(store, ctx.actorId);
    if (warnings.length) {
      process.stdout.write(pc.yellow(pc.bold("  Dependency heads-up:\n")));
      for (const w of warnings) {
        process.stdout.write("    " + pc.yellow("⚠ ") + formatWarning(w) + "\n");
      }
      process.stdout.write("\n");
    }
    printClobbers(store);
  });

program
  .command("undo")
  .description("Back out one actor's uncommitted changes from the working tree, keeping everyone else's")
  .argument("<actor>", "the actor whose uncommitted changes to revert")
  .option("--dry-run", "show what would be reverted without changing any files")
  .action((actor: string, opts: { dryRun?: boolean }) => {
    const store = requireStore();
    const ctx = activeContext(store);
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const plan = planUndo(model, store.readOwnership(), actor);

    if (plan.files.length === 0 && plan.skippedBinary.length === 0) {
      process.stdout.write(pc.dim(`No attributed uncommitted changes owned by ${actor}.\n`));
      return;
    }
    if (opts.dryRun) {
      process.stdout.write(
        pc.bold(`Would back out ${plan.totalReverted} line-change(s) by ${actor}:\n`),
      );
      for (const f of plan.files) {
        const what = f.text === null ? "delete" : `${f.reverted} line${f.reverted === 1 ? "" : "s"}`;
        process.stdout.write(`    ${f.path}   ${pc.dim(`(${what})`)}\n`);
      }
      for (const p of plan.skippedBinary) {
        process.stdout.write(pc.dim(`    ${p}   (binary — can't line-revert)\n`));
      }
      return;
    }

    const repoRoot = store.paths.repoRoot;
    for (const f of plan.files) {
      const abs = resolve(repoRoot, f.path);
      if (f.text === null) {
        rmSync(abs, { force: true });
      } else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, f.text);
      }
    }
    // Absorb the undo so the next reconcile doesn't re-attribute it, and drop the
    // actor's now-gone ownership. Other actors' entries are left intact.
    store.withLock(() => {
      const obs = store.readObserved();
      const own = store.readOwnership();
      for (const f of plan.files) {
        obs.files[f.path] = f.text;
        const fo = own.files[f.path];
        if (fo) {
          for (const k of Object.keys(fo.added)) if (fo.added[k] === actor) delete fo.added[k];
          for (const k of Object.keys(fo.removed)) if (fo.removed[k] === actor) delete fo.removed[k];
        }
      }
      store.writeObserved(obs);
      store.writeOwnership(own);
    });
    process.stdout.write(
      pc.green("✓ ") +
        `Backed out ${plan.totalReverted} line-change(s) by ${actor} across ${plan.files.length} file(s). ` +
        "Other actors' work is untouched.\n",
    );
    for (const p of plan.skippedBinary) {
      process.stdout.write(pc.dim(`  skipped binary (can't line-revert): ${p}\n`));
    }
  });

program
  .command("fleet")
  .description("Mission control: a live view of the fleet — who's working, claims, conflicts")
  .option("--json", "emit the fleet view as JSON")
  .option("--watch", "refresh the view live until Ctrl-C")
  .action((opts: { json?: boolean; watch?: boolean }) => {
    const store = requireStore();
    const headLabel = shortHead(store.paths.repoRoot);
    if (opts.json) {
      process.stdout.write(JSON.stringify(fleetSnapshot(store, Date.now()), null, 2) + "\n");
      return;
    }
    const draw = () => {
      const view = renderFleet(fleetSnapshot(store, Date.now()), headLabel);
      if (opts.watch) process.stdout.write("\x1b[2J\x1b[H"); // clear + home
      process.stdout.write(view);
    };
    draw();
    if (!opts.watch) return;
    process.stdout.write(pc.dim("  (live — Ctrl-C to stop)\n"));
    const timer = setInterval(draw, 1000);
    const stop = () => {
      clearInterval(timer);
      process.stdout.write("\n");
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

program
  .command("ui")
  .description("Open the fleet dashboard in your browser — live who-wrote-what, claims, and the needs-you queue")
  .option("--port <port>", "port to listen on", String(DEFAULT_UI_PORT))
  .option("--no-open", "print the URL without opening a browser")
  .action(async (opts: { port: string; open: boolean }) => {
    const store = requireStore();
    const preferred = Number.parseInt(opts.port, 10);
    if (!Number.isInteger(preferred) || preferred < 0 || preferred > 65535) {
      fail(`invalid port: ${opts.port}`);
    }
    const { port, url } = await startUiServer(store, preferred);
    if (port !== preferred && preferred !== 0) {
      process.stdout.write(pc.dim(`  port ${preferred} was taken — using ${port}\n`));
    }
    process.stdout.write(
      pc.bold("Quilt") + pc.dim(" · ui") + `   ${url}\n` +
        pc.dim("  local-only (127.0.0.1) · read-only view of .quilt/ · Ctrl-C to stop\n"),
    );
    if (opts.open) openInBrowser(url);
    // Keep the process alive until the user stops it; the server holds the loop.
    const stop = () => {
      process.stdout.write("\n");
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

program
  .command("mine")
  .description("Summarize the changes you own")
  .option("--json", "emit stable JSON for agents")
  .action((opts) => {
    const store = requireStore();
    const ctx = activeContext(store);
    if (!ctx.actorId) fail(NO_ACTOR);
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const selection = selectOwned(model, store.paths.repoRoot, store.readOwnership(), ownershipSignals(store, ctx.actorId));
    if (opts.json) {
      process.stdout.write(JSON.stringify(mineJson(selection, false), null, 2) + "\n");
      return;
    }
    if (selection.files.length === 0) {
      process.stdout.write(pc.dim("You don't own any uncommitted changes.\n"));
      return;
    }
    process.stdout.write(pc.bold(`\n  Your changes (${ctx.actorId}):\n\n`));
    for (const f of selection.files) {
      process.stdout.write(
        `    ${f.path}   ${pc.green("+" + f.addedLines)} ${pc.red("-" + f.removedLines)}  ${pc.dim(`${f.hunkCount} hunk${f.hunkCount === 1 ? "" : "s"}`)}\n`,
      );
    }
    if (selection.hasMixed) {
      process.stdout.write(
        pc.yellow("\n  Some hunks also touch unattributed lines (use --include-unclaimed to commit them).\n"),
      );
    }
    process.stdout.write("\n");
  });

program
  .command("conflicts")
  .description("Show shared changes: same-line clashes (contended) vs adjacent edits that commit cleanly")
  .option("--json", "emit stable JSON for agents")
  .action((opts) => {
    const store = requireStore();
    const ctx = activeContext(store);
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const data = conflictsJson(model);
    if (opts.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + "\n");
      return;
    }
    if (data.conflicts.length === 0) {
      process.stdout.write(pc.green("✓ No conflicts.\n"));
      return;
    }
    process.stdout.write(pc.yellow(pc.bold("\n  Conflicts:\n\n")));
    for (const c of data.conflicts) {
      process.stdout.write(
        `    ${c.path}   ${pc.dim(c.actors.join(", "))}   ${c.lines} line(s)\n`,
      );
    }
    process.stdout.write("\n");
  });

program
  .command("preview")
  .description("Preview the exact patch `commit --mine` would create")
  .argument("[paths...]", "limit to these files (default: all your owned files)")
  .option("--mine", "preview your owned patch (default)")
  .option("--include-unclaimed", "also include hunks that touch unattributed lines")
  .option("--json", "emit the patch as JSON")
  .action((paths: string[], opts) => {
    const store = requireStore();
    const ctx = activeContext(store);
    if (!ctx.actorId) fail(NO_ACTOR);
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const selection = selectOwned(model, store.paths.repoRoot, store.readOwnership(), {
      includeMixed: opts.includeUnclaimed,
      onlyPaths: onlyPathsFrom(store, paths),
      ...ownershipSignals(store, ctx.actorId),
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(mineJson(selection, true), null, 2) + "\n");
      return;
    }
    process.stdout.write("\n" + renderPreview(selection.patch) + "\n\n");
    if (selection.blockedFiles.length) {
      process.stdout.write(
        pc.yellow(
          `  Note: ${selection.blockedFiles.join(", ")} also contain changes owned by others — only your hunks are shown.\n\n`,
        ),
      );
    } else {
      process.stdout.write(pc.dim("  Complete for this actor: no owned operations were withheld.\n"));
    }
    if (selection.skippedUnowned.length) {
      process.stdout.write(
        pc.yellow("  ⚠ Would leave out new files you never claimed or edited: ") +
          selection.skippedUnowned.join(", ") +
          pc.yellow("\n    (if they're yours: quilt claim <path>, or --include-unclaimed; else ignore)\n\n"),
      );
    }
  });

program
  .command("commit")
  .description("Commit only your owned patch")
  .argument("[paths...]", "limit the commit to these files (default: all your owned files)")
  .option("--mine", "commit your owned hunks (required)")
  .requiredOption("-m, --message <message>", "commit message")
  .option("--dry-run", "show what would happen without committing")
  .option("--include-unclaimed", "also commit hunks that touch unattributed lines")
  .action((paths: string[], opts) => {
    const store = requireStore();
    if (!opts.mine) fail("commit requires --mine in V0 (only owned-patch commits are supported).");
    let ctx = activeContext(store);
    if (!ctx.actorId) {
      fail(NO_ACTOR);
    }
    requireUnambiguousMutation(store, ctx);
    if (!ctx.actor) {
      // An explicit QUILT_ACTOR that never registered (it only claimed, or its
      // edits were captured under adoption) is a declared identity, not an
      // error — register it now so its commit can carry a git author.
      const a: Actor = {
        id: ctx.actorId!,
        type: "agent",
        displayName: ctx.actorId!.split("/").pop() ?? ctx.actorId!,
        createdAt: nowIso(),
      };
      store.upsertActor(a);
      ctx = { ...ctx, actor: a };
    }
    reconcile(store, ctx.actorId);
    const model = buildModel(store, ctx.actorId);
    const selection = selectOwned(model, store.paths.repoRoot, store.readOwnership(), {
      includeMixed: opts.includeUnclaimed,
      onlyPaths: onlyPathsFrom(store, paths),
      ...ownershipSignals(store, ctx.actorId!),
    });

    if (selection.files.length === 0 && selection.wholeFiles.length === 0) {
      if (selection.skippedUnowned.length) {
        fail(
          "nothing you own to commit here. New files you never claimed or edited were left out: " +
            selection.skippedUnowned.join(", ") +
            " — if they're yours, claim them (quilt claim <path>) or pass --include-unclaimed.",
        );
      }
      if (selection.skippedBinary.length) {
        fail(
          "nothing committable at line level, and these binary/too-large files are unclaimed: " +
            selection.skippedBinary.join(", ") +
            " — claim them (quilt claim <path>) to commit them whole.",
        );
      }
      fail("you don't own any committable changes. See `quilt status`.");
    }

    const root = store.paths.repoRoot;
    if (opts.dryRun) {
      const res = commitSelection(root, selection, ctx.actor!, opts.message, {
        dryRun: true,
        defaultAuthorEmail: store.readConfig()?.defaultAuthorEmail,
      });
      process.stdout.write("\n" + renderPreview(selection.patch) + "\n\n");
      if (res.reason && res.reason !== "dry-run") {
        fail(res.reason);
      }
      const dryCount = selection.files.length + selection.wholeFiles.length;
      process.stdout.write(
        pc.dim(
          `  dry-run: would commit ${dryCount} file(s), ` +
            `+${selection.totalAdded}/-${selection.totalRemoved} as ${ctx.actor!.displayName}.\n` +
            "  (no changes were made)\n\n",
        ),
      );
      // The dry run is the verification surface — a skip invisible here defeats
      // the point of previewing.
      if (selection.skippedUnowned.length) {
        process.stdout.write(
          pc.yellow("  ⚠ Would leave out new files you never claimed or edited: ") +
            selection.skippedUnowned.join(", ") +
            pc.yellow("\n    (if they're yours: quilt claim <path>, or --include-unclaimed; else ignore)\n"),
        );
      }
      return;
    }

    const provenance = buildCommitProvenance(
      selection,
      ctx.actor!,
      ctx.session?.id ?? null,
      opts.includeUnclaimed,
    );
    const res = commitSelection(root, selection, ctx.actor!, opts.message, {
      defaultAuthorEmail: store.readConfig()?.defaultAuthorEmail,
      provenance,
    });
    if (!res.committed) fail(res.reason ?? "commit failed");

    settleCommittedAuthorship(
      store,
      ctx.actorId!,
      [...selection.files.map((f) => f.path), ...selection.wholeFiles],
    );

    // The work landed, so the reservations on it are spent — release them, as
    // the MCP commit_mine already does, so the fleet view doesn't keep showing
    // this actor as holding claims on files it already committed.
    const rel = releaseClaims(store, ctx.actorId!, [...selection.files.map((f) => f.path), ...selection.wholeFiles]);
    store.appendLedger({
      ts: nowIso(),
      type: "commit.mine",
      actorId: ctx.actorId,
      sessionId: ctx.session?.id ?? null,
      commitSha: res.commitSha,
      files: [...selection.files.map((f) => f.path), ...selection.wholeFiles],
    });
    // Re-observe so the freshly committed lines drop out of ownership.
    reconcile(store, ctx.actorId);

    // Count line-level files AND whole-staged binaries — a pure-binary commit
    // committed real work even though `files` (the line-level split) is empty,
    // so reporting "0 file(s)" reads as if nothing happened.
    const committedCount = selection.files.length + selection.wholeFiles.length;
    process.stdout.write(
      pc.green("✓ ") +
        `Committed ${committedCount} file(s) as ${pc.bold(ctx.actor!.displayName)} ` +
        `(${res.commitSha!.slice(0, 7)}).\n` +
        pc.dim("  Other actors' changes remain in the working tree.\n") +
        pc.dim("  Durable provenance embedded; inspect with `quilt provenance HEAD`.\n") +
        (rel.released > 0
          ? pc.dim(`  Auto-released ${rel.released} claim(s) on the committed files.\n`)
          : ""),
    );
    if (selection.wholeFiles.length) {
      process.stdout.write(
        pc.dim(`  Committed whole (claimed binary/too-large): ${selection.wholeFiles.join(", ")}\n`),
      );
    }
    if (selection.skippedBinary.length) {
      process.stdout.write(
        pc.yellow("  ⚠ Skipped binary/too-large files nobody claimed: ") +
          selection.skippedBinary.join(", ") +
          pc.yellow("\n    (claim a file to commit it whole: quilt claim <path>)\n"),
      );
    }
    if (selection.skippedUnowned.length) {
      process.stdout.write(
        pc.yellow("  ⚠ Left out new files you never claimed or edited: ") +
          selection.skippedUnowned.join(", ") +
          pc.yellow("\n    (if they're yours: quilt claim <path>, or --include-unclaimed; else ignore)\n"),
      );
    }
    if (selection.blockedFiles.length) {
      process.stdout.write(
        pc.yellow(`  ⚠ Incomplete for this actor; withheld unsafe/shared files: ${selection.blockedFiles.join(", ")}\n`),
      );
    }
    recordEvent("quilt_commit_mine", { files: committedCount });
  });

program
  .command("provenance")
  .description("Show durable Quilt provenance embedded in a Git commit")
  .argument("[commit]", "commit to inspect", "HEAD")
  .option("--json", "emit the complete versioned provenance record")
  .action((commit: string, opts: { json?: boolean }) => {
    const root = repoRoot(process.cwd());
    if (!root) fail("not inside a git repository");
    const provenance = readCommitProvenance(root, commit);
    if (!provenance) fail(`no readable Quilt provenance on ${commit}`);
    if (opts.json) {
      process.stdout.write(JSON.stringify(provenance, null, 2) + "\n");
      return;
    }
    const hunkCount = provenance.files.reduce((sum, file) => sum + file.hunks.length, 0);
    process.stdout.write(
      `\n${pc.bold(commit)}  ${pc.cyan(provenance.actor.id)} (${provenance.actor.type})\n` +
      `  ${provenance.files.length} file(s), ${hunkCount} hunk(s), ${provenance.capture}\n`,
    );
    if (provenance.sessionId) process.stdout.write(pc.dim(`  session ${provenance.sessionId}\n`));
    for (const file of provenance.files) {
      process.stdout.write(`\n  ${pc.bold(file.path)}\n`);
      if (file.hunks.length === 0) process.stdout.write(pc.dim("    whole file\n"));
      for (const hunk of file.hunks) {
        process.stdout.write(
          pc.dim(`    -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines}`) + "\n",
        );
      }
    }
    process.stdout.write("\n");
  });

program
  .command("watch")
  .description("Watch the working tree: attribute edits live and catch collisions")
  .action(() => {
    const store = requireStore();
    runWatch(store);
  });

program
  .command("restore")
  .description("List or restore work that was overwritten (clobbered) by another actor")
  .argument("[path]", "the file whose overwritten version to restore")
  .option("--json", "emit clobber records as JSON")
  .action((path: string | undefined, opts: { json?: boolean }) => {
    const store = requireStore();
    const all = store.readClobbers().clobbers;
    const open = all.filter((c) => !c.restored);

    if (opts.json) {
      process.stdout.write(JSON.stringify({ clobbers: open }, null, 2) + "\n");
      return;
    }

    if (!path) {
      if (open.length === 0) {
        process.stdout.write(pc.green("✓ ") + "Nothing to restore — no overwritten work.\n");
        return;
      }
      process.stdout.write(pc.bold("\n  Overwritten work (preserved):\n\n"));
      for (const c of open) {
        process.stdout.write(
          `    ${c.path}   ${pc.dim(`${c.byActor} over ${c.victimActor}`)}\n` +
            pc.dim(`      restore with: quilt restore ${c.path}\n`),
        );
      }
      process.stdout.write("\n");
      return;
    }

    // Restore the most recent preserved version for this path to a safe sidecar
    // file, so the current working-tree content is never destroyed.
    const match = [...open].reverse().find((c) => c.path === path);
    if (!match) {
      fail(`no preserved version found for ${path}. Run \`quilt restore\` to list.`);
    }
    const content = store.readSnapshot(match!.snapshotId);
    if (content === null) fail(`snapshot for ${path} is missing.`);

    // Build the sidecar from the RECORDED path (trusted, repo-relative) and
    // refuse to write anywhere outside the repository root.
    const safeActor = match!.victimActor.replace(/[^\w.-]+/g, "-");
    const repoRootAbs = resolve(store.paths.repoRoot);
    const sidecarAbs = resolve(repoRootAbs, `${match!.path}.quilt-${safeActor}`);
    if (sidecarAbs !== repoRootAbs && !sidecarAbs.startsWith(repoRootAbs + sep)) {
      fail(`refusing to restore outside the repository: ${match!.path}`);
    }
    mkdirSync(dirname(sidecarAbs), { recursive: true });
    writeFileSync(sidecarAbs, content!);
    const sidecarRel = sidecarAbs.slice(repoRootAbs.length + 1);

    const clobbers = store.readClobbers();
    for (const c of clobbers.clobbers) {
      if (c.id === match!.id) c.restored = true;
    }
    store.writeClobbers(clobbers);
    // Drop the preserved blob once no open clobber still references it.
    if (!clobbers.clobbers.some((c) => c.snapshotId === match!.snapshotId && !c.restored)) {
      rmSync(store.paths.snapshot(match!.snapshotId), { force: true });
    }
    store.appendLedger({
      ts: nowIso(),
      type: "clobber.restored",
      path: match!.path,
      sidecar: sidecarRel,
      snapshotId: match!.snapshotId,
    });
    process.stdout.write(
      pc.green("✓ ") +
        `Restored ${pc.bold(match!.victimActor)}'s overwritten version of ${match!.path}\n` +
        pc.dim(`  → ${sidecarRel} (your current file is untouched; diff and merge as needed)\n`),
    );
  });

program
  .command("claim")
  .description("Reserve files (or file#symbol) for editing; with none, lists claims")
  .argument("[paths...]", "files to claim; with none, lists active claims")
  .option("--json", "emit JSON")
  .option("--intent <text>", "a short why for this claim, shown to anyone it blocks")
  .option("--creating", "allow symbol claims for symbols you are ABOUT TO ADD (they bind at write time)")
  .option("--wait [seconds]", "block until denied targets free up (holder releases, commits, or their lease lapses); default window 600s")
  .option("--queue", "async: if denied, register interest and get auto-granted when it frees — don't block, keep working (check back with quilt status)")
  .action(async (paths: string[], opts: { json?: boolean; intent?: string; creating?: boolean; wait?: string | boolean; queue?: boolean }) => {
    const store = requireStore();
    const ctx = activeContext(store);

    if (!paths || paths.length === 0) {
      const claims = listClaims(store, Date.now());
      if (opts.json) {
        process.stdout.write(JSON.stringify({ claims }, null, 2) + "\n");
        return;
      }
      if (claims.length === 0) {
        process.stdout.write(pc.dim("No active claims.\n"));
        return;
      }
      process.stdout.write(pc.bold("\n  Active claims:\n\n"));
      for (const c of claims) {
        process.stdout.write(`    ${claimLabel(c)}   ${pc.dim(c.actor)}` + (c.viaQueue ? pc.dim("  (granted from queue)") : "") + "\n");
      }
      process.stdout.write("\n");
      return;
    }

    if (!ctx.actorId) fail(NO_ACTOR);
    if (opts.wait !== undefined && opts.queue) fail("--wait and --queue are opposite strategies; pick one (block, or register and keep working).");
    // Validate --wait EAGERLY, not just when a target turns out to be held.
    // `--wait <seconds>` is an optional-value flag, so `claim a.ts --wait b.ts`
    // parses b.ts as the wait value — without this check the claim on b.ts is
    // silently swallowed and the command exits 0 having claimed only a.ts.
    const waitSec = typeof opts.wait === "string" ? Number(opts.wait) : opts.wait === true ? 600 : undefined;
    if (opts.wait !== undefined && (!Number.isFinite(waitSec!) || waitSec! <= 0)) {
      fail(
        `invalid --wait value "${opts.wait}" — expected seconds. ` +
          `If "${opts.wait}" was meant as a path, put --wait AFTER the paths or pass --wait=<seconds>.`,
      );
    }
    // Retrying a claim is a natural check-back for a queued grant — surface it
    // here too, so an agent that re-claims (instead of running status) still
    // learns it was auto-granted off the queue.
    if (!opts.json) surfaceGrants(store, ctx.actorId);
    let results = acquireClaims(
      store,
      ctx.actorId!,
      ctx.session?.id ?? null,
      paths,
      Date.now(),
      opts.intent,
      { creating: opts.creating, queue: opts.queue },
    );
    let waitNote = "";
    let waited: { waitedMs: number; timedOut: boolean } | undefined;
    const heldNow = results.filter((r) => !r.granted && r.holder);
    const fatalNow = results.some((r) => !r.granted && !r.holder);
    if (opts.wait !== undefined && heldNow.length > 0 && !fatalNow) {
      // The blocking-wait primitive: instead of the agent blind-polling, hold
      // here and return the moment the holders release (commit auto-release
      // included) or the window elapses. (waitSec validated eagerly above.)
      if (!opts.json) {
        for (const r of heldNow) {
          const t = r.dir ? r.path + "/" : r.symbol ? `${r.path}#${r.symbol}` : r.path;
          process.stdout.write(
            pc.yellow("  … waiting ") + `${t} ${pc.dim(`(held by ${r.holder}`)}` +
              pc.dim(r.holderIntent ? ` — ${r.holderIntent})` : ")") + "\n",
          );
        }
      }
      const outcome = await acquireClaimsWait(
        store,
        ctx.actorId!,
        ctx.session?.id ?? null,
        paths,
        opts.intent,
        { creating: opts.creating, waitMs: waitSec! * 1000 },
      );
      results = outcome.results;
      waited = { waitedMs: outcome.waitedMs, timedOut: outcome.timedOut };
      waitNote = outcome.timedOut
        ? `gave up after ${Math.round(outcome.waitedMs / 1000)}s — still held`
        : outcome.waitedMs > 500
          ? `freed up after ${Math.round(outcome.waitedMs / 1000)}s`
          : "";
    }
    // Push-awareness: warn if anything just claimed depends on a symbol another
    // actor is currently changing, so the actor learns at reservation time.
    const warnings = dependencyWarnings(store, ctx.actorId!, Date.now());
    if (opts.json) {
      // Wait outcome rides in JSON too — a script must be able to tell a
      // timeout (still held, retryable) from an instant denial. Same shape the
      // MCP surface returns.
      process.stdout.write(
        JSON.stringify(
          { results, warnings, ...(waited ? { waitedMs: waited.waitedMs, timedOut: waited.timedOut } : {}) },
          null,
          2,
        ) + "\n",
      );
    } else {
      if (waitNote) process.stdout.write(pc.dim(`  (${waitNote})\n`));
      for (const r of results) {
        const target = r.dir ? r.path + "/" : r.symbol ? `${r.path}#${r.symbol}` : r.path;
        if (r.granted) {
          process.stdout.write(
            pc.green("  ✓ claimed ") + target +
              (r.reclaimedFrom
                ? pc.dim(`  (reclaimed from ${r.reclaimedFrom} — no sign of life, no work in flight)`)
                : "") + "\n",
          );
        } else if (r.queued) {
          // Async: registered, not blocked. The agent moves on and the grant
          // lands at its next quilt call.
          const ahead = (r.queuePosition ?? 1) - 1;
          process.stdout.write(
            pc.cyan("  … queued  ") + target +
              pc.dim(` (held by ${r.holder}` + (r.holderIntent ? ` — ${r.holderIntent}` : "") + ")") + "\n",
          );
          process.stdout.write(
            pc.dim(
              `      ${ahead === 0 ? "you're next" : `${ahead} ahead of you`}; ` +
                "auto-granted when it frees — keep working, then re-check with quilt status\n",
            ),
          );
        } else {
          const why =
            r.reason === "outside-repo"
              ? "outside the repository"
              : r.reason === "symbol-not-found"
                ? `no symbol "${r.symbol}" in ${r.path}` +
                  (r.suggestion ? ` — did you mean "${r.suggestion}"?` : "") +
                  ` (a claim that binds nothing protects nothing — claim the whole file, or pass --creating if you are about to add it)`
                : r.reason === "symbols-unsupported"
                  ? `symbols aren't parsed for this file type — claim the whole file: quilt claim ${r.path}`
                  : `held by ${r.holder}`;
          process.stdout.write(pc.red("  ✗ denied  ") + `${target} ${pc.dim(`(${why})`)}\n`);
          // Hand the blocked actor the holder's intent so it can resolve the
          // collision instead of just waiting.
          if (r.holderIntent) {
            process.stdout.write(pc.dim(`      ${r.holder} is: ${r.holderIntent}\n`));
          }
          if (r.holderExpiresAt) {
            process.stdout.write(
              pc.dim(`      their claim lapses in ${Math.max(1, Math.ceil((r.holderExpiresAt - Date.now()) / 60_000))} min unless renewed\n`),
            );
          }
          if (!opts.queue) {
            process.stdout.write(
              pc.dim("      tip: --queue to be auto-granted when it frees, or --wait to block\n"),
            );
          }
        }
      }
      for (const w of warnings) {
        process.stdout.write(pc.yellow("  ⚠ heads-up ") + formatWarning(w) + "\n");
      }
    }
    recordEvent("quilt_claim", {
      granted: results.filter((r) => r.granted).length,
      denied: results.filter((r) => !r.granted && !r.queued).length,
      queued: results.filter((r) => !r.granted && r.queued).length,
    });
    // A queued target is a SUCCESS (registered — keep working), not a denial.
    if (results.some((r) => !r.granted && !r.queued)) process.exitCode = 1;
  });

program
  .command("release")
  .description("Release your claims (with no paths, releases all of yours)")
  .argument("[paths...]", "files to release")
  .action((paths: string[]) => {
    const store = requireStore();
    const ctx = activeContext(store);
    if (!ctx.actorId) fail(NO_ACTOR);
    const r = releaseClaims(
      store,
      ctx.actorId!,
      paths && paths.length > 0 ? paths : null,
    );
    let line = `Released ${r.released} claim${r.released === 1 ? "" : "s"}.`;
    if (r.expired > 0) line += ` (${r.expired} had already expired.)`;
    if (r.released === 0 && r.expired === 0) {
      line += pc.dim(" Nothing was held — note that commit --mine auto-releases the committed files' claims.");
    }
    process.stdout.write(pc.green("✓ ") + line + "\n");
  });

program
  .command("escalate")
  .description("Flag a collision you can't reconcile for a human — shows under 'Needs you'")
  .argument("<target>", "the clash, e.g. pool.js#maxConnections")
  .option("--reason <text>", "why it needs a human (e.g. the opposed intents)")
  .action((target: string, opts: { reason?: string }) => {
    const store = requireStore();
    const ctx = activeContext(store);
    const actor = ctx.actorId ?? "unknown";
    const o = recordOutcome(store, "escalated", actor, target, opts.reason, nowIso());
    store.appendLedger({ ts: o.ts, type: "collision.escalated", target: o.target, actorId: actor });
    process.stdout.write(
      pc.yellow("⚑ ") + `escalated ${pc.bold(o.target)} for review` +
        (o.note ? pc.dim(` — ${o.note}`) : "") + "\n",
    );
    recordEvent("quilt_escalation", {});
  });

program
  .command("resolve")
  .description("Mark a collision as sewn/handled — closes its 'Needs you' flag and records the trail")
  .argument("<target>", "the clash that was resolved, e.g. pool.js#maxConnections")
  .option("--note <text>", "what was done to reconcile it")
  .option("--take", "also transfer the target's dirty operations to this actor")
  .option("--from <actor>", "actor whose stale/conflicting ownership to transfer")
  .action((target: string, opts: { note?: string; take?: boolean; from?: string }) => {
    const store = requireStore();
    const ctx = activeContext(store);
    const actor = ctx.actorId ?? "unknown";
    if (opts.take) {
      if (!ctx.actorId) fail("--take needs an explicit actor (--as or QUILT_ACTOR)");
      if (!opts.from) fail("--take requires --from <actor>");
      requireUnambiguousMutation(store, ctx);
      reconcile(store, ctx.actorId);
      const transfer = takeOwnership(store, target, opts.from, ctx.actorId);
      if (transfer.transferred === 0) fail(`no dirty operations on ${transfer.target} owned/conflicted with ${opts.from}`);
      process.stdout.write(pc.green("✓ ") + `transferred ${transfer.transferred} operation(s) from ${opts.from} to ${ctx.actorId}\n`);
    }
    const o = recordOutcome(store, "resolved", actor, target, opts.note, nowIso());
    store.appendLedger({ ts: o.ts, type: "collision.resolved", target: o.target, actorId: actor });
    process.stdout.write(
      pc.green("✓ ") + `resolved ${pc.bold(o.target)}` +
        (o.note ? pc.dim(` — ${o.note}`) : "") + "\n",
    );
    if (!opts.take) process.stdout.write(pc.dim("  Audit record only; ownership was unchanged. Use --take --from <actor> to transfer it.\n"));
  });

program
  .command("doctor")
  .description("Check Quilt's health here: wiring, identity, and whether capture is actually flowing")
  .option("--json", "output the report as JSON")
  .action(async (opts: { json?: boolean }) => {
    // Not requireStore: doctor should run pre-init and REPORT that, not error.
    const store = new Store(findRepo());
    // The async probes run up front, results handed to the sync diagnose:
    // the daily staleness check (fail-silent) and — when the server is wired
    // and the store initialized — a real initialize/tools-list handshake
    // against the exact command .mcp.json wires.
    const latest = await latestVersionOrNull();
    let mcpProbe: McpProbeResult | undefined;
    const wiring = detect(store.paths.repoRoot);
    if (store.initialized && wiring.quiltWired) {
      mcpProbe = await probeMcpServer({
        command: wiredMcpCommand(wiring.mcpJsonPath),
        cwd: store.paths.repoRoot,
      });
    }
    const report = diagnose(store, { actorEnv: process.env.QUILT_ACTOR, latest, mcpProbe });
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }
    const glyph = (s: Check["status"]) =>
      s === "ok" ? pc.green("✓") : s === "warn" ? pc.yellow("!") : s === "fail" ? pc.red("✗") : pc.dim("·");
    process.stdout.write(pc.bold("quilt doctor") + "\n\n");
    for (const c of report.checks) {
      process.stdout.write(`  ${glyph(c.status)} ${pc.bold(c.label)}  ${c.detail}\n`);
      if (c.hint) process.stdout.write(`      ${pc.dim("→ " + c.hint)}\n`);
    }
    const verdict =
      report.verdict === "healthy"
        ? pc.green("healthy")
        : report.verdict === "warnings"
          ? pc.yellow("wired, with warnings")
          : pc.red("not ready — see the checks above");
    process.stdout.write("\n" + pc.dim("Verdict: ") + verdict + "\n");
    // Non-zero on not-ready so `quilt doctor` is usable as a CI/scripting gate.
    // Warnings stay 0 (advisory), matching the convention of linters.
    if (report.verdict === "not-ready") process.exitCode = 1;
  });

program
  .command("update")
  .description("Update Quilt to the latest published version (prints the exact command when the installer can't be detected)")
  .option("--check", "only report the standing; don't run anything")
  .action(async (opts: { check?: boolean }) => {
    // Explicit command: always ask the registry fresh (no daily cache), with a
    // more generous timeout than the background nudge.
    const latest = await checkLatestVersion({ ttlMs: 0, timeoutMs: 8000 });
    if (!latest) {
      process.stdout.write(
        pc.yellow("⚠ ") + "couldn't reach the npm registry to check the latest version.\n" +
          pc.dim(`  When you're online: ${NPM_UPDATE_COMMAND}\n`),
      );
      process.exitCode = 1;
      return;
    }
    if (compareVersions(VERSION, latest) >= 0) {
      process.stdout.write(pc.green("✓ ") + `quilt ${VERSION} is up to date (latest is ${latest}).\n`);
      return;
    }
    const critical = versionStanding(VERSION, latest) === "critical";
    process.stdout.write(
      `quilt ${VERSION} → ${latest} available.` +
        (critical ? pc.red(` This build is critically stale: ${MIN_SAFE_REASON}.`) : "") +
        "\n",
    );
    const mgr = detectInstallManager();
    if (opts.check) {
      process.stdout.write(pc.dim(`  Update: ${mgr?.command ?? NPM_UPDATE_COMMAND}\n`));
      process.exitCode = 1; // scriptable: non-zero means "behind"
      return;
    }
    if (!mgr || !mgr.runnable) {
      // Can't confidently tell how this install landed — print, don't guess.
      // A git-mutating tool must never rewrite its own binary on a guess.
      process.stdout.write(
        "Couldn't confidently detect how Quilt was installed, so nothing was run.\n" +
          "Update with the command for your installer:\n" +
          pc.dim(`  npm:  ${NPM_UPDATE_COMMAND}\n`) +
          pc.dim("  pnpm: pnpm add -g @quilt-dev/cli@latest\n") +
          pc.dim("  bun:  bun add -g @quilt-dev/cli@latest\n"),
      );
      return;
    }
    const argv = mgr.command.split(" ");
    process.stdout.write(pc.dim(`  detected a ${mgr.name} install — running: `) + mgr.command + "\n\n");
    const res = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit" });
    if (res.status === 0) {
      process.stdout.write("\n" + pc.green("✓ ") + `updated to ${latest}. Verify with: quilt --version\n`);
    } else {
      process.stdout.write(
        "\n" + pc.yellow("⚠ ") + `the update command exited ${res.status ?? "on a signal"} — run it yourself:\n` +
          `  ${mgr.command}\n`,
      );
      process.exitCode = 1;
    }
  });

program
  .command("mcp")
  .description("Run the Quilt MCP server (stdio) for agent integration")
  .action(async () => {
    const store = requireStore();
    // Hand stdout to the MCP transport: drop the exit-on-EPIPE handler so a
    // transient pipe error can't silently kill the server, and swallow stdout
    // errors instead. Tradeoff: a truly broken stdout would stall sends rather
    // than crash — acceptable, since normal disconnect arrives as stdin EOF,
    // which the SDK transport uses to shut the server down cleanly.
    process.stdout.removeListener("error", epipeExit);
    process.stdout.on("error", () => {});
    await runMcpServer(store);
  });

/** Deepest EXISTING ancestor of a path (a Write may create new directories). */
function nearestExistingDir(abs: string): string {
  let dir = abs;
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
  return dir;
}

// The Quilt store governing a hook payload's FILE, or null when the file isn't
// in an initialized repo. Resolved from the file path, NOT process.cwd():
// sessions routinely start in a workspace root ABOVE the repo(s) — the first
// external user's exact layout — and Claude Code runs hooks with cwd at that
// root, where cwd-based resolution finds no repo and capture silently no-ops
// while the edit lands in a child repo. The file knows where it lives; cwd
// only knows where the session started. Falls back to cwd when the payload
// carries no path. Fail-open as always: any problem → no-op.
function hookStoreFor(filePath: string | null): Store | null {
  try {
    const base = filePath
      ? nearestExistingDir(dirname(resolve(process.cwd(), filePath)))
      : process.cwd();
    const root = repoRoot(base);
    if (!root) return null;
    const store = new Store(root);
    return store.initialized ? store : null;
  } catch {
    return null;
  }
}

/**
 * Route a Codex apply_patch payload through the per-file capture core: resolve
 * each file against the payload's cwd, group by the repo it lives in (a
 * workspace patch can span repos), and snapshot/diff per group. Capture only —
 * Codex prevention parity is a separate, later effort.
 */
function runCodexHook(kind: "pre" | "post", codex: CodexHookInput): void {
  const base = codex.cwd ?? process.cwd();
  const explicit = process.env.QUILT_ACTOR;
  const derived = codex.sessionId ? codexActorId(codex.sessionId) : null;
  const caller = explicit || derived;
  if (!caller) return;
  const groups = new Map<string, { store: Store; actor: string; files: Array<{ rel: string; moveRel?: string }> }>();
  const resolveIn = (p: string): { store: Store; rel: string } | null => {
    const abs = resolve(base, p);
    const store = hookStoreFor(abs);
    if (!store) return null;
    const rel = repoRelative(store.paths.repoRoot, abs);
    return rel ? { store, rel } : null;
  };
  const addFile = (entry: { rel: string; moveRel?: string }, store: Store) => {
    // Codex's patch envelope names files but does not expose a trustworthy
    // per-hunk deny surface yet. Whole-file and directory claims are still an
    // unambiguous identity signal: bind an auto-derived codex-* caller to the
    // sole live holder, just as Claude hooks bind native edits to MCP claims.
    // Never adopt an explicit QUILT_ACTOR; an explicit identity always wins.
    const actor = explicit ? caller : adoptClaimHolder(store, caller, entry.rel, []);
    const key = `${store.paths.repoRoot}\0${actor}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { store, actor, files: [] }));
    if (!g.files.some((f) => f.rel === entry.rel)) g.files.push(entry);
  };
  for (const f of codex.files) {
    const src = resolveIn(f.path);
    const dest = f.movePath ? resolveIn(f.movePath) : null;
    // A rename is paired only when source and destination land in the SAME
    // repo — the capture core then records it as one file whose key changed
    // (removal at the source, only genuine changes at the destination),
    // instead of a full delete + full add that would hand the mover every
    // line in the file. A cross-repo move degrades to independent entries.
    if (src && dest && src.store.paths.repoRoot === dest.store.paths.repoRoot) {
      addFile({ rel: src.rel, moveRel: dest.rel }, src.store);
      continue;
    }
    if (src) addFile({ rel: src.rel }, src.store);
    if (dest) addFile({ rel: dest.rel }, dest.store);
  }
  for (const g of groups.values()) {
    if (!g.store.findActor(g.actor)) {
      g.store.upsertActor({ id: g.actor, type: "agent", displayName: g.actor, createdAt: nowIso() });
    }
    if (kind === "pre") runCodexHookPre(g.store, g.actor, g.files, codex.invocationId);
    else runCodexHookPost(g.store, g.actor, g.files, codex.invocationId);
  }
}

program
  .command("hook-pre")
  .description("PreToolUse hook: snapshot + prevention for native edits — Claude Code Edit/Write/MultiEdit and Codex apply_patch (reads JSON on stdin)")
  .action(async () => {
    // Fail-open: a hook must never block or crash an agent's edit on our account.
    try {
      const raw = JSON.parse(await readStdin());
      const codex = parseCodexHookInput(raw);
      if (codex) {
        runCodexHook("pre", codex);
        process.exit(0);
      }
      const input = parseHookInput(raw);
      const store = input && hookStoreFor(input.path);
      const actor = store && input && hookActor(store, input);
      if (store && input && actor) {
        const decision = runHookPre(store, actor.id, input, actor.auto);
        if (decision.deny) {
          // Claude Code's PreToolUse deny format: this JSON on stdout (exit 0)
          // blocks the tool call and shows `permissionDecisionReason` to the
          // agent. Allowing is the default — emit nothing.
          process.stdout.write(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: decision.reason,
              },
            }) + "\n",
          );
        }
      }
    } catch {
      /* fail-open: allow the edit */
    }
    process.exit(0);
  });

program
  .command("hook-post")
  .description("PostToolUse hook: capture authorship of a native edit — Claude Code Edit/Write/MultiEdit and Codex apply_patch (reads JSON on stdin)")
  .action(async () => {
    try {
      const raw = JSON.parse(await readStdin());
      const codex = parseCodexHookInput(raw);
      if (codex) {
        runCodexHook("post", codex);
        process.exit(0);
      }
      const input = parseHookInput(raw);
      const store = input && hookStoreFor(input.path);
      const actor = store && input && hookActor(store, input);
      if (store && input && actor) {
        runHookPost(store, actor.id, input, actor.auto);
        introduceActor([{ store, actor }]);
      }
    } catch {
      /* fail-open: skip capture */
    }
    process.exit(0);
  });

/** Identifies the caller across the Pre and Post of one tool call. */
function callerKey(input: { sessionId: string | null; agentId: string | null }): string {
  return `${input.sessionId ?? ""}/${input.agentId ?? ""}`;
}

/**
 * PreToolUse guard for the Bash tool. Fires on every Bash call in a wired
 * session, so the order is strictly cheapest-first: classify the command text
 * before touching git or the store, and only an index-mutating git invocation
 * pays for the dirty-actor census. Denies only when 2+ actors have dirty
 * attributed work — a solo actor's raw git endangers nobody else's staging.
 * Fail-open like every quilt hook: an internal error must allow the command.
 */
async function runBashGuard(): Promise<void> {
  try {
    const input = parseBashHookInput(JSON.parse(await readStdin()));
    if (!input) return void process.exit(0);
    const cwd = input.cwd ?? process.cwd();
    const targets = commandTargets(input.command, cwd);
    const stores = targetRoots(targets, cwd).map((root) => new Store(root));
    const deny = (reason: string): void => {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        }) + "\n",
      );
    };
    if (targets.mutations.length > 0) await initSymbols(); // ledger keys are symbol-scoped
    const lost = targets.mutations.find((m) => m.hidden);
    const shared = lost ? sharedRepos(knownRepos()) : [];
    if (lost && shared.length > 0) {
      deny(hiddenTargetReason(lost.mutation, shared));
      return void process.exit(0);
    }
    for (const { root, mutation } of unknownRoots(targets, cwd)) {
      if (namedActors(new Store(root)).length < 2) continue;
      deny(unknownRepoReason(mutation, root));
      return void process.exit(0);
    }
    if (stores.length === 0) return void process.exit(0);

    // The mutation each repo is about to see, keyed by root. Decide every
    // denial before writing any baseline: a denied command has no Post.
    const mutations = new Map<string, GitMutation>();
    for (const { dir, mutation } of targets.mutations) {
      const root = quiltRootOf(dir);
      const roots = targets.uncertain ? stores.map((s) => s.paths.repoRoot) : root ? [root] : [];
      for (const r of roots) if (!mutations.has(r)) mutations.set(r, mutation);
    }
    for (const store of stores) {
      const mutation = mutations.get(store.paths.repoRoot);
      const actors = mutation ? dirtyActors(store) : [];
      if (!mutation || actors.length < 2) continue;
      deny(denyReason(mutation, actors));
      return void process.exit(0);
    }

    const warnings: string[] = [];
    for (const store of stores) {
      const actor = hookActor(store, input);
      const mutation = mutations.get(store.paths.repoRoot);
      if (mutation?.destroysIndex) {
        // Allowed through, but the command can discard staged state — leave a
        // write-tree anchor so even a solo actor's reset is recoverable.
        recordIndexSnapshot(store, `before allowed: git ${mutation.sub}`);
      }
      // Any command may WRITE files (heredoc, sed, codegen, git checkout --) —
      // record the pre-call baseline so Post can attribute whatever changes.
      if (actor) writeBashBaseline(store, actor.id, input.invocationId);
      if (!mutation) continue;
      // The census counts ATTRIBUTED work. When the tree is dirty, several
      // actors are registered, and nothing is attributed, the count above is
      // blind, not clear — say so instead of standing down silently. Not a
      // denial: with no attribution, `quilt commit --mine` would have nothing
      // to commit either, so blocking here would only trap the actor.
      const coverage = attributionCoverage(store);
      if (captureLooksDark(coverage)) {
        logGuardEvent(store, {
          type: "guard.dark-capture",
          command: `git ${mutation.sub}`,
          dirty: coverage.dirty,
          registeredActors: coverage.registeredActors,
        });
        warnings.push(darkCaptureWarning(coverage));
      }
    }
    rememberRoots(callerKey(input), input.invocationId, stores.map((s) => s.paths.repoRoot));
    if (warnings.length > 0) process.stdout.write(JSON.stringify({ systemMessage: warnings.join("\n") }) + "\n");
  } catch {
    /* fail-open: allow the command */
  }
  process.exit(0);
}

/**
 * PostToolUse capture for the Bash tool: diff the worktree against the
 * baseline the Pre hook recorded and attribute the delta to this call's
 * actor. This is what makes heredoc/sed/script writes visible to
 * `commit --mine` and the guard's census. A skipped baseline (dirty-set cap)
 * is logged so sustained darkness has a trail. Fail-open like every hook.
 */
async function runBashCapture(): Promise<void> {
  try {
    const input = parseBashHookInput(JSON.parse(await readStdin()));
    if (!input) return void process.exit(0);
    const cwd = input.cwd ?? process.cwd();
    const note = recallRoots(callerKey(input), input.invocationId);
    const roots = note?.roots ?? quiltRoots([cwd]);
    const stores = roots.map((root) => new Store(root)).filter((s) => s.initialized);
    if (stores.length === 0) return void process.exit(0);
    await initSymbols();
    const met: { store: Store; actor: { id: string; auto: boolean } }[] = [];
    // Claim names set by the command's own QUILT_ACTOR. Directory-independent:
    // a name only binds in repos where it actually holds a claim.
    const claimed = new Set(commandTargets(input.command, cwd).claims.map((c) => c.actor));
    for (const store of stores) {
      const actor = hookActor(store, input);
      if (!actor) continue;
      if (actor.auto && note) {
        for (const name of claimed) if (name !== actor.id) bindClaims(store, name, actor.id, note.at, Date.now());
      }
      const result = captureBashDelta(store, actor.id, input.invocationId, actor.auto);
      if (result.skipped) {
        logGuardEvent(store, { type: "capture.skipped", actorId: actor.id, reason: result.skipped });
      }
      met.push({ store, actor });
    }
    introduceActor(met);
  } catch {
    /* fail-open: skip capture */
  }
  process.exit(0);
}

/**
 * `quilt git -- <args>`: the deliberate raw-git escape hatch. Records a ledger
 * event, snapshots the index when the command can destroy it, then runs real
 * git verbatim with QUILT_GIT_PASSTHROUGH=1 so the pre-commit guard stands
 * down. Exit code mirrors git's.
 */
function runGitPassthrough(rawArgs: string[]): void {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  if (args.length === 0) {
    process.stderr.write("usage: quilt git -- <git arguments>\n");
    process.exit(2);
  }
  const root = repoRoot(process.cwd());
  const store = root ? new Store(root) : null;
  if (store && store.initialized) {
    const mutation = classifyTokens(["git", ...args]);
    let snapshot: string | null = null;
    if (mutation && mutation.destroysIndex) {
      snapshot = recordIndexSnapshot(store, `quilt git -- ${args.join(" ")}`);
    }
    logGuardEvent(store, {
      argv: args,
      dirtyActors: dirtyActors(store).length,
      indexSnapshot: snapshot,
    });
    process.stderr.write(
      pc.dim(`quilt: recorded${snapshot ? `, index snapshot ${snapshot.slice(0, 12)}` : ""} — running git\n`),
    );
  }
  const res = spawnSync("git", args, {
    stdio: "inherit",
    env: { ...process.env, [PASSTHROUGH_ENV]: "1" },
  });
  process.exit(res.status ?? 1);
}

/**
 * `.git/hooks/pre-commit` entry: refuse a commit whose staged set spans 2+
 * actors' uncommitted lines (the `git add -A` sweep on a shared tree). This is
 * the backstop for commits made outside any agent hook; it cannot attribute
 * the COMMITTER, so a commit of one actor's staged tree always passes here —
 * the Bash-tool guard is the layer that knows who is acting. Fail-open.
 */
async function runPreCommitGuard(): Promise<void> {
  try {
    if (process.env[PASSTHROUGH_ENV] === "1") return void process.exit(0);
    const root = repoRoot(process.cwd());
    if (!root) return void process.exit(0);
    const store = new Store(root);
    if (!store.initialized) return void process.exit(0);
    await initSymbols();
    const span = stagedActorSpan(store);
    if (span.size >= 2) {
      // stdout, and the dedicated refusal code: the shim silences stderr (an
      // older quilt prints "unknown command" there) and treats any exit other
      // than REFUSAL_EXIT as no-verdict, so version skew can never fail closed.
      process.stdout.write(preCommitRefusal(span));
      process.exit(REFUSAL_EXIT);
    }
  } catch {
    /* fail-open: allow the commit */
  }
  process.exit(0);
}

// Registered for --help only: the entry fast-path runs these before commander
// ever parses (they need neither the grammars nor commander itself).
program
  .command("hook-bash")
  .description("PreToolUse hook (matcher Bash): deny raw index-mutating git while 2+ actors have uncommitted work, and baseline the tree for capture (reads JSON on stdin)")
  .action(runBashGuard);

program
  .command("hook-bash-post")
  .description("PostToolUse hook (matcher Bash): capture authorship of files the command changed, diffed against the Pre baseline (reads JSON on stdin)")
  .action(runBashCapture);

program
  .command("git")
  .description("Run raw git deliberately: records it, snapshots the index if destructive, then execs git — the guard's escape hatch")
  .argument("[args...]", "git arguments, after --")
  .allowUnknownOption()
  .action(() => {
    // Reachable only when a global flag preceded `git` (e.g. `quilt --as x
    // git ...`) — the entry fast-path handles the plain spelling. argv is no
    // longer positionally aligned here, and the passthrough doesn't consult
    // actor identity anyway, so refuse rather than exec misparsed arguments.
    process.stderr.write("usage: quilt git -- <git arguments>   (global flags before `git` are not supported)\n");
    process.exit(2);
  });

program
  .command("hook-git-pre-commit")
  .description("pre-commit hook: refuse a commit whose staged set spans multiple actors' uncommitted work")
  .action(runPreCommitGuard);

program
  .command("snapshots")
  .description("List index snapshots taken before destructive git commands (restore staging: git read-tree <tree>)")
  .action(() => {
    const store = requireStore();
    const snaps = readIndexSnapshots(store);
    if (snaps.length === 0) {
      process.stdout.write(pc.dim("No index snapshots recorded.\n"));
      return;
    }
    for (const s of [...snaps].reverse()) {
      process.stdout.write(`${pc.bold(s.tree.slice(0, 12))}  ${pc.dim(s.ts)}  ${s.context}\n`);
    }
    process.stdout.write(pc.dim("Restore a staging selection: git read-tree <tree>   (worktree files are untouched)\n"));
  });

program
  .command("telemetry")
  .description("Show or change anonymous usage telemetry (daily heartbeat on by default; command events opt-in)")
  .argument("[state]", "on | off; omit to show the current state")
  .action((state?: string) => {
    if (state === undefined || state === "status") {
      const heartbeat = heartbeatEnabled();
      const events = telemetryEnabled();
      const dnt = process.env.DO_NOT_TRACK;
      const source = process.env.QUILT_TELEMETRY !== undefined
        ? ` (forced by QUILT_TELEMETRY=${process.env.QUILT_TELEMETRY})`
        : dnt !== undefined && dnt !== "" && dnt !== "0" && dnt !== "false"
          ? " (DO_NOT_TRACK is set)"
          : process.env.CI
            ? " (CI environment)"
            : telemetryDecided()
              ? " (your stored decision)"
              : " (defaults; `quilt telemetry off` turns everything off)";
      process.stdout.write(
        `Heartbeat: ${heartbeat ? pc.green("on") : pc.dim("off")}   ` +
          `Command events: ${events ? pc.green("on") : pc.dim("off")}${pc.dim(source)}\n` +
          pc.dim("  " + TELEMETRY_DISCLOSURE + "\n"),
      );
      return;
    }
    if (state !== "on" && state !== "off") fail(`expected "on" or "off", got "${state}"`);
    writeTelemetryConfig(state === "on");
    process.stdout.write(
      (state === "on" ? pc.green("✓ ") + "Telemetry on (heartbeat + command events). " : pc.green("✓ ") + "Telemetry off (heartbeat included). ") +
        pc.dim(state === "on" ? "Anonymous counts only; `quilt telemetry off` reverses this.\n" : "Nothing will be sent.\n"),
    );
    if (process.env.QUILT_TELEMETRY !== undefined) {
      process.stdout.write(
        pc.yellow("⚠ ") + `QUILT_TELEMETRY=${process.env.QUILT_TELEMETRY} is set and overrides this for any process that sees it.\n`,
      );
    }
  });

program
  .command("whoami")
  .description("Show the active actor and session")
  .action(() => {
    const store = requireStore();
    const ctx = activeContext(store);
    if (!ctx.actorId) {
      process.stdout.write(pc.dim("No active actor. Set QUILT_ACTOR=<id> (or run `quilt start --actor <id>`).\n"));
      return;
    }
    process.stdout.write(
      `${pc.bold(ctx.actorId)}` +
        (ctx.actor ? ` (${ctx.actor.type})` : "") +
        (ctx.session ? pc.dim(`  session ${ctx.session.id}`) : "") +
        "\n",
    );
    if (ctx.source === "current-pointer") {
      const dirtyActors = new Set<string>();
      for (const f of Object.values(store.readOwnership().files)) {
        for (const owner of [...Object.values(f.added), ...Object.values(f.removed)]) dirtyActors.add(owner);
      }
      dirtyActors.delete(ctx.actorId);
      if (dirtyActors.size) {
        process.stdout.write(pc.yellow(`⚠ checkout-global identity; other dirty actors: ${[...dirtyActors].join(", ")} — use --as before mutating\n`));
      }
    }
  });

program
  .command("end")
  .description("End the active session")
  .action(() => {
    const store = requireStore();
    const ctx = activeContext(store);
    if (!ctx.session) {
      process.stdout.write(pc.dim("No active session.\n"));
      return;
    }
    const session = { ...ctx.session, status: "ended" as const, endedAt: nowIso() };
    store.writeSession(session);
    // Drop the active-session pointer so the next command doesn't resolve a
    // stale, already-ended session as the active actor.
    if (store.readCurrentSessionId() === session.id) store.clearCurrentSessionId();
    store.appendLedger({
      ts: nowIso(),
      type: "session.ended",
      actorId: session.actorId,
      sessionId: session.id,
    });
    process.stdout.write(pc.green("✓ ") + `Ended session ${session.id}.\n`);
  });

// The git-guard commands short-circuit before commander and the grammars:
// `hook-bash` fires on EVERY Bash tool call in a wired session and needs no
// symbol parsing. `hook-bash-post` does (ownership keys are symbol-scoped) and
// loads the grammars itself, only once it knows a Quilt repo is involved.
const fastCommand = process.argv[2];
if (fastCommand?.startsWith("hook-")) {
  // Hooks run git unasked, so a repo's own config must not get to launch its
  // fsmonitor program through them. Appended to any GIT_CONFIG_* already set.
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  process.env[`GIT_CONFIG_KEY_${n}`] = "core.fsmonitor";
  process.env[`GIT_CONFIG_VALUE_${n}`] = "false";
  process.env.GIT_CONFIG_COUNT = String(n + 1);
}
if (fastCommand === "hook-bash") {
  void runBashGuard();
} else if (fastCommand === "hook-bash-post") {
  void runBashCapture();
} else if (fastCommand === "git") {
  runGitPassthrough(process.argv.slice(3));
} else if (fastCommand === "hook-git-pre-commit") {
  runPreCommitGuard();
} else {
  // Load the tree-sitter grammars once up front (best-effort, ~20ms) so the
  // synchronous parseSymbols() used inside reconcile has them ready. If init
  // fails, symbol parsing degrades to whole-file claims rather than crashing.
  initSymbols()
    .then(() => program.parseAsync(process.argv))
    .catch((err) => {
      fail(err instanceof Error ? err.message : String(err));
    });
}
