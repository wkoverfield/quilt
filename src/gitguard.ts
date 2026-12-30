// Git interception: the shared `.git/index` is process-global mutable state, so
// raw `git add` / `git commit` / `git reset` from one actor operates on every
// other actor's staging area. With one actor that's harmless; with several it
// is how staged work gets committed under the wrong message or silently
// destroyed. This module guards the raw-git path:
//
//   - `quilt hook-bash` (PreToolUse, matcher `Bash`) classifies the command an
//     agent is about to run. Index-mutating git is denied ONLY when 2+ actors
//     have dirty attributed work — a solo actor's raw git can hurt nobody else.
//   - `quilt git -- <args>` is the deliberate escape hatch: it records a ledger
//     event, snapshots the index when the command can destroy it, then runs
//     real git verbatim.
//   - `quilt hook-git-pre-commit` (installed to `.git/hooks/pre-commit`) is the
//     backstop for commits that never crossed an agent hook: it refuses a
//     staged set spanning 2+ actors' lines (the `git add -A` sweep). It cannot
//     catch a commit of a SINGLE actor's staged tree made by someone else —
//     raw git carries no committer identity — which is why the Bash hook, where
//     identity exists, is the primary guard.
//
// Everything here fails open: a broken guard must never brick a shell or a
// commit. Denials are loud; failures are silent allows.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { foldedAuthorship } from "./authorship.js";
import { looksBinary } from "./diff.js";
import { changedLineSets, readWorktree } from "./engine.js";
import { changedPaths, git, headBlobs } from "./git.js";
import { Store } from "./state.js";
import { keyText, symbolsReady } from "./symbols.js";

/** A normalized Pre/PostToolUse payload for the Bash tool. */
export interface BashHookInput {
  command: string;
  cwd: string | null;
  sessionId: string | null;
  agentId: string | null;
  agentType: string | null;
  /** Pairs one call's Pre and Post (tool_use_id when the payload carries it,
   * else a content hash) so capture baselines are consumed by the right call. */
  invocationId: string;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** Normalize a raw Claude Code hook JSON for tool_name "Bash". Null when the
 * payload is any other tool or carries no command. */
export function parseBashHookInput(raw: unknown): BashHookInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (str(o.tool_name) !== "Bash") return null;
  const input = (o.tool_input ?? {}) as Record<string, unknown>;
  const command = str(input.command);
  if (!command) return null;
  const invocationId =
    str(o.tool_use_id) ??
    str(o.tool_call_id) ??
    str(o.hook_event_id) ??
    createHash("sha256").update(command).digest("hex").slice(0, 16);
  return {
    command,
    cwd: str(o.cwd),
    sessionId: str(o.session_id),
    agentId: str(o.agent_id),
    agentType: str(o.agent_type),
    invocationId,
  };
}

// ---------------------------------------------------------------------------
// Command classification
// ---------------------------------------------------------------------------

/** Words that may precede the command word: wrappers and shell keywords. */
export const COMMAND_PREFIXES = new Set([
  "env", "command", "nohup", "time", "sudo",
  "do", "then", "else", "elif", "if", "while", "until", "!", "{",
]);

/** Shell operators that end one simple command and start another. */
const OPERATORS = new Set(["&&", "||", ";", "|", "&", "\n"]);

/**
 * Split a shell command line into simple-command token lists, honoring single
 * and double quotes so `echo "git add"` is one token, not a git invocation.
 * This is a classifier, not a shell: backticks, `$(...)`, and escapes inside
 * words are kept as literal token text. That errs toward seeing MORE git than
 * the shell would run (a `git add` inside `$()` still classifies), which for a
 * guard is the safe direction.
 *
 * Heredoc bodies are data, not commands, and go to `onHeredoc`. A body on a line
 * that also names a shell (`bash <<EOF`, `cat <<EOF | sh`) is segmented as code.
 */
export function shellSegments(command: string, onHeredoc?: (body: string) => void): string[][] {
  const segments: string[][] = [];
  const heredocs: { end: string; tabs: boolean }[] = [];
  let lineStart = 0;
  let tokens: string[] = [];
  let word = "";
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (word !== "") tokens.push(word);
    word = "";
  };
  const endSegment = () => {
    endWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < command.length) {
        // Inside double quotes, backslash-newline is a line continuation and
        // emits NOTHING (POSIX); any other escape emits the escaped character.
        if (command[i + 1] !== "\n") word += command[i + 1];
        i++;
      } else if (c === quote) {
        quote = null;
      } else {
        word += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      // A quote opening mid-word (or an empty '' / "") still ends up in the
      // same token; the empty string must still count as a word.
      if (word === "") word = "\0EMPTY\0";
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      // Backslash-newline is a line continuation: elide both characters, so
      // `git \<newline> commit` still tokenizes as ["git", "commit"]. Routing
      // it through the generic escape would glue the newline into the token
      // and hide the subcommand from classification.
      if (command[i + 1] === "\n") {
        i++;
        continue;
      }
      word += command[++i];
      continue;
    }
    if (c === "<" && command[i + 1] === "<") {
      if (command[i + 2] === "<") {
        word += "<<<"; // a here-string, not a heredoc
        i += 2;
        continue;
      }
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|<>()'"]+))/.exec(command.slice(i, i + 256));
      if (m) {
        endWord();
        heredocs.push({ end: (m[2] ?? m[3] ?? m[4])!, tabs: m[1] === "-" });
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === "\n" && heredocs.length > 0) {
      endSegment();
      const runsShell = /(?:^|[\s;&|(])(?:\S*\/)?(?:sh|bash|zsh|dash)(?=[\s;&|<)]|$)/.test(command.slice(lineStart, i));
      let at = i + 1;
      for (const { end, tabs } of heredocs.splice(0)) {
        const body: string[] = [];
        while (at < command.length) {
          const eol = command.indexOf("\n", at);
          const line = command.slice(at, eol < 0 ? undefined : eol);
          at = eol < 0 ? command.length : eol + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
          body.push(line);
        }
        if (runsShell) segments.push(...shellSegments(body.join("\n"), onHeredoc));
        else onHeredoc?.(body.join("\n"));
      }
      lineStart = at;
      i = at - 1;
      continue;
    }
    if (c === "\n") lineStart = i + 1;
    if (c === "\n" || c === ";" || c === "&" || c === "|") {
      // Coalesce && and || into one operator; either way the segment ends.
      endSegment();
      if ((c === "&" || c === "|") && command[i + 1] === c) i++;
      continue;
    }
    if (c === "(" || c === ")" || c === "`") {
      // Subshell and backtick-substitution delimiters: treat as segment
      // boundaries so `(git add .)` and `` `git add .` `` still classify.
      endSegment();
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      continue;
    }
    word += c;
  }
  endSegment();
  // Restore explicit empty-string words.
  return segments.map((seg) => seg.map((t) => t.replace(/\0EMPTY\0/g, "")));
}

/** A git invocation the guard cares about. */
export interface GitMutation {
  /** the git subcommand, e.g. "add", "commit", "reset". */
  sub: string;
  /** true when the command can discard index state (reset/stash/read-tree/
   * checkout-with-pathspec) and deserves a write-tree snapshot first. */
  destroysIndex: boolean;
}

/** git global options that take a separate argument value. */
const GIT_GLOBAL_OPTS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** Subcommands that always write the shared index. */
const ALWAYS_MUTATING = new Set(["add", "commit", "reset", "rm", "mv", "update-index", "read-tree"]);

/** Subcommands whose allowed form can still destroy staged state. */
const INDEX_DESTROYING = new Set(["reset", "read-tree"]);

/** stash subcommands that only read stash state. */
const STASH_READ_ONLY = new Set(["list", "show"]);

/** stash subcommands that delete stash entries without touching the index. */
const STASH_DROPPING = new Set(["drop", "clear"]);

/**
 * Classify one simple command's tokens. Returns the mutation when this is an
 * index-mutating git invocation, null otherwise (not git, or read-only git).
 *
 * Scope is deliberately the index-mutating set: add, commit, reset, stash,
 * rm, mv, update-index, read-tree, `restore --staged`, `apply --cached|--index`,
 * and `checkout` only in its pathspec form (`checkout -- <path>` writes index
 * and worktree; branch switching is a coordination event, not an index race,
 * and stays out of scope).
 */
export function classifyTokens(tokens: string[]): GitMutation | null {
  let i = 0;
  // Skip leading env assignments (FOO=bar git ...) and benign wrappers.
  while (i < tokens.length) {
    const t = tokens[i] ?? "";
    if (!(/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || COMMAND_PREFIXES.has(t))) break;
    i++;
  }
  const head = tokens[i];
  if (head === undefined) return null;
  const base = head.replace(/\\/g, "/").split("/").pop() ?? head;
  // A shell wrapper carrying a command string: `sh -c "git add ."`. The whole
  // quoted command is one token; classify it recursively so wrapping git in a
  // subshell doesn't slip past the guard.
  if (base === "sh" || base === "bash" || base === "zsh" || base === "dash") {
    for (let j = i + 1; j < tokens.length; j++) {
      const t = tokens[j] ?? "";
      if (/^-[a-zA-Z]*c$/.test(t)) {
        const inner = tokens[j + 1];
        return inner === undefined ? null : classifyCommand(inner);
      }
      if (!t.startsWith("-")) break; // a script path, not a -c string
    }
    return null;
  }
  // `xargs [flags] git ...`: skip xargs and its leading flags, classify what
  // it would run.
  if (base === "xargs") {
    let j = i + 1;
    while (j < tokens.length && (tokens[j] ?? "").startsWith("-")) j++;
    return classifyTokens(tokens.slice(j));
  }
  if (base !== "git") return null;
  i++;
  // Skip git's global options to find the subcommand.
  while (i < tokens.length) {
    const t = tokens[i] ?? "";
    if (!t.startsWith("-")) break;
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(t)) i += 2;
    else i += 1; // -P, --no-pager, --git-dir=x, -c k=v (inline forms)
  }
  const sub = tokens[i];
  if (sub === undefined) return null;
  const rest = tokens.slice(i + 1);
  if (sub === "stash") {
    // Granular: `stash list`/`show` only read; `drop`/`clear` delete stash
    // entries (another actor's parked work) without touching the index;
    // everything else (push/pop/apply/save/branch/bare) rewrites the index.
    const stashSub = rest[0] ?? "";
    if (STASH_READ_ONLY.has(stashSub)) return null;
    if (STASH_DROPPING.has(stashSub)) return { sub: `stash ${stashSub}`, destroysIndex: false };
    return { sub: stashSub ? `stash ${stashSub}` : "stash", destroysIndex: true };
  }
  if (ALWAYS_MUTATING.has(sub)) {
    // Dry-run previews write nothing. `-n` means dry-run for add/rm/mv, but
    // for commit it is --no-verify, so only the long flag exempts commit.
    if (rest.includes("--dry-run")) return null;
    if (sub !== "commit" && rest.some((t) => /^-[a-zA-Z]*n/.test(t))) return null;
    return { sub, destroysIndex: INDEX_DESTROYING.has(sub) };
  }
  if (sub === "restore" && rest.some((t) => t === "--staged" || /^-[a-zA-Z]*S/.test(t))) {
    return { sub: "restore --staged", destroysIndex: true };
  }
  if (sub === "apply" && rest.some((t) => t === "--cached" || t === "--index")) {
    return { sub: `apply ${rest.includes("--cached") ? "--cached" : "--index"}`, destroysIndex: false };
  }
  if (sub === "checkout" && rest.includes("--")) {
    return { sub: "checkout -- <paths>", destroysIndex: true };
  }
  return null;
}

/** First index-mutating git invocation in a command line, or null. */
export function classifyCommand(command: string): GitMutation | null {
  for (const seg of shellSegments(command)) {
    const m = classifyTokens(seg);
    if (m) return m;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dirty-actor census
// ---------------------------------------------------------------------------

/**
 * Distinct actors with attributed work on paths git currently sees as dirty.
 * Reads ownership + the authorship fold and intersects with `git status` — no
 * reconcile, so it is cheap enough for a hook and never takes the store lock.
 * The state files keep attribution for lines since committed or reverted, so an
 * actor counts only while a line it is recorded for is still in the diff.
 */
export function dirtyActors(store: Store): string[] {
  const paths = changedPaths(store.paths.repoRoot);
  return [...new Set([...uncommittedActors(store, paths).values()].flat())].sort();
}

/** Who has uncommitted lines in each of `paths`. Await initSymbols() first:
 * without the grammars, lines are matched by text alone and may over-count. */
function uncommittedActors(store: Store, paths: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (paths.length === 0) return out;
  const wanted = new Set(paths);
  // path -> [actor, line key] pairs per side of the diff
  const recorded = new Map<string, { added: [string, string][]; removed: [string, string][] }>();
  const at = (path: string) => {
    let r = recorded.get(path);
    if (!r) recorded.set(path, (r = { added: [], removed: [] }));
    return r;
  };
  for (const [path, file] of Object.entries(store.readOwnership().files)) {
    if (!wanted.has(path)) continue;
    for (const [key, actor] of Object.entries(file.added)) at(path).added.push([actor, key]);
    for (const [key, actor] of Object.entries(file.removed)) at(path).removed.push([actor, key]);
  }
  for (const [path, byKey] of foldedAuthorship(store)) {
    if (!wanted.has(path)) continue;
    for (const [key, actor] of byKey) at(path).added.push([actor, key]);
  }
  const heads = headBlobs(store.paths.repoRoot, [...recorded.keys()]);
  for (const [path, r] of recorded) {
    const diff = changedKeys(store.paths.repoRoot, path, heads.get(path) ?? null);
    const actors = new Set<string>();
    for (const side of ["added", "removed"] as const) {
      for (const [actor, key] of r[side]) {
        if (!diff || diff[side](key)) actors.add(actor); // no text diff: count them
      }
    }
    if (actors.size > 0) out.set(path, [...actors].sort());
  }
  return out;
}

/** The line keys a path's uncommitted diff adds and removes, or null when it has
 * no text diff. Before the grammars load, keys carry no symbol: compare texts. */
function changedKeys(repoRoot: string, path: string, head: string | null) {
  const current = readWorktree(repoRoot, path);
  if ((head !== null && looksBinary(head)) || (current !== null && looksBinary(current))) return null;
  const { added, removed } = changedLineSets(path, head, current);
  if (symbolsReady()) return { added: (k: string) => added.has(k), removed: (k: string) => removed.has(k) };
  const texts = (keys: Set<string>) => new Set([...keys].map(keyText));
  const [a, r] = [texts(added), texts(removed)];
  return { added: (k: string) => a.has(keyText(k)), removed: (k: string) => r.has(keyText(k)) };
}

/**
 * How much of the currently git-dirty tree the attribution record can actually
 * see. The census above counts ATTRIBUTED work, and attribution is edit-time:
 * writes made through bash (heredocs, sed, patch, codegen scripts) are
 * invisible unless the actor claimed the files first. A checkout can therefore
 * be full of several actors' work while the census sees fewer than two actors
 * — the guard would stand down exactly when it is needed. This measurement is
 * what lets the hook and doctor say so out loud instead of passing silently.
 */
export interface AttributionCoverage {
  /** paths git currently sees as dirty (excluding .quilt). */
  dirty: number;
  /** dirty paths carrying at least one attributed line. */
  attributed: number;
  /** registered actors — a proxy for "this checkout hosts agents". */
  registeredActors: number;
}

export function attributionCoverage(store: Store): AttributionCoverage {
  const dirtyPaths = changedPaths(store.paths.repoRoot);
  const covered = new Set<string>();
  const ownership = store.readOwnership();
  for (const [path, file] of Object.entries(ownership.files)) {
    if (Object.keys(file.added).length > 0 || Object.keys(file.removed).length > 0) covered.add(path);
  }
  for (const [path, byKey] of foldedAuthorship(store)) {
    if (byKey.size > 0) covered.add(path);
  }
  const attributed = dirtyPaths.filter((p) => covered.has(p)).length;
  return { dirty: dirtyPaths.length, attributed, registeredActors: store.readActors().length };
}

/** True when the checkout looks multi-agent but attribution is dark enough
 * that the dirty-actor census cannot be trusted: several actors registered,
 * a substantially dirty tree, and none of it attributed. */
export function captureLooksDark(c: AttributionCoverage): boolean {
  return c.registeredActors >= 2 && c.dirty >= 5 && c.attributed === 0;
}

/** The warning surfaced when a mutating git command is allowed only because
 * capture is dark. Not a denial: with no attribution, `quilt commit --mine`
 * has nothing to commit either, so blocking would trap the actor. */
export function darkCaptureWarning(c: AttributionCoverage): string {
  return (
    `Quilt: ${c.dirty} dirty files carry no attribution while ${c.registeredActors} actors are registered here. ` +
    `Capture may be dark (edits made via bash scripts are not captured unless the files were claimed first), ` +
    `so Quilt cannot tell whose work raw git would sweep up. Run \`quilt doctor\`, and claim files before editing them outside the native edit tools.`
  );
}

/** The PreToolUse denial text. CLI register: state the stakes, then the safe
 * path, then the deliberate override. */
export function denyReason(mutation: GitMutation, actors: string[]): string {
  return (
    `Quilt: ${actors.length} actors have uncommitted work in this checkout ` +
    `(${actors.join(", ")}). Raw \`git ${mutation.sub}\` operates on the SHARED git index: ` +
    `it can commit their staged work under your message or destroy their staging. ` +
    `Commit your own lines with \`quilt commit --mine -m "<message>"\` (no staging needed). ` +
    `If you deliberately need raw git here, run \`quilt git -- ${mutation.sub} ...\` — it is recorded and snapshots the index first.`
  );
}

/** Actors named in the state files. Runs no git, so it includes actors whose
 * work is already committed; `dirtyActors` is the exact answer. */
export function namedActors(store: Store): string[] {
  const named = new Set<string>();
  for (const file of Object.values(store.readOwnership().files)) {
    for (const side of [file.added, file.removed]) for (const a of Object.values(side)) named.add(a);
  }
  for (const byKey of foldedAuthorship(store).values()) for (const a of byKey.values()) named.add(a);
  return [...named];
}

/** Known repos holding two or more actors' uncommitted work. Reads the state
 * files first, so idle repos cost no git subprocess. */
export function sharedRepos(roots: string[]): { root: string; actors: string[] }[] {
  const out: { root: string; actors: string[] }[] = [];
  for (const root of roots) {
    const store = new Store(root);
    if (!store.initialized) continue;
    if (namedActors(store).length < 2) continue;
    const actors = dirtyActors(store);
    if (actors.length >= 2) out.push({ root, actors });
  }
  return out;
}

export function unknownRepoReason(mutation: GitMutation, root: string): string {
  return (
    `Quilt: ${root} has recorded work from several actors, but no quilt command has run there on this ` +
    `machine, so \`git ${mutation.sub}\` could not be checked. Run \`cd ${root} && quilt status\` once, then retry.`
  );
}

export function hiddenTargetReason(mutation: GitMutation, shared: { root: string; actors: string[] }[]): string {
  return (
    `Quilt: cannot tell which folder this \`git ${mutation.sub}\` runs in (it comes from a variable or ` +
    `substitution), and several actors have uncommitted work in ${shared.map((s) => s.root).join(", ")}. ` +
    `Re-run it with the full path written out: \`cd /full/path && git ${mutation.sub} ...\`. ` +
    `In a checkout listed here, commit with \`quilt commit --mine -m "<message>"\` instead.`
  );
}

// ---------------------------------------------------------------------------
// Index snapshots
// ---------------------------------------------------------------------------

/** Ring size: enough to recover any recent reset without growing unbounded. */
export const SNAPSHOT_RING = 20;

export interface IndexSnapshot {
  ts: string;
  /** the tree sha `git write-tree` produced from the index at snapshot time. */
  tree: string;
  /** what was about to run, for the human reading the ring later. */
  context: string;
}

function snapshotsPath(store: Store): string {
  return join(store.paths.repoRoot, ".quilt", "index-snapshots.jsonl");
}

/**
 * Snapshot the current shared index as a tree object before a destructive
 * command runs. `git write-tree` persists the tree (and the blobs `git add`
 * already wrote) into the object database, so the staging selection survives
 * the reset and `git read-tree <sha>` restores it. Returns the tree sha, or
 * null when the index cannot be written (e.g. unmerged entries) — the guard
 * never blocks on its own bookkeeping.
 */
export function recordIndexSnapshot(store: Store, context: string): string | null {
  try {
    const res = git(["write-tree"], { cwd: store.paths.repoRoot, check: false });
    if (res.status !== 0) return null;
    const tree = res.stdout.trim();
    if (!tree) return null;
    const entry: IndexSnapshot = { ts: new Date().toISOString(), tree, context };
    const p = snapshotsPath(store);
    // Append-only: concurrent hooks (the exact multi-actor scenario this guard
    // exists for) must never lose each other's entries to a read-modify-write.
    // The ring bound is enforced on read; the file is compacted only when it
    // grows well past the ring, where losing a concurrent OLD entry is
    // harmless because only the newest SNAPSHOT_RING entries are ever served.
    appendFileSync(p, JSON.stringify(entry) + "\n");
    try {
      const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
      if (lines.length > SNAPSHOT_RING * 5) {
        writeFileSync(p, lines.slice(lines.length - SNAPSHOT_RING).join("\n") + "\n");
      }
    } catch {
      /* compaction is best-effort */
    }
    return tree;
  } catch {
    return null;
  }
}

/** The newest SNAPSHOT_RING snapshots, oldest first. Unparseable lines are skipped. */
export function readIndexSnapshots(store: Store): IndexSnapshot[] {
  const p = snapshotsPath(store);
  if (!existsSync(p)) return [];
  const out: IndexSnapshot[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as IndexSnapshot;
      if (parsed && typeof parsed.tree === "string") out.push(parsed);
    } catch {
      /* skip */
    }
  }
  return out.slice(Math.max(0, out.length - SNAPSHOT_RING));
}

// ---------------------------------------------------------------------------
// Pre-commit backstop
// ---------------------------------------------------------------------------

/** Env var the passthrough sets so its own `git commit` is not re-refused. */
export const PASSTHROUGH_ENV = "QUILT_GIT_PASSTHROUGH";

/** Exit code `hook-git-pre-commit` uses for an actual refusal. The shim honors
 * ONLY this code: any other failure — including an older installed quilt that
 * does not know the command and exits 1 — reads as "no verdict" and the commit
 * proceeds. Without this distinction, version skew between the shim and the
 * installed CLI would fail closed and block every commit. */
export const REFUSAL_EXIT = 65;

/**
 * Owners of the currently staged set: actor -> staged files carrying that
 * actor's attributed lines. Per-file granularity — enough to catch a sweep
 * (`git add -A` on a multi-actor tree) without re-deriving per-line hunks at
 * commit time.
 */
export function stagedActorSpan(store: Store): Map<string, string[]> {
  // -z: NUL-delimited, so non-ASCII paths come back verbatim instead of
  // C-quoted and actually match the plain-text keys in ownership/authorship.
  const res = git(["diff", "--cached", "--name-only", "--no-renames", "-z"], {
    cwd: store.paths.repoRoot,
    check: false,
  });
  if (res.status !== 0) return new Map();
  const staged = new Set(res.stdout.split("\0").filter(Boolean));
  if (staged.size === 0) return new Map();
  const byActor = new Map<string, Set<string>>();
  const add = (actor: string, path: string) => {
    (byActor.get(actor) ?? byActor.set(actor, new Set()).get(actor)!).add(path);
  };
  for (const [path, actors] of uncommittedActors(store, [...staged])) {
    for (const actor of actors) add(actor, path);
  }
  return new Map([...byActor.entries()].map(([a, files]) => [a, [...files].sort()]));
}

/** The pre-commit refusal text, listing each actor's staged files. */
export function preCommitRefusal(span: Map<string, string[]>): string {
  const lines = [...span.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([actor, files]) => `  ${actor}: ${files.join(", ")}`);
  return (
    `quilt: the staged set spans ${span.size} actors' uncommitted work:\n` +
    lines.join("\n") +
    "\n" +
    "Committing it would land their lines under this commit's message.\n" +
    'Commit only your own lines with `quilt commit --mine -m "<message>"`,\n' +
    "or run the commit deliberately with `quilt git -- commit ...` (recorded).\n"
  );
}

// ---------------------------------------------------------------------------
// Pre-commit hook installation
// ---------------------------------------------------------------------------

/**
 * The directory git will actually consult for hooks. `--git-path hooks`
 * resolves both `core.hooksPath` (husky, lefthook, pre-commit framework) and
 * worktrees (where `.git` is a file, not a directory) — installing to a
 * hardcoded `.git/hooks` in either case would report success while git never
 * runs the shim. Falls back to `.git/hooks` only if git itself is unrunnable.
 */
export function hooksDirFor(root: string): string {
  const res = git(["rev-parse", "--git-path", "hooks"], { cwd: root, check: false });
  const p = res.status === 0 ? res.stdout.trim() : "";
  return p ? resolve(root, p) : join(root, ".git", "hooks");
}

/** Marker identifying the shim as Quilt's; bump the version to force reinstall. */
export const PRE_COMMIT_MARKER = "# quilt pre-commit shim v1";

/** A pre-existing non-quilt pre-commit hook is preserved here and chained. */
export const CHAINED_HOOK_NAME = "pre-commit.local";

/**
 * The shim `quilt setup` installs at `.git/hooks/pre-commit`. Fail-open by
 * construction: when `quilt` is not on PATH (GUI clients with a minimal env)
 * the check is skipped rather than failing the commit. A pre-existing hook,
 * preserved as `pre-commit.local`, runs after the quilt check passes.
 */
export const PRE_COMMIT_SHIM = `#!/bin/sh
${PRE_COMMIT_MARKER}
# Installed by \`quilt setup\` (re-verified on every run; \`quilt doctor\` checks it).
# Refuses a commit whose staged set spans multiple actors' uncommitted work.
# Only exit ${REFUSAL_EXIT} is a refusal; any other failure (quilt missing, an older
# quilt without this command) must NOT block the commit.
if command -v quilt >/dev/null 2>&1; then
  # stderr silenced: an older quilt prints "unknown command" there; the refusal
  # itself comes on stdout from the current CLI.
  quilt hook-git-pre-commit 2>/dev/null
  if [ $? -eq ${REFUSAL_EXIT} ]; then exit 1; fi
fi
hookdir=$(dirname "$0")
if [ -x "$hookdir/${CHAINED_HOOK_NAME}" ]; then
  "$hookdir/${CHAINED_HOOK_NAME}" "$@" || exit $?
fi
exit 0
`;

export interface PreCommitInstallResult {
  action: "create" | "update" | "skip";
  detail: string;
}

/** Is Quilt's shim (any version) present at the effective pre-commit hook? */
export function preCommitInstalled(root: string): boolean {
  const p = join(hooksDirFor(root), "pre-commit");
  if (!existsSync(p)) return false;
  try {
    return readFileSync(p, "utf8").includes("quilt pre-commit shim");
  } catch {
    return false;
  }
}

/** Is the CURRENT shim installed? Compares content, not the marker, so any
 * shim change redeploys on the next `quilt setup` without a marker bump. */
export function preCommitCurrent(root: string): boolean {
  const p = join(hooksDirFor(root), "pre-commit");
  if (!existsSync(p)) return false;
  try {
    return readFileSync(p, "utf8") === PRE_COMMIT_SHIM;
  } catch {
    return false;
  }
}

/**
 * Install (or re-verify) the pre-commit shim. A pre-existing hook that is not
 * Quilt's is preserved as `pre-commit.local` and chained after the check; if
 * that name is already taken by something else, nothing is touched and the
 * result says so. Idempotent: a current shim is a skip.
 */
export function installPreCommitHook(root: string, dryRun: boolean): PreCommitInstallResult {
  const hooksDir = hooksDirFor(root);
  const hookPath = join(hooksDir, "pre-commit");
  const chainedPath = join(hooksDir, CHAINED_HOOK_NAME);
  const exists = existsSync(hookPath);
  if (exists && preCommitCurrent(root)) {
    return { action: "skip", detail: "pre-commit guard already installed" };
  }
  let action: PreCommitInstallResult["action"];
  let detail: string;
  if (!exists) {
    action = "create";
    detail = "install the pre-commit guard (multi-actor staged sets are refused)";
  } else if (preCommitInstalled(root)) {
    action = "update";
    detail = "update the pre-commit guard to the current version";
  } else if (existsSync(chainedPath)) {
    return {
      action: "skip",
      detail: `left untouched — an existing pre-commit hook is present and ${CHAINED_HOOK_NAME} is taken; chain \`quilt hook-git-pre-commit\` into it by hand`,
    };
  } else {
    action = "update";
    detail = `install the pre-commit guard (existing hook preserved as ${CHAINED_HOOK_NAME}, still runs)`;
  }
  if (dryRun) return { action, detail };
  try {
    mkdirSync(hooksDir, { recursive: true });
    if (exists && !preCommitInstalled(root) && !existsSync(chainedPath)) {
      renameSync(hookPath, chainedPath);
    }
    writeFileSync(hookPath, PRE_COMMIT_SHIM);
    chmodSync(hookPath, 0o755);
    return { action, detail };
  } catch (e) {
    return { action: "skip", detail: `could not install pre-commit guard (${(e as Error).message})` };
  }
}

/** Append a guard event to the ledger without throwing. Defaults to the
 * passthrough type; pass `type` in the event to record something else. */
export function logGuardEvent(store: Store, event: Record<string, unknown>): void {
  try {
    store.appendLedger({ ts: new Date().toISOString(), type: "git.passthrough", ...event });
  } catch {
    /* bookkeeping must not block the command */
  }
}
