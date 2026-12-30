# Running a fleet: Quilt with Claude Code subagents (and other orchestrators)

When you fan out several agents (Claude Code subagents, Codex, Cursor, Aider),
they work in one checkout. Quilt keeps them coordinated: each agent claims the
code it's about to change, sees the others' in-flight work, and commits only its
own, so the history stays clean and correctly attributed instead of one agent's
commit swallowing everyone else's work.

The whole integration is: **`quilt setup` once, and every supported agent is
captured by the hooks with zero ceremony.** Claude Code hooks also enforce
claims. Codex hooks are capture-only, and the shared MCP server adds claim-aware
prevention, with each agent naming itself per call.

## Quick start: `quilt setup`

In an agent repo, one command wires everything below up for you:

```sh
quilt setup          # initializes Quilt, wires the hooks, adds the optional MCP server
quilt setup --dry-run  # preview the changes first
```

It detects your orchestrator (Claude Code, Cursor, …), installs the capture
hooks into `.claude/settings.json` (the load-bearing protection), appends the
coordination snippet to `CLAUDE.md`, and adds the optional `quilt` server to
`.mcp.json` (merging, never clobbering). It's idempotent, safe to re-run. The manual steps below are what it does, if you'd
rather wire it by hand.

## Two ways to capture: hooks and MCP

Quilt captures who wrote which lines through either path, and you can use both:

- **Hooks (zero protocol).** On Claude Code, `quilt setup` installs a
  `PreToolUse`/`PostToolUse` hook pair on the native `Edit`, `Write`, and
  `MultiEdit` tools. Agents edit the way they already do, no new tools, no
  instructions to follow, and Quilt records the author of each change and denies
  a write into code another agent is mid-change on. Identity is automatic: each
  session gets its own id (see below). This is the seamless path.
- **Hooks on Codex too.** When Codex CLI is installed, `quilt setup` also
  wires `apply_patch` capture hooks into the user-global `~/.codex/hooks.json`
  (additive; your other Codex hooks are untouched). A Codex session's patches
  are then captured per file under a `codex-<session>` id, multi-file patches
  included. One Codex reality to know: Codex skips newly added hooks until
  you approve them once in an interactive session (it prompts); until then
  Codex edits are not captured, and `quilt doctor` says so. Capture only for
  now: prevention (claim denial) on Codex is a later effort. When an unnamed
  Codex session edits a file or directory held by exactly one live actor,
  capture adopts that claim holder's identity. This keeps a named builder's
  claims, authorship, preview, and commit identity continuous.
- **MCP (explicit).** The `quilt_edit` / `quilt_write` tools, and the
  `claim` → `commit_mine` loop below, work anywhere an agent can reach an MCP
  server, Codex, Cursor, Aider, your own harness, including runtimes that
  have no hook system. Reach for this when hooks aren't available.

### How agents get their ids

Identity is automatic by default, with an explicit override:

- **Hooks:** every Claude Code session already carries a session id in the hook
  payload, so an unnamed session is captured as `claude-<8 chars of its session
  id>`. Parallel sessions get distinct ids for free. **Subagents** (Task tool)
  share their parent's session id but carry their own `agent_id`/`agent_type`
  in the payload, so each is captured under its own id, e.g.
  `code-reviewer-f7e8d9c0` — parallel subagents of one session never merge.
  The id exists only in the hook payload, so after an agent's first command or
  edit in a checkout the hook tells the agent what its id is. It passes that id
  as `QUILT_ACTOR` on `quilt claim` and `quilt commit --mine`.
- **MCP:** an unnamed tool call gets a per-connection id derived from the
  client's handshake name, e.g. `cursor-3fa2` or `codex-91bc`. Stdio servers are
  spawned per client process, so the id is stable for that agent's whole run.
- **Explicit (`QUILT_ACTOR`, or per-call `actor`):** always wins. Set it when you
  want an id that persists across sessions, so tomorrow's session can
  `commit --mine` yesterday's uncommitted lines:

```sh
QUILT_ACTOR=auth-agent claude   # this agent's native edits are captured as "auth-agent"
```

The trade-off with auto ids is continuity: a new session on the same task is a
new actor, so uncommitted work from an ended session belongs to the old id
(visible in `quilt fleet`, committable or revertable by naming that id). Agents
that commit before they finish never notice.

The one topology auto-naming can't split is **several agents sharing one MCP
connection with no per-call ids**: a shared connection has one ambient
identity. For that, each agent passes its own `actor` on each `quilt_edit` /
`claim` call, so one shared `quilt mcp` server attributes them all correctly.

**Claim adoption** ties the two identity worlds together. When an edit arrives
under an *auto-derived* id (a session/agent/connection name nobody chose) and
the code it touches is claimed by exactly one actor, the edit is attributed to
that claim's holder — so an agent that claims as `ui-agent` over MCP and then
edits with the native Edit tool is captured as `ui-agent`, not as a derived id,
and is never denied by its own claim. An *explicit* identity is never adopted:
a named actor editing someone else's claim is a real collision and is denied
with the holder's intent. Captured edits also refresh the holder's claim TTL,
so a long work session can't silently outlive its reservation.

The honest edge of adoption: a *different* anonymous agent (say, another
session's auto id) that edits into a claim without claiming first is also
credited to the holder rather than denied — under a derived id there is no way
to tell "the holder's own hands" from "an anonymous trespasser", and the claim
is the strongest signal available. Agents that follow the protocol (claim
before editing) never hit this: their own claim attempt is denied first, with
the holder's intent, at the coordination point. Give agents explicit ids
(`QUILT_ACTOR`, per-call `actor`) when you want strict denial semantics
between them.

Two cases are never adopted, because the hooks can tell the agents apart: a
claim held under another hook id, and a claim whose `quilt claim` command was
seen coming from another agent (`QUILT_ACTOR=ui-agent quilt claim ...`). Those
edits are denied. A claim made over MCP carries no hook id, so it stays
adoptable. An agent working under a chosen name must therefore run its own
`quilt claim`; a parent claiming by CLI on a subagent's behalf locks the
subagent out until it claims under that name itself.

Hooks resolve the repo from the work, not from where the session started. Edits
use the file's path. Shell commands use `cd`, `git -C`, nested `sh -c`, and the
paths the command names, as well as the working directory. From outside a repo,
a shell command is matched only to repos where a `quilt` command has been run
before (kept in `~/.config/quilt/repos.json`). The depth of the starting folder
does not matter.

Variables resolve when the command assigns them a literal value or the hook's
environment has them. When the folder of a mutating git command still cannot be
determined (`cd "$(find-repo)" && git add -A`), the guard refuses it while any
known repo holds several actors' uncommitted work, and asks for the full path.
A script that changes a repo its command never names is not captured; those
lines stay unattributed until an actor claims the file.

Sessions load hooks from the folder they START in. If you start sessions above
your repos, either:

- accept the offer in `quilt setup`, or run `quilt setup --global` once. It adds the hooks to your Claude Code user
  settings, which load everywhere, and they do nothing in a repo where Quilt is
  not initialized; or
- run `quilt setup` at a workspace root that directly contains the repos. It
  wires the root and every repo inside.

A repo that also has the hooks in its own settings is fine: Claude Code runs an
identical hook once.

The hooks also need Quilt initialized in the repo (`quilt setup` does this, or run
`quilt init` once). If the store isn't initialized, the hooks no-op silently
rather than error, so if native edits aren't being captured, check that
`.quilt/` exists (`quilt doctor` reports this).

## The protocol that binds (read this first)

The dogfood fleets earned these rules the hard way:

1. **Captured edits need no ceremony; external edits need a claim FIRST.**
   Edits that flow through the capture layer (Claude Code's native tools with
   the hooks installed, or `quilt_edit`/`quilt_write`) are attributed
   automatically. For work nobody else touches, edit and `commit_mine`, no
   claims required. Everything else (bash, scripts, codegen) is invisible to
   capture: a whole-file claim placed BEFORE the edit is what binds it to
   you. Attribution is decided at edit time and never retroactive: claiming
   after the fact does not re-attribute what you already wrote. Claims are
   also how you protect code from other actors while you work, whichever way
   you edit.
2. **Symbol claims are for sharing one file, and they must be real.** A
   symbol that isn't in the file is DENIED (with a near-miss suggestion) —
   a granted claim that binds nothing would protect nothing. Adding a new
   function to an existing file? Pass `creating: true` (CLI: `--creating`);
   it binds when the symbol appears.
3. **Directory claims cover codegen.** `convex/_generated/` (trailing slash)
   reserves everything under the prefix — no guessing output filenames.
4. **`commit_mine` auto-releases** the committed files' claims. The loop is
   claim → edit → commit_mine; a trailing `release` is only for abandoning
   work (its response now says this instead of a bare `released: 0`).
5. **Dead holders yield; live holders are protected.** A claim whose holder
   shows no sign of life (no quilt command, captured edit, or re-claim for 5
   minutes, or an explicitly ended session) and has no uncommitted work in
   the target is RECLAIMED automatically the moment someone else wants it:
   at claim time (the grant says "reclaimed from X"), at edit time (the edit
   lands under its real author instead of being adopted by a ghost), and by
   any actor's reconcile when a queue is wedged behind it. A quiet holder
   WITH uncommitted work is never auto-reclaimed: the edit is denied loudly
   with the holder named. No human in the loop for the dead-actor case.
6. **Claims renew while you're active; a denial is a queue, not a wall.** Any
   quilt call refreshes your claims, so they can't silently lapse mid-task. A
   denial tells you who holds the code, what they said they're doing, and when
   their lease lapses. Two ways to handle it without polling: `queue` (CLI
   `--queue`) registers interest and AUTO-GRANTS you the target when it frees;
   you don't block, you keep working, and the grant appears in your next
   `get_status` as `grantedWhileWaiting`; or `wait` (CLI `--wait`) blocks until
   it frees. Prefer `queue` when you have other work: a blocked call is a
   blocked agent.
7. **Shared-tree proof discipline.** Repo-wide gates (tsc, tests) can fail
   mid-wave because of OTHER actors' in-flight work — that's the price of
   same-checkout visibility (which also means codegen and cross-layer types
   flow to everyone with zero sync protocol). Verify your own hunks, or run
   proof at wave end. And keep tooling artifacts gitignored: quilt follows
   git's view, so an untracked test snapshot your tooling drops is a real
   new file to quilt.

### Rebinding, and the deadlock-break play

Attribution rebinding is asymmetric, and both halves matter:

- **Unclaimed → you: works.** If you release a claim before committing, your
  working-tree hunks drop to unclaimed; RE-claiming the file rebinds them to
  you (lazy inference resolves uncontested hunks to the sole claimant).
- **Wrong actor → you: does not work.** Once an edit was CAPTURED under some
  other id, the ledger is authoritative and re-claiming never re-attributes
  it. The recovery is: revert the hunk, re-apply it via `quilt_edit` with the
  right `actor` (or under your claim), commit clean.

That asymmetry is what makes the **deadlock-break play** safe when two actors
each hold files the other needs: commit the granted 90% of your scope,
release everything, let the other actor layer their work and commit, then
re-claim the remainder and rebind your leftover hunks. The dogfood fleet
converged on this pattern without orchestrator involvement — it's the
recommended move for mutual contention, and it never loses attribution
because unclaimed-to-claimant rebinding is reliable.

## 1. Add the shared server

One `quilt mcp` process serves the whole fleet. Don't pin it to an identity
(no `QUILT_ACTOR`), so each agent can act as itself per call.

```jsonc
// .mcp.json (or your agent's MCP config)
{
  "mcpServers": {
    "quilt": { "command": "quilt", "args": ["mcp"] }
  }
}
```

Run `quilt init` once in the repo first.

## 2. Tell your agents to coordinate

Drop this into `CLAUDE.md` (or each subagent's instructions). Hooks capture
edits with zero ceremony. Claude Code hooks also enforce claims; Codex hooks do
not. The MCP claim tools provide prevention across supported clients.

```md
You share this checkout with other agents. Quilt captures who changed what
automatically:

- Your edits are captured by the quilt hooks: nothing to call. Every line you
  edit is attributed to you as you write it, through the native Edit/Write
  tools AND through Bash (heredocs, sed, patch, codegen scripts) alike.
- YOUR ID: after your first command or edit in this checkout, the Claude Code
  hook tells you your quilt id (e.g. `general-purpose-a3e45f17`). Use exactly
  that id on every quilt command: `QUILT_ACTOR=<your id> quilt ...`. If your
  process already has QUILT_ACTOR set, that is your id and no prefix is needed.
  Each agent, including each subagent, has its own. Never use another agent's.
- RESERVE files before you edit them, naming every file you will touch:
  `QUILT_ACTOR=<your id> quilt claim src/auth.ts --intent "<why>"`. A
  reservation is what keeps other agents out: Claude Code hooks deny their
  edits to it. Codex hooks are capture-only, so use the claim-aware MCP tools
  when you need prevention there. If a file is already held, wait for it with
  `--wait` or work elsewhere. Do not edit around it.
- COMMIT only your lines: `QUILT_ACTOR=<your id> quilt commit --mine -m
  "<message>"`. It leaves everyone else's uncommitted work untouched and
  releases your reservations on the committed files. Commit as soon as your own
  change is ready. Do not wait for other agents to commit first. `quilt status`
  shows who owns what.
- The quilt MCP tools (claim, commit_mine, get_status, ...) are an optional
  prevention layer, available when the quilt MCP server is connected and
  approved in your client. If the quilt tools are NOT in your MCP list you
  still keep capture and attribution through the hooks. Just commit with the
  CLI. Codex still needs MCP tools for claim enforcement.

Optional, when the quilt MCP tools are connected:

- Pass your id as `actor` on every quilt MCP call. A connection shared by
  several subagents cannot tell them apart.
- If your claim is denied, another agent holds that code and is mid-change. The
  response carries their `holderIntent`. Use it instead of forcing your change
  through: if they're already doing your change, drop yours; if it's compatible,
  adapt; if your goals are genuinely opposed, do NOT overwrite, `escalate` the
  target (with a `reason` naming both intents) and a human decides.
- When you reconcile a clash yourself, `resolve` the target with a `note` so the
  decision is recorded.
- The claim response may also include `dependencyWarnings`: a function you depend
  on is being changed by another agent. Account for it.
- When your change is ready, `commit_mine` with your id. It commits only your
  lines and leaves everyone else's work untouched.
```

`quilt setup` writes this block (in its full form, including the queue/wait
denial strategies) for you. One reality of Claude Code to know: `.mcp.json`
servers load only after a per-project approval (`/mcp` shows the state), so a
session that never approved the server has no quilt tools. That changes
nothing about safety, capture and prevention run in the hooks, and the CLI
commits per-actor either way.

## 3. The loop

```txt
claim(actor: "auth-agent", paths: ["src/auth.ts#login"])
  → …edit src/auth.ts…
commit_mine(actor: "auth-agent", message: "fix login redirect")
```

Each agent runs this independently against the same server. No `start_session`
needed, an id is registered the first time it's used.

## When two agents collide

Most collisions are a context gap, not a real conflict, one agent just didn't
know what the other was doing. The `intent` on a claim closes that gap: when a
claim is denied, the blocked agent gets the holder's `holderIntent` and resolves
it itself:

```txt
claim(actor: "safety", paths: ["pool.js#maxConnections"], intent: "SAFETY-87: cap to protect DB")
  → denied: held by "perf"  ·  holderIntent: "PERF-412: raise for peak load"
  → opposed intents on the same line → escalate(target: "pool.js#maxConnections",
       reason: "PERF-412 wants it higher, SAFETY-87 lower")
```

The genuine conflicts surface to a human (`quilt fleet` → **Needs you**); the
rest the agents sew themselves and record with `resolve` (**Sewn by agents**). So
your loops keep running and you only weigh in on the calls that are actually
yours to make. Quilt never resolves anything itself, it hands your agents the
context and records what they decided.

## Why it works

One shared server with **per-call actor** means there's no single "active" agent
for the others to clobber: every claim and commit is attributed to the id that
made it. A fleet of subagents ends up with one clean, correctly-authored commit
each, in a single checkout, no worktree per agent, no merge pile-up.

This is verified in the test suite: a 4-subagent fleet through one server keeps
every agent's attribution, where the un-named (shared-actor) path collapses the
whole fleet into a single author. See the orchestration eval in
`test/mcp.test.ts`.

## Other orchestrators

The same pattern works anywhere agents can reach an MCP server and you can give
them instructions: Codex, Cursor, Aider, or your own harness. Point them all at
one `quilt mcp` server and have each pass its own `actor`. An agent that skips
Quilt entirely gets no coordination, Quilt coordinates the agents that
participate, the same way Git does.
