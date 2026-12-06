# Spec Delta: worktree-sandbox

## Purpose

Ensures every dispatched worker executes inside an isolated git worktree on a dedicated feature branch with a local push-blocking safeguard, leaving the primary repository checkout untouched.

## ADDED Requirements

### Requirement: Isolated worktree creation per run
For each run, the sandbox MUST create a dedicated git worktree outside the primary repository working tree on `<branch>` starting from `<base>` without modifying the checked-out branch or working tree state of the primary checkout.

#### Scenario: New branch worktree is created from base
- **WHEN** a run starts for a valid `repo`, `base`, and non-existent `<branch>`
- **THEN** the sandbox SHALL create an isolated worktree directory checked out at `<branch>` pointing to the commit of `<base>` while leaving the primary checkout unmodified

#### Scenario: Existing branch already checked out elsewhere is rejected
- **WHEN** `<branch>` is already checked out in the primary checkout or another active worktree
- **THEN** sandbox setup SHALL fail before starting an OpenCode session and report the conflicting worktree path

### Requirement: Worktree-local pre-push guardrail
Every created worktree SHALL have a worktree-local `pre-push` hook active that unconditionally aborts `git push` with a non-zero exit code and diagnostic message, without altering the repository's global git hooks or other checkouts.

#### Scenario: Worker or user attempts git push inside the worktree
- **WHEN** `git push` is invoked inside a dispatch worktree
- **THEN** the local `pre-push` hook SHALL fail with exit code `1` and print a message stating that remote pushes are blocked inside dispatch worktrees

#### Scenario: Primary checkout hooks remain unchanged
- **WHEN** a dispatch worktree installs its local `pre-push` hook
- **THEN** the primary repository's existing hook configuration and `git push` behavior in non-dispatch checkouts SHALL remain unaffected

### Requirement: Post-run preservation and explicit cleanup
Upon completion, failure, timeout, or cancellation, the sandbox SHALL preserve the worktree and branch so the orchestrator can inspect diffs and commits. The `clean <run-id>` command MUST remove the worktree directory and temporary hook files cleanly while keeping `<branch>` unless `--delete-branch` is explicitly passed.

#### Scenario: Clean removes worktree while keeping branch by default
- **WHEN** `clean <run-id>` is invoked without `--delete-branch`
- **THEN** the worktree directory and its git worktree registration SHALL be removed while `<branch>` remains available in `repo`

#### Scenario: Clean deletes branch only when requested
- **WHEN** `clean <run-id> --delete-branch` is invoked
- **THEN** the worktree directory and `<branch>` SHALL both be removed
