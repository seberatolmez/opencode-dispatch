# ADR-0001: Direct OpenCode v2 HTTP+SSE Integration and Worktree Isolation

- **Status:** Accepted
- **Date:** 2026-12-07
- **Related OpenSpec Change:** `openspec/changes/core-dispatch-runner`

## Context

Orchestrating worker models (such as `opencode-go/glm-5.3-flash`) via raw `opencode run` subprocesses showed four recurring failure modes on Windows:
1. Subprocesses spawned from transient command shells died silently when the parent shell closed.
2. Output was buffered until process exit, forcing the orchestrator to poll `git status` to infer progress.
3. Sessions occasionally hung after committing without an unambiguous completion signal.
4. `--auto` suppressed interactive permission prompts while leaving push/PR safety rules solely to prompt text, and workers edited the user's primary repository checkout directly.

## Decision

1. **Direct OpenCode v2 HTTP + SSE over `opencode run` or `@opencode/sdk`:**
   - `src/opencode.ts` talks directly to the running OpenCode v2 background service using Node 20+ native `fetch` (`/api/session`, `/api/session/{id}/prompt`, `/api/event`, `/api/session/active`, `/api/session/{id}/interrupt`, `/api/session/{id}/message`, `/api/session/{id}/permission/{requestID}/reply`, and `/api/debug/location`).
   - Local server URL and Basic auth credentials (`opencode:<password>`) are read from `--server` / `OPENCODE_SERVER_URL` or `~/.local/state/opencode/service.json`.
2. **Runner-owned `git worktree` + `extensions.worktreeConfig` `pre-push` hook:**
   - `src/worktree.ts` creates `<stateDir>/runs/<run-id>/worktree` on a non-protected branch, enables `extensions.worktreeConfig`, and sets `--worktree core.hooksPath` to a run-local `pre-push` script that exits `1` without touching the primary checkout's hooks.
   - `clean` evicts the worktree path from OpenCode via `DELETE /api/debug/location?location[directory]=...` before removing the directory so Windows file-watcher handles do not block cleanup with `EBUSY`.
3. **Defense-in-depth headless permissions:**
   - Sessions receive an explicit `Permission.Ruleset` allowing workspace edits/reads/safe shell while denying `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, `gh repo delete*`, and user-supplied `denyShell` patterns.
   - Unexpected `permission.asked` SSE events are rejected (`decision: "reject"`) and interrupted (`blocked_on_permission`) instead of hanging unattended.
4. **Independent post-worker verify gate:**
   - `src/verify.ts` executes `verify[]` commands directly in the worktree via `spawn(command, { shell: true })` (ensuring consistent quote handling across Windows `cmd.exe` and POSIX `/bin/sh`) after clean worker completion.

## Alternatives Considered

- **`opencode run --worktree` CLI wrapper:** Rejected because buffered CLI execution lacks structured permission-deadlock recovery, SSE progress streaming, and HTTP active-session reconciliation.
- **`@opencode/sdk` wrapper:** Rejected to avoid third-party SDK version skew against OpenCode `v2.4.5`'s experimental `/api/*` surface.
- **`powershell.exe -Command` for `verify[]`:** Rejected after verification tests showed PowerShell CLI parsing strips nested double quotes and rejects `&&` in cross-platform commands.

## Consequences

- **Positive:** Deterministic completion/timeout/permission-block handling, zero primary-checkout collisions, clean Windows worktree teardown, and zero SDK dependencies.
- **Negative / Trade-offs:** Coupled to OpenCode v2 `/api/*` endpoints (isolated inside `src/opencode.ts`); enabling `extensions.worktreeConfig` modifies local repo config on target repositories.
- **Verification / Revisit Trigger:** Covered by unit/mock-HTTP/E2E tests (`node --test`) plus live `opencode-go/glm-5.3-flash` smoke runs; revisit `src/opencode.ts` if OpenCode v3 changes `/api/event` or `/api/debug/location`.
