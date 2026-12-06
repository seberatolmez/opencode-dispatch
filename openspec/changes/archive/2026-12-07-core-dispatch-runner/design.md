# Design: core-dispatch-runner

## Context

See `proposal.md` for motivation and scope boundaries.

Verified against the live local OpenCode `v2.4.5` background server (`opencode service status` -> `http://127.0.0.1:28894`, `/openapi.json`, 166 endpoints):
- `POST /api/session` accepts `location: { directory }`, `model: { providerID, id, variant? }`, `title`, `agent`, `metadata`, and `permissions: Permission.Ruleset` (`[{ action, resource, effect }]`).
- `POST /api/session/{sessionID}/prompt` accepts `{ id?, text, ... }`.
- `GET /api/event?types=...` streams SSE events filtered by event type (including `session.execution.*`, `session.idle`, `session.status`, `session.tool.*`, `permission.asked`, `session.usage.updated`).
- `GET /api/session/active` returns active sessions (`data` keyed by `ses_*`).
- `POST /api/session/{sessionID}/interrupt` interrupts an active run.
- `GET /api/session/{sessionID}/message` retrieves session messages including the worker's final reply.
- `POST /api/session/{sessionID}/permission/{requestID}/reply` resolves pending permission prompts (decision enum: `"once" | "always" | "reject"`).
- `DELETE /api/debug/location?location[directory]=...` evicts cached server handles for a worktree before `clean` removes the directory on Windows.
- Local background service auth: `~/.local/state/opencode/service.json` stores `{ url, password }` and `/api/*` requires HTTP Basic auth (`opencode:<password>`).

Local environment constraints:
- Windows PowerShell 5.1 is the default shell (no `&&`/`||`, `Out-File -Encoding utf8` writes BOM — Node writes UTF-8 without BOM natively).
- `node >= 20` is present (`v24.x` locally) with native `fetch` and `node:test`.

## Goals / Non-Goals

**Goals:**
- Deterministic worker execution inside an isolated `git worktree` with push/deploy guardrails enforced at both the OpenCode session permission layer and the git hook layer.
- Real-time lifecycle tracking over OpenCode HTTP + SSE without buffering blind `opencode run` subprocesses.
- Independent post-worker verification and machine-readable Review Packets (`review-packet.md` + `--json`).
- Minimal dependencies and clean separation between side-effect-free pure modules (`spec`, `packet` formatting) and I/O modules (`worktree`, `opencode`, `verify`, `store`).

**Non-Goals:**
- MCP server interface (`v0.2`), ACP backend abstraction (`v0.2+`), web/TUI dashboard, or automated `git push` / PR merging.
- Supporting OpenCode `v1` legacy APIs without `/api/session` `location`/`permissions`.

## Architecture & State Machine

```text
  [task.md]
      |
      v
  +-----------+   invalid    +------------------+
  | spec.ts   | -----------> | exit 1 (no disk) |
  +-----------+              +------------------+
      | valid
      v
  +--------------+
  | worktree.ts  |  git worktree add <runDir>/worktree -b <branch> <base>
  +--------------+  + worktree-local pre-push deny hook
      |
      v
  +--------------+  POST /api/session (location, model, permissions)
  | opencode.ts  |  POST /api/session/{id}/prompt
  +--------------+  GET  /api/event (SSE) + /api/session/active reconcile
      |
      +--> timeout / cancel -----> POST /interrupt -> timed_out | cancelled
      +--> permission.asked -----> POST /permission/reply(deny) + /interrupt -> blocked_on_permission
      +--> execution.failed -----> worker_failed
      |
      | execution.succeeded / idle
      v
  +-----------+   verify[]    +-------------------------+
  | verify.ts | ------------> | completed / verify_failed |
  +-----------+               +-------------------------+
      |
      v
  +-----------+
  | packet.ts |  writes review-packet.md + emits stdout / --json
  +-----------+
```

Run lifecycle states persisted in `state.json`:

```text
  pending --> running --> verifying --> completed
                 |            |
                 |            +-------> verify_failed
                 +--> worker_failed
                 +--> blocked_on_permission
                 +--> timed_out
                 +--> cancelled
```

## Decisions

1. **Direct OpenCode v2 HTTP + SSE over `@opencode/sdk` or `opencode run` subprocesses**
   - *Choice:* Thin native `fetch` + SSE line-parser client in `src/opencode.ts` talking to `/api/*` endpoints.
   - *Rationale:* Zero third-party SDK version skew against OpenCode `v2.4.5`; `opencode run` subprocesses had buffered logs, silent parent-shell termination, and hanging idle detection.
   - *Alternative:* `@opencode/sdk` (adds dependency coupling) or `opencode api` CLI shelling (slow process-spawn overhead per call).

2. **Worktree lifecycle owned by `opencode-dispatch` rather than `/api/worktree`**
   - *Choice:* Invoke `git worktree add` directly into `<stateDir>/runs/<run-id>/worktree` (outside the primary checkout) and pass `location.directory` to `POST /api/session`.
   - *Rationale:* Gives deterministic branch/base validation, exact placement next to run artifacts, isolated `pre-push` hook injection, and predictable cleanup (`clean`) independent of OpenCode internals.

3. **Worktree-local `pre-push` hook isolation via `extensions.worktreeConfig`**
   - *Choice:* Enable `extensions.worktreeConfig = true` on the target repo if unset, then write `git config --worktree core.hooksPath <runDir>/hooks` pointing to a tiny `pre-push` script (POSIX `#!/bin/sh` + `.cmd`/Git Bash compatibility — Git for Windows invokes hooks via Git Bash `sh`, so a `#!/bin/sh` `pre-push` script with `exit 1` works cross-platform).
   - *Rationale:* Setting `core.hooksPath` without `--worktree` would hijack hooks for the user's primary checkout. `--worktree` scopes it strictly to the worker's sandbox.
   - *Alternative:* Writing into `<gitdir>/worktrees/<name>/hooks` directly (note: Git resolves hooks from common `.git/hooks` unless `core.hooksPath` is set per worktree).

4. **Defense-in-depth permissions (`Permission.Ruleset` + deadlock handler)**
   - *Choice:* Pass explicit `Permission.Ruleset` on `POST /api/session` so file/read/edit/safe-shell tools work autonomously while `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, `gh repo delete*`, and `denyShell` patterns are `deny`. If an unanticipated `permission.asked` event still arrives, reply `deny` immediately and mark `blocked_on_permission`.
   - *Rationale:* Prevents both silent `--auto` accidents and unattended headless hangs.

5. **State directory location**
   - *Choice:* Default `<stateDir>` to `~/.local/state/opencode-dispatch` (overridable via `--state-dir` or `OPENCODE_DISPATCH_STATE_DIR`).
   - *Rationale:* Keeps target repositories completely clean (no untracked `.dispatch/` directory inside target repos or worktrees, avoiding `git status` noise).

6. **Minimal dependencies & module layout**
   - `package.json` (`"type": "module"`, `"bin": { "ocd": "./dist/cli.js", "opencode-dispatch": "./dist/cli.js" }`)
   - Runtime deps: `yaml` (strict frontmatter parsing) + `zod` (schema validation). Everything else (`node:fs/promises`, `node:child_process`, `node:http`/`fetch`, `node:test`, `node:assert`) uses Node 20+ built-ins.
   - Modules:
     - `src/cli.ts`: Argument parsing and command dispatch (`run`, `status`, `wait`, `collect`, `cancel`, `clean`).
     - `src/spec.ts`: Frontmatter extraction + `zod` schema + git pre-flight checks.
     - `src/store.ts`: Atomic JSON write (`write tmp + rename`), `events.jsonl` append, run listing.
     - `src/worktree.ts`: `git worktree add/remove`, `extensions.worktreeConfig` + `core.hooksPath`, git evidence collector (`log`, `diff --stat`, `status`).
     - `src/opencode.ts`: Server discovery, HTTP client, SSE parser, permission/timeout/interrupt handling.
     - `src/verify.ts`: Sequential shell execution (`spawn(command, { shell: true })` for consistent quoting across Windows `cmd.exe` and POSIX `/bin/sh`) with bounded stdout/stderr tails.
     - `src/packet.ts`: `review-packet.md` renderer and JSON serializer.

7. **Detached `run --detach` execution model**
   - *Choice:* `run --detach` performs pre-flight validation, creates the worktree + OpenCode session, sends the prompt synchronously, persists `sessionID` + `state.json`, and spawns a detached background monitor process (or hands off to `wait <run-id>`) rather than keeping the foreground CLI open.
   - *Rationale:* Lets orchestrating agents launch multiple workers in parallel across separate repos/branches and later invoke `ocd wait <run-id>` / `ocd collect <run-id>`.

## Risks / Trade-offs

- **OpenCode HTTP API surface drift** (openapi.json marks `/api/*` as experimental) -> Isolate all OpenCode endpoints and event names behind `src/opencode.ts` and validate against a local fake HTTP+SSE test server plus a smoke check against `opencode service status`.
- **Enabling `extensions.worktreeConfig` on an existing repo** -> `extensions.worktreeConfig` is standard Git (>= 2.20) and non-breaking, but before setting it we check `git config --get extensions.worktreeConfig` and document it; if a custom repo setup disallows it, fail cleanly before creating the session.
- **Permission rule syntax differences in OpenCode `Permission.Rule`** -> Verify exact `action`/`resource`/`effect` matching with a quick smoke probe against the live local OpenCode server during `apply` Task Group 4 before locking tests.
- **Detached background monitor termination on Windows** -> Because child processes spawned inside subshells can be reaped on shell exit (observed during manual dispatch earlier), `wait <run-id>` MUST work purely from persisted `state.json` (`sessionID`) + OpenCode server state (`/api/session/active`, `/api/session/{id}/message`, `/api/event`), so even if the detached monitor dies, `ocd wait` seamlessly resumes tracking and runs `verify.ts`.
