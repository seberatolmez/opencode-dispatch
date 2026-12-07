# opencode-dispatch (`ocd`)

Deterministic CLI orchestrator for dispatching coding tasks to OpenCode workers inside isolated git worktrees with independent post-worker verification and structured review packets.

`ocd` is built to be called by an orchestrator (a human, a script, or an AI agent such as Antigravity) that hands a task to an OpenCode model and needs a verifiable result back. See [Use from an AI agent](#use-from-an-ai-agent).

## Why

Running workers via blind `opencode run` subprocesses suffers from silent crashes, buffered output, hanging idle sessions, live-checkout collisions, prompt-only safety rules, and unverified test claims. `opencode-dispatch` solves this by:

1. Validating a declarative `task.md` specification before any disk or API side effect.
2. Creating an isolated `git worktree` per run with a worktree-local `pre-push` hook that blocks remote pushes.
3. Launching an OpenCode v2 HTTP session scoped to that worktree with an explicit `Permission.Ruleset` denying `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, and `gh repo delete*`, plus immediate `permission.asked` deadlock rejection (`blocked_on_permission`).
4. Tracking progress deterministically over `/api/event` (SSE) and `/api/session/active`.
5. Running `verify[]` commands independently inside the worktree after the worker finishes and emitting a structured `review-packet.md` (and `--json`).

## Requirements

- Node.js `>= 20`
- `pnpm` (any recent version) to build; `npm link` to expose the `ocd` command
- `git` `>= 2.20` (uses `extensions.worktreeConfig`)
- A running OpenCode v2 server. Start one with `opencode service start`, or pass `--server <url>` / set `OPENCODE_SERVER_URL`.
- **Platforms:** tested on Windows (PowerShell). The code uses cross-platform Node APIs and has no Windows-only branches beyond path comparison, but Linux and macOS have not been exercised end to end.

## Install

`ocd` is not published to npm yet. Install from source:

```bash
git clone https://github.com/seberatolmez/opencode-dispatch
cd opencode-dispatch
pnpm install
pnpm build
npm link          # puts `ocd` on PATH
ocd --help
```

To run without linking, replace `ocd` with `node dist/cli.js` in every command below.

To upgrade later: `git pull && pnpm install && pnpm build` in the clone directory.

### Install the agent skill

The repository ships a skill that tells an AI agent (Antigravity, Claude Code, Codex, or any other harness that reads `~/.agents/skills/`) when and how to call `ocd`. Without it, the agent has to be told about `ocd` in every conversation.

```bash
# macOS, Linux, or Git Bash on Windows
mkdir -p ~/.agents/skills && cp -r skills/opencode-dispatch ~/.agents/skills/
```

```powershell
# Windows PowerShell
New-Item -ItemType Directory -Force "$HOME\.agents\skills" | Out-Null
Copy-Item -Recurse skills/opencode-dispatch "$HOME\.agents\skills\"
```

The skill source is [`skills/opencode-dispatch/SKILL.md`](skills/opencode-dispatch/SKILL.md).

## Quick start

1. Make sure the OpenCode server is running:

   ```bash
   opencode service start
   ```

2. Write a `task.md`:

   ```markdown
   ---
   repo: C:/path/to/repo
   base: main
   branch: feat/my-change
   model: opencode-go/glm-5.3-flash
   title: Add notification retry DLQ
   timeoutSeconds: 900
   verify:
     - pnpm typecheck
     - pnpm test
   denyShell:
     - "docker system prune*"
   ---

   Implement the feature cleanly and commit your changes on this branch.
   Do not push or open a PR.
   ```

3. Dispatch it:

   ```bash
   ocd run task.md
   ```

   `ocd` creates the worktree, starts the worker, waits for it to finish, runs `verify[]`, and prints a Review Packet. Exit code `0` means the worker finished and every verify command passed.

## Task specification (`task.md`)

A Markdown file that starts with a YAML frontmatter block. Everything after the second `---` is the prompt sent to the worker and must not be empty.

| Field | Required | Default | Description |
|---|---|---|---|
| `repo` | yes | | Path to the target repository root. Resolved relative to the `task.md` location. |
| `base` | yes | | Git ref the worktree starts from (for example `main`). Must resolve to a commit. |
| `branch` | yes | | Branch the worker commits on. `main` and `master` are rejected. |
| `model` | yes | | Worker model as `<providerID>/<modelID>`, for example `opencode-go/glm-5.3-flash`. |
| `title` | no | branch name | Session title. |
| `agent` | no | server default | OpenCode agent to run the session with. |
| `timeoutSeconds` | no | `900` | Maximum worker runtime before the session is interrupted (`timed_out`). |
| `verify` | no | `[]` | Shell commands run in the worktree after the worker finishes. They stop at the first failure unless `--continue-on-error` is set. Empty list records `verify.status = skipped`. |
| `serverUrl` | no | auto | OpenCode server base URL (http or https). Lower priority than `--server`. |
| `denyShell` | no | `[]` | Extra shell patterns the worker may not run. Added to the built-in denials. |
| `allowShell` | no | `[]` | Extra shell patterns explicitly allowed for the worker. |

Invalid files are rejected before any worktree or session is created. Errors print as `[CODE] message`, for example `[INVALID_SCHEMA] Invalid task specification: branch: ...`.

## CLI reference

```text
ocd run <task.md> [options]     Create worktree, launch OpenCode worker, wait & verify
ocd status [<run-id>] [options] Show run status (or list all recorded runs)
ocd wait <run-id> [options]     Wait for a detached run, run verify gate, emit packet
ocd collect <run-id> [options]  Print Review Packet (Markdown or --json)
ocd cancel <run-id> [options]   Interrupt active worker session and mark cancelled
ocd clean <run-id> [options]    Remove run worktree (keeps branch unless --delete-branch)
```

Options:

- `--detach`: Launch session and return `runId` immediately (`run` only)
- `--json`: Emit machine-readable JSON output
- `--server <url>`: OpenCode server URL (overrides `task.md` / `OPENCODE_SERVER_URL` / local OpenCode service state)
- `--state-dir <dir>`: Run state directory (default: `~/.local/state/opencode-dispatch` or `OPENCODE_DISPATCH_STATE_DIR`)
- `--continue-on-error`: Run all verify commands even after a failure (`run`, `wait`)
- `--force-verify`: Run verify commands even if worker did not finish cleanly
- `--delete-branch`: Also delete the git branch when cleaning up (`clean` only)
- `-h`, `--help`: Show help message
- `-v`, `--version`: Show version

Environment variables:

| Variable | Purpose |
|---|---|
| `OPENCODE_SERVER_URL` | OpenCode server base URL when `--server` and `serverUrl` are not set. |
| `OPENCODE_SERVER_PASSWORD` / `OPENCODE_SERVER_USERNAME` | Basic auth credentials for a non-local server (username defaults to `opencode`). |
| `OPENCODE_DISPATCH_STATE_DIR` | Default run state directory. |

Server URL resolution order: `--server`, then `serverUrl` in `task.md`, then `OPENCODE_SERVER_URL`, then `~/.local/state/opencode/service.json`, then `opencode service status`.

### Exit codes

| Command | Exit `0` | Exit `1` |
|---|---|---|
| `run` (without `--detach`), `wait` | Run status is `completed` | Any other status, or an error |
| `run --detach` | Session launched | Error before launch |
| `status`, `collect`, `cancel`, `clean` | Command finished | Error |

Errors are written to stderr; normal output goes to stdout.

### Run status

`pending` and `running` are in progress; `verifying` means the worker finished and `verify[]` is executing. Everything else is terminal:

| Status | Meaning |
|---|---|
| `completed` | Worker finished and all verify commands passed (or none were defined). |
| `verify_failed` | Worker finished but a verify command exited non-zero. |
| `worker_failed` | Worker session ended with an error. |
| `blocked_on_permission` | Worker asked for a permission that was not granted. The request is rejected instead of waiting for a human. |
| `timed_out` | Worker exceeded `timeoutSeconds` and was interrupted. |
| `cancelled` | Run was interrupted with `ocd cancel`. |

### `--json` output

- `run --detach --json`: `{ runId, status, sessionID, branch, worktreePath }`
- `run --json` (without `--detach`), `wait --json`, `collect --json`: the Review Packet
- `status --json`: the run state object; without a run id, an array of run states (newest first)
- `cancel --json`: the updated run state object
- `clean --json`: `{ runId, branch, worktreeRemoved, branchDeleted }`

The Review Packet contains `runId`, `status`, `repo`, `base`, `branch`, `model`, `commits` (`hash`, `subject`), `diffStat`, `dirtyFiles`, `verify` (`status`, `reason`, `steps[]` with `command`, `exitCode`, `durationMs`, `stdoutTail`, `stderrTail`, `logFile`), `workerFinalReply`, and, when present, `error`, `blockedPermission`, and `usage`.

## Use from an AI agent

An orchestrating agent can delegate a coding task to an OpenCode model without touching its own checkout. The contract is four commands:

```bash
# 1. Dispatch. Returns immediately with runId.
ocd run task.md --detach --json

# 2. Wait until the worker is done and verify[] has run. Prints the Review Packet as JSON.
#    Exit code 0 only when status is "completed".
ocd wait <run-id> --json

# 3. Read the packet: status, commits, diff stat, verify results, and the worker's final reply.
#    Decide from "status" and "verify", not from "workerFinalReply" alone.
ocd collect <run-id> --json

# 4. Remove the worktree. The branch stays in the target repository.
#    Add --delete-branch if the work is rejected.
ocd clean <run-id>
```

Rules for the agent:

- Write `task.md` fresh for each task and give it a `branch` name that does not exist yet (see [Choosing a branch](#choosing-a-branch)).
- After `clean`, the commits remain on `branch` in `repo`. Review, merge, or delete that branch yourself.
- If `wait` returns a non-zero exit code, read `status` and `error` from the JSON before retrying.

### Choosing a branch

A branch belongs to one run. Reusing an existing branch is rejected with `BRANCH_ALREADY_EXISTS` or `BRANCH_ALREADY_CHECKED_OUT`.

| Situation | What to do |
|---|---|
| Independent tasks | Give each its own branch from the same `base`. They can run at the same time; merge the branches afterwards. Running several `ocd run` commands at once has not been tested. |
| A task that builds on an earlier one | Wait for the first run, then set the second task's `base` to the first run's branch and give it a new `branch`. |
| Read-only tasks (review, explanation, search) | The worker still needs its own branch. It makes no commits, so finish with `ocd clean <run-id> --delete-branch`. |

## Safety model

- The target repository's primary checkout is never modified. All worker edits happen in a worktree at `<state-dir>/runs/<run-id>/worktree`.
- The worker session cannot run `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, or `gh repo delete*`, nor any `denyShell` pattern. This is enforced twice: by the session permission ruleset and by a `pre-push` hook that only applies inside the worktree.
- A worker that requests any other permission is rejected and the run ends as `blocked_on_permission`.
- `ocd` enables `extensions.worktreeConfig` in the target repository's local git config (once per repository).

## Run state and files

Default location: `~/.local/state/opencode-dispatch` (override with `--state-dir` or `OPENCODE_DISPATCH_STATE_DIR`).

```text
<state-dir>/runs/<run-id>/
  state.json         Run status and metadata
  events.jsonl       Raw OpenCode events for the session
  verify.json        Verify gate result
  verify-logs/       Full output of each verify command (step-N.log)
  review-packet.md   Rendered Review Packet
  worktree/          The git worktree (removed by `ocd clean`)
  hooks/             Run-local pre-push hook (removed by `ocd clean`)
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `[SERVER_NOT_FOUND]` | No OpenCode server. Run `opencode service start`, or pass `--server <url>`. |
| `[SERVER_UNREACHABLE]` | The server URL was found but nothing answered. Check the server is running and the URL is reachable. |
| `[UNAUTHORIZED]` | The server requires a password. Set `OPENCODE_SERVER_PASSWORD`. |
| `ocd: command not found` after `npm link` | The npm global bin directory is not on PATH for the current shell. Run `node dist/cli.js` instead, or add that directory to PATH. |
| `[NOT_GIT_REPO]` | `repo` must be the root of a git repository, not a subdirectory. |
| `[BASE_REF_NOT_FOUND]` | `base` does not exist in the repository. Run `git fetch` or use a ref that exists locally. |
| Run ends `blocked_on_permission` | The worker tried an action outside the allowlist. See `blockedPermission` in `ocd status <run-id> --json`, then add an `allowShell` pattern if the action is acceptable. |
| Run ends `timed_out` | Raise `timeoutSeconds` or split the task. |

## Limitations

- Each run needs a branch of its own, and there is no queue: the caller starts runs and merges their branches.
- No merge or rebase step. `ocd` stops at the Review Packet; integrating the branch is up to the caller.
- `verify[]` commands run with the system shell (`cmd.exe` on Windows, `/bin/sh` elsewhere), so avoid shell-specific syntax.
- Coupled to the OpenCode v2 `/api/*` surface. See [ADR-0001](docs/decisions/0001-direct-opencode-http-and-worktree-isolation.md).

## Tests & Validation

```bash
pnpm typecheck
pnpm build
pnpm test
openspec validate --all --strict
```

## Documentation

- Architecture: [`docs/architecture/overview.md`](docs/architecture/overview.md)
- Decisions: [`docs/decisions/`](docs/decisions/)
- Shipped behavior specs: [`openspec/specs/`](openspec/specs/)
