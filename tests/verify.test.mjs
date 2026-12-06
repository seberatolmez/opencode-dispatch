import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { runVerifyGate } from "../dist/verify.js";

test("runVerifyGate handles passing, fail-fast, continueOnError, empty list, and worker_failed skips", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-verify-"));
  const worktreePath = path.join(root, "wt");
  const runDir = path.join(root, "run");
  await fs.mkdir(worktreePath, { recursive: true });
  await fs.mkdir(runDir, { recursive: true });

  try {
    // Empty commands -> skipped
    const emptyRes = await runVerifyGate({
      worktreePath,
      commands: [],
      runDir,
      workerOutcome: "succeeded",
    });
    assert.equal(emptyRes.status, "skipped");
    assert.equal(emptyRes.reason, "no_verify_commands");

    // Failed worker -> skipped unless forceVerify
    const skipWorkerRes = await runVerifyGate({
      worktreePath,
      commands: ['node -e "process.exit(0)"'],
      runDir,
      workerOutcome: "timed_out",
    });
    assert.equal(skipWorkerRes.status, "skipped");

    // Passing sequence
    const passRes = await runVerifyGate({
      worktreePath,
      commands: ['node -e "console.log(42)"', 'node -e "console.log(99)"'],
      runDir,
      workerOutcome: "succeeded",
    });
    assert.equal(passRes.status, "passed");
    assert.equal(passRes.steps.length, 2);
    assert.equal(passRes.steps[0].stdoutTail.trim(), "42");

    // Fail-fast stops after step 1
    const failFast = await runVerifyGate({
      worktreePath,
      commands: ['node -e "console.error(\'boom\'); process.exit(2)"', 'node -e "console.log(\'after\')"'],
      runDir,
      workerOutcome: "succeeded",
    });
    assert.equal(failFast.status, "failed");
    assert.equal(failFast.steps.length, 1);
    assert.equal(failFast.steps[0].exitCode, 2);
    assert.match(failFast.steps[0].stderrTail, /boom/);

    // continueOnError runs remaining commands
    const cont = await runVerifyGate({
      worktreePath,
      commands: ['node -e "process.exit(1)"', 'node -e "console.log(\'still-ran\')"'],
      runDir,
      workerOutcome: "succeeded",
      continueOnError: true,
    });
    assert.equal(cont.status, "failed");
    assert.equal(cont.steps.length, 2);
    assert.equal(cont.steps[1].exitCode, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
