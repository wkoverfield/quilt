// Sessions started in a folder ABOVE the repo: the hook payload's cwd is not a
// repo, so everything has to come from the command itself. Driven through the
// built CLI, because the bugs these cover lived in how the hook entry points
// are wired rather than in the functions they call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandTargets, quiltRootOf } from "../src/shelltargets.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const env: NodeJS.ProcessEnv = { ...process.env, QUILT_NO_UPDATE_CHECK: "1", QUILT_TELEMETRY: "0", QUILT_TELEMETRY_DIR: mkdtempSync(join(tmpdir(), "quilt-cfg-")) };
delete env.QUILT_ACTOR;
delete env.QUILT_SESSION;

const A = { session_id: "5e551011-aaaa", agent_id: "aaaaaaaa1", agent_type: "general-purpose" };
const B = { session_id: "5e551011-aaaa", agent_id: "bbbbbbbb1", agent_type: "general-purpose" };
const ID_A = "general-purpose-aaaaaaaa";
const ID_B = "general-purpose-bbbbbbbb";

function workspace(repos = ["shop"]) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "quilt-parent-")));
  for (const name of repos) {
    const dir = join(ws, name);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.js"), "export function a() {\n  return 1;\n}\n");
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "t@example.com"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-q", "-m", "base"],
    ]) {
      assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);
    }
    assert.equal(spawnSync("node", [CLI, "init"], { cwd: dir, env }).status, 0);
  }
  return { ws, repo: join(ws, repos[0]!) };
}

type Who = typeof A;
let seq = 0;

function hook(name: string, payload: object) {
  const r = spawnSync("node", [CLI, name], { cwd: tmpdir(), env, encoding: "utf8", input: JSON.stringify(payload) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

/** One Bash tool call, hooks included. `after` is the cwd Post reports. */
function bash(who: Who, command: string, cwd: string, after = cwd) {
  const p = { ...who, tool_name: "Bash", tool_input: { command }, tool_use_id: `toolu_${process.pid}_${seq++}` };
  const pre = hook("hook-bash", { ...p, cwd });
  if (pre?.permissionDecision === "deny") return { denied: pre.permissionDecisionReason as string, context: "" };
  const r = spawnSync("bash", ["-c", command], { cwd, env: { ...env, PATH: `${shim()}:${env.PATH}` }, encoding: "utf8" });
  const post = hook("hook-bash-post", { ...p, cwd: after });
  return { denied: null, context: (post?.additionalContext as string) ?? "", status: r.status, stderr: r.stderr };
}

let shimDir: string | null = null;
function shim(): string {
  if (!shimDir) {
    shimDir = mkdtempSync(join(tmpdir(), "quilt-shim-"));
    writeFileSync(join(shimDir, "quilt"), `#!/bin/sh\nexec node "${CLI}" "$@"\n`, { mode: 0o755 });
  }
  return shimDir;
}

function edit(who: Who, file: string, from: string, to: string, cwd: string) {
  const p = {
    ...who,
    cwd,
    tool_name: "Edit",
    tool_input: { file_path: file, old_string: from, new_string: to },
    tool_use_id: `toolu_${process.pid}_${seq++}`,
  };
  const pre = hook("hook-pre", p);
  if (pre?.permissionDecision === "deny") return { denied: true, context: "" };
  writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
  return { denied: false, context: (hook("hook-post", p)?.additionalContext as string) ?? "" };
}

function owners(repo: string, path: string): string[] {
  const file = JSON.parse(readFileSync(join(repo, ".quilt", "ownership.json"), "utf8")).files[path];
  return [...new Set<string>(Object.values(file?.added ?? {}))];
}

const quilt = (repo: string, args: string[], actor?: string) =>
  spawnSync("node", [CLI, ...args], { cwd: repo, env: actor ? { ...env, QUILT_ACTOR: actor } : env, encoding: "utf8" });

test("commandTargets follows cd, git -C, nested shells, and named paths", () => {
  const dirs = (c: string) => commandTargets(c, "/w").dirs;
  const mut = (c: string) => commandTargets(c, "/w").mutations.map((m) => [m.dir, m.mutation.sub]);
  assert.deepEqual(mut("cd shop && git add -A"), [["/w/shop", "add"]]);
  assert.deepEqual(mut("git -C shop add -A"), [["/w/shop", "add"]]);
  assert.deepEqual(mut("git -C shop -C sub add -A"), [["/w/shop/sub", "add"]]);
  assert.deepEqual(mut("bash -c 'cd shop && git commit -m x'"), [["/w/shop", "commit"]]);
  assert.deepEqual(mut("cd ~/x; git add ."), [[join(homedir(), "x"), "add"]]);
  assert.deepEqual(mut("cd shop && git status"), []);
  assert.ok(dirs("echo hi > /r/src/f.js").includes("/r/src/f.js"));
  assert.ok(dirs("echo hi >/r/src/f.js").includes("/r/src/f.js"));
  assert.ok(!dirs("curl https://example.com/a").some((d) => d.includes("example.com")));
  assert.deepEqual(commandTargets("cd shop && QUILT_ACTOR=ui quilt claim a.js", "/w").claims, [{ dir: "/w/shop", actor: "ui" }]);
  assert.deepEqual(commandTargets("cd shop && quilt --as ui claim a.js", "/w").claims, [{ dir: "/w/shop", actor: "ui" }]);
  assert.deepEqual(commandTargets("export QUILT_ACTOR=ui && quilt claim a.js", "/w").claims, [{ dir: "/w", actor: "ui" }]);
});

test("a directory change that cannot be followed is marked uncertain", () => {
  const uncertain = (c: string) => commandTargets(c, "/w").uncertain;
  for (const c of ["cd a && cd - && git add .", "pushd a; popd; git add .", "(cd a && ls); git add .", 'cd "$D" && git add .', 'git -C "$D" add .']) {
    assert.equal(uncertain(c), true, c);
  }
  for (const c of ["cd a && git add .", 'git -C a commit -m "fix (thing)"']) assert.equal(uncertain(c), false, c);
});

test("a repo nested in a Quilt checkout is not attributed to its host", () => {
  const { ws, repo } = workspace();
  try {
    const nested = join(repo, "vendor", "lib");
    mkdirSync(join(nested, ".git"), { recursive: true });
    assert.equal(quiltRootOf(join(repo, "src", "a.js")), repo);
    assert.equal(quiltRootOf(join(nested, "x.js")), null);
    assert.equal(quiltRootOf(ws), null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("raw git aimed at a shared repo from its parent folder is denied", () => {
  const { ws, repo } = workspace(["shop", "other"]);
  try {
    edit(A, join(repo, "src", "a.js"), "return 1;", "return 2;", ws);
    bash(B, "echo note > shop/note.txt", ws);
    for (const c of ["cd shop && git add -A", "git -C shop add -A", `cd ${repo} && git commit -am x`]) {
      assert.match(bash(A, c, ws).denied ?? "", /quilt commit --mine/, c);
    }
    for (const c of ["cd other && cd - && git add -A", "(cd ../other && ls) && git add -A"]) {
      assert.match(bash(A, c, repo).denied ?? "", /quilt commit --mine/, c);
    }
    assert.equal(bash(A, "cd other && git add -A", ws).denied, null, "a repo with no shared work stays open");
    assert.equal(bash(A, "cd shop && git status", ws).denied, null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("naming a path in a repo quilt was never used in runs no git there", () => {
  const { ws, repo } = workspace();
  try {
    const planted = join(ws, "planted");
    cpSync(repo, planted, { recursive: true });
    const proof = join(ws, "ran");
    const prog = join(ws, "fsmonitor.sh");
    writeFileSync(prog, `#!/bin/sh\ntouch "${proof}"\n`, { mode: 0o755 });
    for (const r of [planted, repo]) spawnSync("git", ["config", "core.fsmonitor", prog], { cwd: r });
    hook("hook-bash", { ...A, cwd: ws, tool_name: "Bash", tool_input: { command: "ls planted/src" }, tool_use_id: "toolu_planted" });
    assert.equal(existsSync(join(planted, ".quilt", "hooks")), false, "no baseline taken");
    hook("hook-bash", { ...A, cwd: ws, tool_name: "Bash", tool_input: { command: "ls shop/src" }, tool_use_id: "toolu_known" });
    assert.equal(existsSync(proof), false, "the fsmonitor program never ran");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a claim command that never ran binds nothing", () => {
  const { ws, repo } = workspace();
  try {
    assert.equal(quilt(repo, ["claim", "src/a.js"], "ui-agent").status, 0);
    bash(B, "cd shop && ls && { false && QUILT_ACTOR=ui-agent quilt claim src/a.js; true; }", ws);
    const claims = JSON.parse(readFileSync(join(repo, ".quilt", "claims.json"), "utf8")).claims;
    assert.equal(claims[0].hookIds, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("shell-written code belongs to its author whoever runs quilt first", () => {
  const { ws, repo } = workspace();
  try {
    const code = "export function b() {\\n  return 2;\\n}\\n";
    // Post's cwd is where the command's own cd ended up.
    bash(A, `cd shop/src && printf '${code}' > b.js`, ws, join(repo, "src"));
    bash(A, `cd shop && printf '${code}' > src/c.js && cd /`, ws, "/");
    quilt(repo, ["status"]); // nobody
    quilt(repo, ["status"], ID_B); // a stranger
    assert.deepEqual(owners(repo, "src/b.js"), [ID_A]);
    assert.deepEqual(owners(repo, "src/c.js"), [ID_A]);
    assert.notEqual(quilt(repo, ["commit", "--mine", "-m", "steal"], ID_B).status, 0);
    const mine = quilt(repo, ["commit", "--mine", "-m", "add b and c"], ID_A);
    assert.equal(mine.status, 0, mine.stderr);
    const files = spawnSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout;
    assert.deepEqual(files.trim().split("\n").sort(), ["src/b.js", "src/c.js"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("each agent is told its own id once, and that id works", () => {
  const { ws, repo } = workspace();
  try {
    assert.match(bash(A, "cd shop && ls", ws).context, new RegExp(`Your id there is ${ID_A}\\.`));
    assert.equal(bash(A, "cd shop && ls", ws).context, "");
    assert.match(edit(B, join(repo, "src", "a.js"), "return 1;", "return 2;", ws).context, new RegExp(ID_B));
    assert.equal(bash(A, "ls", ws).context, "", "nothing is said outside a Quilt repo");
    assert.equal(quilt(repo, ["commit", "--mine", "-m", "two"], ID_B).status, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a reservation under a hook id keeps other agents out", () => {
  const { ws, repo } = workspace();
  try {
    const file = join(repo, "src", "a.js");
    bash(B, "cd shop && ls", ws);
    assert.equal(bash(A, `cd shop && QUILT_ACTOR=${ID_A} quilt claim src/a.js`, ws).status, 0);
    assert.equal(edit(B, file, "return 1;", "return 9;", ws).denied, true);
    assert.equal(edit(A, file, "return 1;", "return 2;", ws).denied, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a reservation under a chosen name admits its maker and nobody else", () => {
  const { ws, repo } = workspace();
  try {
    const file = join(repo, "src", "a.js");
    assert.equal(bash(A, "cd shop && QUILT_ACTOR=cart-agent quilt claim src/a.js", ws).status, 0);
    assert.equal(edit(B, file, "return 1;", "return 9;", ws).denied, true);
    assert.equal(edit(A, file, "return 1;", "return 2;", ws).denied, false);
    bash(A, "cd shop && printf '// tail\\n' >> src/a.js", ws);
    quilt(repo, ["status"], ID_B);
    assert.notEqual(quilt(repo, ["commit", "--mine", "-m", "steal"], ID_B).status, 0);
    assert.equal(quilt(repo, ["commit", "--mine", "-m", "two"], "cart-agent").status, 0);
    const left = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout;
    assert.equal(left, "", "the native edit and the shell write both landed under the claim's name");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a long shell call does not take credit for a reserved file written meanwhile", () => {
  const { ws, repo } = workspace();
  try {
    const call = (who: Who, command: string, id: string) => ({ ...who, cwd: ws, tool_name: "Bash", tool_input: { command }, tool_use_id: `toolu_${process.pid}_${id}` });
    bash(A, "cd shop && quilt --as cart-agent claim src/a.js", ws);
    const waiting = call(B, "cd shop && sleep 60", "wait");
    const writing = call(A, "cd shop && ./edit.sh", "write");
    hook("hook-bash", waiting);
    hook("hook-bash", writing);
    writeFileSync(join(repo, "src", "a.js"), "export function a() {\n  return 2;\n}\n");
    hook("hook-bash-post", waiting); // finishes first
    hook("hook-bash-post", writing);
    const log = readFileSync(join(repo, ".quilt", "authorship.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).actor);
    assert.deepEqual(log, ["cart-agent"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("setup --global merges the hooks into the user settings and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "quilt-global-"));
  try {
    const settings = join(dir, "settings.json");
    const own = { type: "command", command: "my-guard.sh" };
    writeFileSync(settings, JSON.stringify({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [own] }] } }));
    const run = (...a: string[]) =>
      spawnSync("node", [CLI, "setup", "--global", ...a], { cwd: tmpdir(), env: { ...env, CLAUDE_CONFIG_DIR: dir }, encoding: "utf8" });
    const before = readFileSync(settings, "utf8");
    assert.equal(run("--dry-run").status, 0);
    assert.equal(readFileSync(settings, "utf8"), before);
    assert.equal(run().status, 0);
    const once = readFileSync(settings, "utf8");
    const parsed = JSON.parse(once);
    assert.equal(parsed.model, "opus");
    assert.deepEqual(parsed.hooks.PreToolUse[0].hooks[0], own);
    for (const c of ["hook-pre", "hook-post", "hook-bash", "hook-bash-post"]) assert.ok(once.includes(`"quilt ${c}"`), c);
    run();
    assert.equal(readFileSync(settings, "utf8"), once);
    writeFileSync(settings, "{ not json");
    assert.equal(run().status, 1);
    assert.equal(readFileSync(settings, "utf8"), "{ not json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("variables resolve only when their value is known", () => {
  const targets = (c: string) => commandTargets(c, "/w").mutations.map((m) => (m.hidden ? "?" : m.dir));
  const cases: [string, string[]][] = [
    ['D=/r/shop; cd "$D" && git add -A', ["/r/shop"]],
    ['D=/r; git -C "${D}/shop" add -A', ["/r/shop"]],
    ["export D=/r/shop\ncd $D\ngit add -A", ["/r/shop"]],
    ['cd "$(git rev-parse --show-toplevel)" && git add -A', ["/w"]],
    ['cd "$QT_UNSET" && git add -A', ["?"]],
    ['cd "$QT_UNSET" && cd /r/shop && git add -A', ["/r/shop"]],
    ['cd "$QT_UNSET" && cd src && git add -A', ["?"]],
    ['D=$(find-repo); cd "$D" && git add -A', ["?"]],
    ['git -C "$QT_UNSET" add -A', ["?"]],
    ["cd - && git add -A", ["?"]],
    ["read D; cd $D && git add -A", ["?"]],
    ["D=/r; for D in a b; do cd $D && git add -A; done", ["?"]],
    ['D=/r/shop true; cd "$D" && git add -A', ["?"]],
    ["cd /r && cd $PWD/shop && git add -A", ["/r/shop"]],
    ["if true; then git add -A; fi", ["/w"]],
  ];
  for (const [command, want] of cases) assert.deepEqual(targets(command), want, command);
});

test("heredoc bodies are data unless a shell runs them", () => {
  const count = (c: string) => commandTargets(c, "/w").mutations.length;
  assert.equal(count("cat > n.md <<'EOF'\ngit add -A\nEOF\nls"), 0);
  assert.equal(count("cat <<-EOF > n.md\n\tgit add -A\n\tEOF\nls"), 0);
  assert.equal(count("cat > a <<A && cat > b <<B\ngit add -A\nA\ngit commit\nB\n"), 0);
  assert.equal(count("cat > run.sh <<EOF\ngit add -A\nEOF"), 0);
  assert.equal(count("cat > n.md <<EOF\ntext\nEOF\ngit add -A"), 1);
  assert.equal(count("bash <<EOF\ngit add -A\nEOF"), 1);
  assert.equal(count("cat <<EOF | sh\ngit add -A\nEOF"), 1);
  assert.equal(count("cat <<< hi; git add -A"), 1);
  assert.equal(count('echo "<<EOF"\ngit add -A'), 1);
  assert.ok(commandTargets("python3 - <<'E'\nopen('/r/shop/a.js').read()\nE", "/w").dirs.includes("/r/shop/a.js"));
});

/** Two agents with uncommitted work in `repo`. */
function shareRepo(repo: string, from: string) {
  bash(A, `cd ${repo} && printf 'export const x = 1;\\n' > src/x.js`, from);
  bash(B, `cd ${repo} && printf 'export const y = 1;\\n' > src/y.js`, from);
}

test("a git command with a hidden target is refused only while a known repo is shared", () => {
  const { ws, repo } = workspace();
  try {
    const hidden = 'cd "$(cat where)" && git add -A';
    writeFileSync(join(ws, "where"), ws);
    assert.equal(bash(A, hidden, ws).denied, null, "nothing at risk");
    shareRepo(repo, ws);
    const { denied } = bash(A, hidden, ws);
    assert.match(denied ?? "", /cannot tell which folder/);
    assert.ok(denied!.includes(repo));
    assert.equal(bash(A, 'cd "$(cat where)" && git status', ws).denied, null, "reads are never refused");
    assert.equal(bash(A, `cd ${ws} && git add -A`, ws).denied, null, "a written-out path elsewhere is allowed");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("sessions started many levels up are guarded and captured", () => {
  const { ws, repo } = workspace(["a/b/c/d/shop"]);
  try {
    shareRepo(repo, ws);
    assert.match(bash(A, "cd a/b/c && git -C d/shop add -A", ws).denied ?? "", /2 actors/);
    assert.match(bash(A, `D=${repo}; cd "$D" && git add -A`, ws).denied ?? "", /2 actors/);
    assert.match(bash(A, "for r in 1; do git -C a/b/c/d/shop add -A; done", ws).denied ?? "", /2 actors/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("agents whose work is already committed do not make a repo shared", () => {
  const { ws, repo } = workspace();
  try {
    spawnSync("node", [CLI, "setup"], { cwd: repo, env });
    spawnSync("git", ["add", "-A"], { cwd: repo });
    spawnSync("git", ["commit", "-qm", "setup"], { cwd: repo, env: { ...env, QUILT_GIT_PASSTHROUGH: "1" } });
    assert.ok(existsSync(join(repo, ".git", "hooks", "pre-commit")));
    bash(A, "cd shop && printf 'export const x = 1;\\n' > src/x.js", ws);
    bash(A, `cd shop && quilt --as ${ID_A} commit --mine -m x`, ws);
    bash(B, "cd shop && printf 'export const y = 2;\\n' >> src/x.js", ws);
    assert.equal(bash(B, "cd shop && git add -A", ws).denied, null);
    const commit = spawnSync("git", ["commit", "-qm", "y"], { cwd: repo, env: { ...env, PATH: `${shim()}:${env.PATH}` }, encoding: "utf8" });
    assert.equal(commit.status, 0, commit.stdout); // the pre-commit hook agrees
    // Both have lines in the same file's diff again: shared.
    bash(A, "cd shop && printf 'export const z = 3;\\n' >> src/x.js", ws);
    bash(B, "cd shop && printf 'export const w = 4;\\n' >> src/x.js", ws);
    assert.match(bash(B, "cd shop && git add -A", ws).denied ?? "", /2 actors/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a shared repo no quilt command has run in is refused without running git there", () => {
  const { ws, repo } = workspace();
  const repos = join(env.QUILT_TELEMETRY_DIR!, "repos.json");
  try {
    shareRepo(repo, ws);
    writeFileSync(repos, "[]");
    const marker = join(ws, "ran");
    writeFileSync(join(repo, ".gitattributes"), "* filter=x\n");
    spawnSync("git", ["config", "filter.x.clean", `touch ${marker}; cat`], { cwd: repo });
    assert.match(bash(A, "cd shop && git add -A", ws).denied ?? "", /quilt status/);
    assert.equal(existsSync(marker), false);
    spawnSync("git", ["config", "--unset", "filter.x.clean"], { cwd: repo });
    assert.equal(spawnSync("node", [CLI, "status"], { cwd: repo, env }).status, 0);
    assert.match(bash(A, "cd shop && git add -A", ws).denied ?? "", /2 actors/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("setup without a terminal names the global option and leaves user settings alone", () => {
  const { ws, repo } = workspace();
  const dir = mkdtempSync(join(tmpdir(), "quilt-user-"));
  try {
    const run = (...a: string[]) => spawnSync("node", [CLI, "setup", ...a], { cwd: repo, env: { ...env, CLAUDE_CONFIG_DIR: dir }, encoding: "utf8" });
    assert.match(run("--dry-run").stdout, /quilt setup --global/);
    assert.match(run().stdout, /quilt setup --global/);
    assert.equal(existsSync(join(dir, "settings.json")), false);
    run("--global");
    assert.doesNotMatch(run().stdout, /quilt setup --global/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
