# Spec Delta: review-packet

## Purpose

Persists structured run state and emits an independently verified review packet plus CLI inspection and lifecycle commands (`status`, `wait`, `collect`, `cancel`, `clean`) for orchestrating agents and humans.

## ADDED Requirements

### Requirement: Durable per-run state persistence
Every dispatch run MUST create a unique run identifier and persist its machine-readable state in `<stateDir>/runs/<run-id>/` containing `state.json` (run metadata, lifecycle status, branch, worktree path, `sessionID`, timestamps, error/block reason), `events.jsonl` (appended SSE events for the session), `verify.json` (verification step outcomes), and `review-packet.md`.

#### Scenario: Run state survives process termination and is inspectable
- **WHEN** a run transitions through `pending`, `running`, `verifying`, and a terminal state
- **THEN** `state.json` SHALL be updated atomically on each state transition so `status <run-id>` reports accurate progress and timestamps

### Requirement: Review packet generation with git, verify, and worker evidence
The `collect <run-id>` command and foreground `run` completion SHALL assemble a Review Packet containing run status, git commit/diff/dirty evidence, `verify.json` command results, and the worker's final reply fetched from the session API. It MUST support both Markdown (`review-packet.md` / stdout) and `--json` output.

#### Scenario: Review packet emitted as JSON for an orchestrating agent
- **WHEN** `collect <run-id> --json` is invoked after a run finishes
- **THEN** the CLI SHALL output valid JSON containing `runId`, `status`, `branch`, `worktreePath`, `commits`, `diffStat`, `dirtyFiles`, `verify`, and `workerFinalReply`

#### Scenario: Detached run can be awaited and collected later
- **WHEN** `run task.md --detach` is followed by `wait <run-id>` and `collect <run-id>`
- **THEN** `run --detach` SHALL print the `runId` immediately after session launch, `wait <run-id>` SHALL block until the run reaches a terminal state (running the verify gate if needed), and `collect <run-id>` SHALL emit the completed Review Packet

### Requirement: Run listing and status inspection
Invoking `status` without a `<run-id>` SHALL list recorded runs with their IDs, target branches, repos, statuses, and timestamps; invoking `status <run-id>` SHALL print the detailed status of that run (and reconcile against `GET /api/session/active` if the recorded state is still `running`).

#### Scenario: Listing recorded runs
- **WHEN** `status --json` is invoked with multiple runs stored under `<stateDir>/runs/`
- **THEN** the CLI SHALL return a JSON array of run summaries ordered newest-first without mutating any worktree
