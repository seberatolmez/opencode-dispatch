# Proposal

## Why

Orchestrating worker models (such as `opencode-go/glm-5.3-flash`) from another coding agent or script via raw `opencode run` currently suffers from silent process deaths, buffered logs without live progress, hanging worker sessions with no deterministic completion signal, live-checkout collisions, prompt-only safety guardrails under `--auto`, and unverified worker claims. Now that the local machine tooling (`JAVA_HOME`, Maven, `gh`, Docker/Testcontainers) is standardized, we need a thin, deterministic CLI orchestrator that dispatches tasks into isolated worktrees over OpenCode's v2 HTTP/SSE API and collects independently verified review packets.

## What Changes

- Introduce a standalone TypeScript / Node.js (`>= 20`) CLI (`ocd` / `opencode-dispatch`) exposing `run`, `status`, `wait`, `collect`, `cancel`, and `clean` commands.
- Define a declarative YAML-frontmatter Markdown task specification (`task.md`) validating target repo, base ref, target branch, `providerID/modelID`, timeout, shell permission boundaries, and verification commands before making disk or API side effects.
- Isolate every worker run inside a dedicated `git worktree` with a local `pre-push` hook that blocks remote pushes.
- Integrate directly with the OpenCode v2 HTTP + SSE API (`POST /api/session`, `POST /api/session/{id}/prompt`, `GET /api/event`, `GET /api/session/active`, `POST /api/session/{id}/interrupt`, `GET /api/session/{id}/message`, `POST /api/session/{id}/permission/{requestID}/reply`) using per-session `Permission.Ruleset` rules and deterministic terminal/permission-deadlock resolution.
- Run `verify[]` commands independently inside the worktree after the worker stops and record exact exit codes and bounded output tails.
- Persist run state (`.dispatch/runs/<run-id>/`) and generate a structured `review-packet.md` (plus `--json` output) containing git evidence, verify gate results, and the worker's final reply.
- **Explicit Out-of-Scope (v0.1):** MCP server wrapper (planned v0.2), ACP multi-agent backends (planned v0.2+), TUI/web dashboard, automatic `git push` / PR creation / PR merge, and remote/distributed execution.

## Capabilities

### New Capabilities
- `task-spec`: Parse and pre-flight validate declarative Markdown task specifications (`task.md`) before creating worktrees or sessions.
- `worktree-sandbox`: Create, isolate, guard (`pre-push`), and clean up per-run git worktrees without touching the primary repository checkout or protected branches.
- `opencode-session-runner`: Discover an OpenCode v2 server, launch a scoped worker session with restrictive `Permission.Ruleset`, stream SSE lifecycle events, handle `permission.asked` deadlocks, and enforce timeouts/cancellation.
- `verify-gate`: Independently execute post-worker verification commands in the isolated worktree and record deterministic pass/fail evidence.
- `review-packet`: Persist run state/artifacts and produce human- and agent-readable review packets plus CLI inspection/management commands (`status`, `wait`, `collect`, `cancel`, `clean`).

### Modified Capabilities
<!-- None: greenfield v0.1 release. -->

## Impact

- **Repository files (planned in apply phase):** `package.json`, `tsconfig.json`, `src/{cli,spec,worktree,opencode,verify,packet,store}.ts`, and automated `node:test` suites.
- **External interfaces consumed:** Local `git` CLI and running OpenCode v2 HTTP/SSE server (`opencode service status` / `--server`).
- **Behavioral boundary:** Replaces ad-hoc `opencode run` shell orchestration with isolated worktrees, explicit permission rulesets, independent verification, and structured artifacts; leaves `git push` and PR creation/merging to the human or orchestrating parent agent.
