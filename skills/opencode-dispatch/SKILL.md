---
name: opencode-dispatch
description: Hand a coding task to an OpenCode model as a sub-agent through the ocd CLI, in an isolated git worktree with independent verification. Use when the user asks to run sub-agents on OpenCode models, delegate work to a cheaper model, use ocd or opencode-dispatch, or dispatch a task to an opencode worker instead of doing it in the main session.
---

# opencode-dispatch (`ocd`)

`ocd` runs one task on one OpenCode model and returns a Review Packet: what was committed, which verify commands passed, and what the worker said. The worker edits a separate git worktree, so the current checkout is never touched and the worker cannot push.

## Before the first run

1. `ocd --help` must print usage. If it does not, install from https://github.com/seberatolmez/opencode-dispatch following its README.
2. An OpenCode server must be running (`opencode service start`).

## One task, one run

1. Write `task.md` for the task. Use a new file per task and a `branch` name that does not exist yet in the target repository.

   ```markdown
   ---
   repo: <absolute path to the target repository root>
   base: main
   branch: <new branch name>
   model: <providerID>/<modelID>
   title: <short task title>
   timeoutSeconds: 900
   verify:
     - <command that proves the work, e.g. pnpm test>
   ---

   <What to implement, and what "done" means. Tell the worker to commit on this branch and not to push.>
   ```

2. Dispatch and wait:

   ```bash
   ocd run task.md --detach --json      # returns runId, sessionID, branch, worktreePath
   ocd wait <run-id> --json             # blocks until the worker is done; prints the Review Packet
   ```

   For a short task, `ocd run task.md --json` does both in one command.

3. Judge the result by the JSON, not by the worker's wording:
   - `status` is `completed` and `verify.status` is `passed`: the work is on `branch`.
   - `status` is `verify_failed`: read `verify.steps[].stderrTail` and the full log at `verify.steps[].logFile`, then decide whether to fix it yourself or send a follow-up task.
   - `status` is `blocked_on_permission`, `timed_out`, `worker_failed`, or `cancelled`: read `error` and `blockedPermission`. Do not retry with the same task file; change what caused the failure first.

4. Clean up:

   ```bash
   ocd clean <run-id>                    # removes the worktree, keeps the branch
   ocd clean <run-id> --delete-branch    # also deletes the branch, for rejected work
   ```

## Choosing the branch

A branch can be used by only one run. An existing branch is rejected with `BRANCH_ALREADY_EXISTS` or `BRANCH_ALREADY_CHECKED_OUT`.

- **Independent tasks:** give each its own branch from the same `base`. They can run at the same time; merge the branches afterwards.
- **A task that builds on an earlier one:** wait for the first run, then set the second task's `base` to the first run's branch and give it a new `branch`.
- **Read-only tasks** (review, explanation, search): still needs its own branch. The worker makes no commits, so finish with `clean --delete-branch`.

Always pass the `runId` from `run` to `wait`, `collect`, and `clean`. Do not invent a run id.

## Rules

- Put real checks in `verify[]`. The worker saying "tests pass" is not verification.
- Do not push, merge, or open a pull request for the worker's branch unless the user asks.
- One task file per run. To correct a run, write a new task file with a new branch.
- Report back to the user with the status, the verify result, and the branch name.
