# Spec Delta: verify-gate

## Purpose

Executes verification commands independently inside the isolated worktree after the worker finishes, preventing unverified worker claims from passing as verified work.

## ADDED Requirements

### Requirement: Independent post-worker command execution
When a worker session completes cleanly (`worker_succeeded`) and `verify` contains one or more commands, the verify gate SHALL execute each command sequentially inside the worktree directory using the host shell and record each command's exit code, duration in milliseconds, and bounded stdout/stderr tails into `verify.json` and step log files.

#### Scenario: All verification commands exit zero
- **WHEN** a worker session finishes cleanly and every command in `verify` exits `0`
- **THEN** the verify gate SHALL mark verification `passed` and transition the run state to `completed`

#### Scenario: Any verification command fails
- **WHEN** a command in `verify` exits with a non-zero exit code
- **THEN** the verify gate SHALL stop further verification commands by default (unless `--continue-on-error` is enabled), record the failing exit code and output tail, transition the run state to `verify_failed`, and exit non-zero

### Requirement: Verification gating on worker outcome and empty list
If `verify` is empty, the verify gate SHALL record status `skipped` and allow a cleanly completed worker run to transition to `completed`. If the worker terminated in `worker_failed`, `blocked_on_permission`, `timed_out`, or `cancelled`, the verify gate MUST NOT run unless `--force-verify` is explicitly supplied.

#### Scenario: Empty verify list skips verification without error
- **WHEN** a worker completes cleanly for a task specification with no `verify` commands
- **THEN** `verify.json` SHALL record status `skipped` and the run SHALL transition to `completed`

#### Scenario: Failed or timed-out worker skips verify gate by default
- **WHEN** a worker session terminates with `timed_out` or `worker_failed` and `--force-verify` is not set
- **THEN** the verify gate SHALL NOT run and the run SHALL retain the worker's terminal failure status
