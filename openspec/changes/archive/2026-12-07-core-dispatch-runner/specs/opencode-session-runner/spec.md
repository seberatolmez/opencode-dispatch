# Spec Delta: opencode-session-runner

## Purpose

Manages OpenCode v2 server discovery, scoped session creation with restrictive worker permissions, SSE lifecycle tracking, permission-deadlock prevention, and timeout or cancellation interruption.

## ADDED Requirements

### Requirement: OpenCode server discovery
The runner MUST resolve the OpenCode v2 server base URL using the precedence order: explicit `--server` flag, `OPENCODE_SERVER_URL` environment variable, then the URL reported by `opencode service status`. If no reachable OpenCode server responds, the runner SHALL fail fast with an actionable error before prompting.

#### Scenario: Server URL resolved from running background service
- **WHEN** neither `--server` nor `OPENCODE_SERVER_URL` is provided and `opencode service status` prints a reachable HTTP URL
- **THEN** the runner SHALL target that URL for session API calls

#### Scenario: Unreachable server fails fast
- **WHEN** the resolved OpenCode server URL is unreachable or returns a connection error
- **THEN** the runner SHALL exit non-zero with an actionable error message and clean up or mark the run failed

### Requirement: Scoped session creation with worker permission ruleset
The runner MUST create a new OpenCode session targeting the isolated worktree directory (`location.directory`), the specified `model` (`providerID` and `id`), run correlation metadata, and a session-level `permissions` ruleset that allows non-destructive workspace work while hard-denying destructive or remote-mutating shell commands (`git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, `gh repo delete*`, plus any `denyShell` patterns from the task specification).

#### Scenario: Worker session denies destructive shell commands
- **WHEN** the runner creates a worker session for a task specification
- **THEN** the `POST /api/session` payload SHALL set `location.directory` to the worktree path and include explicit `deny` rules for `git push*`, `gh workflow run*`, `gh pr merge*`, `gh release*`, `gh repo delete*`, and every pattern in `denyShell`

### Requirement: Deterministic SSE lifecycle tracking and terminal reconciliation
After sending the task prompt (`POST /api/session/{id}/prompt`), the runner SHALL subscribe to the server SSE stream (`GET /api/event`) and persist events belonging to that `sessionID` into `events.jsonl`. The runner MUST detect completion from terminal session lifecycle events (`session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`, or `session.idle`) and reconcile against `GET /api/session/active` on stream disconnect or EOF so completed runs never hang.

#### Scenario: Session completes cleanly via SSE terminal event
- **WHEN** the worker session emits `session.execution.succeeded` or transitions to `session.idle`
- **THEN** the runner SHALL close the event subscription, record the completion timestamp and usage metadata, and proceed to the verification gate

#### Scenario: Stream EOF reconciles against active sessions
- **WHEN** the SSE stream disconnects unexpectedly before a terminal event is seen and `GET /api/session/active` confirms the session is no longer active
- **THEN** the runner SHALL inspect session messages/status to finalize the worker outcome instead of hanging indefinitely

### Requirement: Headless permission deadlock handling
Because workers execute unattended without a human terminal UI, if a `permission.asked` event arrives for the worker session, the runner SHALL NOT wait indefinitely; it MUST reply `deny` via the permission reply endpoint, interrupt the session if needed, record the requested action and resource, and transition the run to `blocked_on_permission`.

#### Scenario: Unpermitted action asked during headless run
- **WHEN** the OpenCode server emits `permission.asked` for the active worker `sessionID`
- **THEN** the runner SHALL send a `deny` reply for that `requestID`, interrupt the session, record the action and resource in run state, and exit with a non-zero status reflecting `blocked_on_permission`

### Requirement: Timeout and user cancellation enforcement
If `timeoutSeconds` elapses before the worker reaches a terminal state, or when `cancel <run-id>` is invoked, the runner SHALL send an interrupt request (`POST /api/session/{id}/interrupt`) to the OpenCode server and transition the run state to `timed_out` or `cancelled` respectively.

#### Scenario: Worker exceeds configured timeout
- **WHEN** `timeoutSeconds` expires while the worker session is still active
- **THEN** the runner SHALL invoke `POST /api/session/{id}/interrupt`, mark the run status as `timed_out`, and skip the verification gate

#### Scenario: User cancels an active run
- **WHEN** `cancel <run-id>` is invoked for a run in `running` state
- **THEN** the runner SHALL invoke `POST /api/session/{id}/interrupt` and update the run status to `cancelled`
