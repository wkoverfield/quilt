// Which repos does a shell command touch? A session often starts in a folder
// ABOVE its repos, so the hook payload's cwd is not a repo and says nothing
// about `cd repo && git add -A`, `git -C repo add -A`, or a heredoc written to
// /abs/repo/file. The Bash hooks resolve from the command text as well as cwd.
//
// This reads the command, it does not run it: variables and substitutions are
// not expanded, and a `cd` inside a subshell is treated as if it persisted.
// Such commands are marked `uncertain`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { configDir } from "./telemetry.js";
import { classifyTokens, shellSegments, type GitMutation } from "./gitguard.js";

export interface CommandTargets {
  /** The command changes directory in a way this reader cannot follow (`cd -`,
   * `popd`, a subshell, an unexpanded variable). A mutation then has to be
   * checked against every repo in `dirs`, not only the one it seems to run in. */
  uncertain: boolean;
  /** Directories the command works in or names a path under, cwd first. */
  dirs: string[];
  /** Index-mutating git invocations and the directory each one runs in. */
  mutations: { dir: string; mutation: GitMutation }[];
  /** `quilt claim` invocations made under an explicitly chosen name. */
  claims: { dir: string; actor: string }[];
}

/** Path-like tokens examined per command. A long heredoc body is mostly prose,
 * and every candidate costs a few filesystem lookups. */
const MAX_PATH_TOKENS = 200;
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

function expand(token: string, dir: string): string | null {
  const t = token
    .replace(/^~(?=\/|$)/, homedir())
    .replace(/^\$(?:HOME\b|\{HOME\})/, homedir());
  if (t === "" || t.includes("$") || t.includes("\0") || t.length > 1024) return null;
  return resolve(dir, t);
}

/** The path a token names, if it looks like one: `/a/b`, `src/x.ts`,
 * `>/a/b`, `--out=/a/b`. */
function pathOf(token: string): string | null {
  const t = token.replace(/^\d*[<>]+&?/, "").replace(/^-{1,2}[\w-]+=/, "");
  if (!t.includes("/") || t.startsWith("-") || t.includes("://")) return null;
  return t;
}

export function commandTargets(command: string, cwd: string): CommandTargets {
  const out: CommandTargets = { uncertain: false, dirs: [cwd], mutations: [], claims: [] };
  let budget = MAX_PATH_TOKENS;

  const walk = (text: string, start: string, depth: number): void => {
    if (/[(`]\s*(?:cd|pushd)\b/.test(text)) out.uncertain = true;
    let dir = start;
    let exported: string | null = null;
    for (const tokens of shellSegments(text)) {
      let i = 0;
      let actor = exported;
      if (tokens[0] === "export") {
        for (const t of tokens.slice(1)) if (t.startsWith("QUILT_ACTOR=")) exported = t.slice(12) || null;
        continue;
      }
      for (; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t.startsWith("QUILT_ACTOR=")) actor = t.slice(12) || null;
        else if (!/^[A-Za-z_]\w*=/.test(t) && !["env", "command", "nohup", "time", "sudo"].includes(t)) break;
      }
      const head = basename(tokens[i] ?? "");
      const rest = tokens.slice(i + 1);

      if (head === "popd") {
        out.uncertain = true;
        continue;
      }
      if (head === "cd" || head === "pushd") {
        if (head === "pushd" || rest.includes("-")) out.uncertain = true;
        const arg = rest.find((t) => !t.startsWith("-"));
        const next = rest.includes("-") ? null : expand(arg ?? homedir(), dir);
        if (next) out.dirs.push((dir = next));
        else out.uncertain = true;
        continue;
      }
      if (SHELLS.has(head) && depth < 3) {
        const c = rest.findIndex((t) => /^-[a-zA-Z]*c$/.test(t));
        if (c >= 0 && rest[c + 1] !== undefined) {
          walk(rest[c + 1]!, dir, depth + 1);
          continue;
        }
      }

      let at = dir;
      const retarget = (to: string): void => {
        const next = expand(to, at);
        if (next) at = next;
        else out.uncertain = true;
      };
      const git = tokens.findIndex((t) => basename(t) === "git");
      if (git >= 0) {
        for (let j = git + 1; j < tokens.length && tokens[j]!.startsWith("-"); j++) {
          const t = tokens[j]!;
          if (t === "-C" || t === "--work-tree") retarget(tokens[++j] ?? "");
          else if (t.startsWith("--work-tree=")) retarget(t.slice(12));
          else if (["-c", "--git-dir", "--namespace", "--exec-path"].includes(t)) j++;
        }
        if (at !== dir) out.dirs.push(at);
      }
      const mutation = classifyTokens(tokens);
      if (mutation) out.mutations.push({ dir: at, mutation });

      if (head === "quilt" && rest.includes("claim")) {
        const as = rest.indexOf("--as");
        // Same precedence as the CLI: the QUILT_ACTOR env var beats --as.
        const name = actor ?? (as >= 0 ? rest[as + 1] : rest.find((t) => t.startsWith("--as="))?.slice(5));
        if (name && !name.includes("$")) out.claims.push({ dir, actor: name });
      }

      for (const t of tokens) {
        if (budget <= 0) break;
        const p = pathOf(t);
        if (p === null) continue;
        budget--;
        const abs = expand(p, dir);
        if (abs) out.dirs.push(abs);
      }
    }
  };
  walk(command, cwd, 0);
  out.dirs = [...new Set(out.dirs)];
  return out;
}

/**
 * The Quilt-initialized repo containing `path`, or null. Walks up to the first
 * `.git` rather than the first `.quilt`: a worktree or vendored repo nested in
 * a Quilt checkout is a different tree and must not be attributed to its host.
 * No subprocess, since this runs for every path a command names.
 */
export function quiltRootOf(path: string): string | null {
  for (let dir = path; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      if (!existsSync(join(dir, ".quilt", "config.json"))) return null;
      try {
        return realpathSync.native(dir);
      } catch {
        return dir;
      }
    }
    if (dirname(dir) === dir) return null;
  }
}

export function quiltRoots(paths: string[]): string[] {
  const roots = new Set<string>();
  for (const p of paths) {
    const root = quiltRootOf(p);
    if (root) roots.add(root);
  }
  return [...roots];
}

// A directory carrying `.quilt/` is not proof the user set Quilt up there: an
// unpacked archive can bring its own, along with a git config that runs programs
// on `git status`. Merely naming a path must not run git inside such a tree, so
// a repo reached that way has to be one where a quilt command was run before.

const knownReposFile = (): string => join(configDir(), "repos.json");

function knownRepos(): string[] {
  try {
    const list: unknown = JSON.parse(readFileSync(knownReposFile(), "utf8"));
    return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

/** Remember the Quilt repo containing `dir` as one the user works in. */
export function registerRepo(dir: string): void {
  try {
    const root = quiltRootOf(dir);
    if (!root) return;
    const known = knownRepos();
    if (known.includes(root)) return;
    mkdirSync(configDir(), { recursive: true });
    const tmp = `${knownReposFile()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...known.filter((r) => existsSync(r)), root], null, 2) + "\n");
    renameSync(tmp, knownReposFile());
  } catch {
    /* best-effort: the repo stays reachable from inside it */
  }
}

/** The repos a command may be coordinated in: the one it runs from, plus any
 * registered repo it reaches into. */
export function targetRoots(targets: CommandTargets, cwd: string): string[] {
  const home = quiltRootOf(cwd);
  const known = new Set(knownRepos());
  return quiltRoots(targets.dirs).filter((root) => root === home || known.has(root));
}

// PostToolUse reports the cwd AFTER the command's own `cd`, so the relative
// paths in the command can no longer be resolved. Pre leaves the repos it
// resolved in a per-call note for Post.

function notePath(actorKey: string, invocationId: string): string {
  const key = createHash("sha256").update(`${actorKey}\n${invocationId}`).digest("hex").slice(0, 32);
  return join(tmpdir(), `quilt-bash-${key}.json`);
}

export function rememberRoots(actorKey: string, invocationId: string, roots: string[]): void {
  try {
    writeFileSync(notePath(actorKey, invocationId), JSON.stringify({ at: Date.now(), roots }), { flag: "wx", mode: 0o600 });
  } catch {
    /* a note already exists for this call, or tmp is unwritable: Post falls back */
  }
}

/** The repos Pre resolved for this call and when, or null without a note. */
export function recallRoots(actorKey: string, invocationId: string): { at: number; roots: string[] } | null {
  const p = notePath(actorKey, invocationId);
  try {
    const note = JSON.parse(readFileSync(p, "utf8")) as { at?: unknown; roots?: unknown };
    if (typeof note.at !== "number" || !Array.isArray(note.roots)) return null;
    return { at: note.at, roots: note.roots.filter((r): r is string => typeof r === "string") };
  } catch {
    return null;
  } finally {
    rmSync(p, { force: true });
  }
}
