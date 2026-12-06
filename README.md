# opencode-dispatch (`ocd`)

Deterministic CLI orchestrator for dispatching coding tasks to OpenCode workers inside isolated git worktrees with independent post-worker verification and structured review packets.

## Why

Running workers via blind `opencode run` subprocesses suffers from silent crashes, buffered output, hanging idle sessions, live-checkout collisions, prompt-only safety rules, and unverified test claims. `opencode-dispatch` solves this by:

1. Validating a declarative `task.md` specification before any disk or API side effect.
2. Creating an isolated `git worktree` per run with a worktree-local `pre-push` hook that blocks remote pushes.
3. Launching an OpenCode v2 HTTP session scoped to that worktree with an explicit `Permission.Ruleset` denying `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, and `gh repo delete*`, plus immediate `permission.asked` deadlock rejection (`blocked_on_permission`).
4. Tracking progress deterministically over `/api/event` (SSE) and `/api/session/active`.
5. Running `verify[]` commands independently inside the worktree after the worker finishes and emitting a structured `review-packet.md` (and `--json`).

## Requirements

- Node.js `>= 20`
- `git` (`>= 2.20` for `extensions.worktreeConfig`)
- A running OpenCode v2 server (`opencode service start`) or explicit `--server <url>`

## Install & Build

```bash
pnpm install
pnpm build
```

## Task Specification (`task.md`)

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

Protected target branches (`main`, `master`) are always rejected before creating a worktree or session.

## CLI Reference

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

## Tests & Validation

```bash
pnpm typecheck
pnpm build
pnpm test
openspec validate --all --strict
```
