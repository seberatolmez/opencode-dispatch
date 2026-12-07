# Architecture Overview — opencode-dispatch

> Keep this document to one concise page. Capture *why* behind structural choices in `docs/decisions/`.

## System Purpose & Mode

- **Project:** opencode-dispatch
- **Adoption Mode:** greenfield
- **Active Presets:** core-only

## Core Boundaries & Modules

- `src/cli.ts`: CLI entrypoint (`ocd` / `opencode-dispatch`) for `run`, `status`, `wait`, `collect`, `cancel`, `clean`.
- `src/spec.ts`: YAML-frontmatter `task.md` parser and pre-flight validator.
- `src/worktree.ts`: Isolated `git worktree` creation, `pre-push` hook injection, and cleanup.
- `src/opencode.ts`: Direct OpenCode v2 HTTP + SSE client (`/api/session`, `/api/session/{id}/prompt`, `/api/event`, `/api/session/active`, `/api/session/{id}/interrupt`, `/api/session/{id}/message`, `/api/session/{id}/permission/{requestID}/reply`).
- `src/verify.ts`: Independent post-worker verification command runner in the worktree.
- `src/packet.ts` & `src/store.ts`: Run state persistence (`~/.local/state/opencode-dispatch/runs/<run-id>/`, overridable via `--state-dir` / `OPENCODE_DISPATCH_STATE_DIR`) and Review Packet generator (`review-packet.md` + JSON).

## Critical Flows & External Dependencies

- Flow: `task.md` -> validate -> create worktree + `pre-push` hook -> discover OpenCode server -> create session with restrictive `Permission.Ruleset` -> prompt -> stream SSE events until idle/terminal -> run independent `verify[]` commands -> emit Review Packet.
- External dependencies: local `git`, running OpenCode v2 server (`opencode service status` / `--server`), Node.js `>= 20` native `fetch`.

## Key Invariants

- Primary repository checkout is never modified by worker runs (always isolated in a git worktree on a non-main/master branch).
- Workers can never push, merge PRs, trigger remote workflows/releases, or delete repos (enforced by both session `Permission.Ruleset` and worktree `pre-push` hook).
- Worker self-reported test claims are never treated as verification; only commands executed independently by `verify.ts` count.
- Headless runs never hang indefinitely on `permission.asked`; unpermitted prompts are denied or fail fast as `blocked_on_permission`.
