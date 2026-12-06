import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { RunStore, generateRunId } from "../dist/store.js";

test("RunStore persists atomic state, appends events, stores verify, and lists newest-first", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-store-"));
  try {
    const store = new RunStore(tmp);
    const id1 = generateRunId("feat/first", new Date("2026-12-06T10:00:00Z"));
    const id2 = generateRunId("feat/second", new Date("2026-12-06T11:00:00Z"));

    await store.writeStateAtomic({
      runId: id1,
      status: "pending",
      createdAt: "2026-12-06T10:00:00.000Z",
      updatedAt: "2026-12-06T10:00:00.000Z",
      repo: "C:/repo",
      base: "main",
      branch: "feat/first",
      model: "opencode-go/glm-5.3-flash",
      worktreePath: path.join(store.runDir(id1), "worktree"),
      hooksPath: path.join(store.runDir(id1), "hooks"),
      timeoutSeconds: 900,
      verifyCommands: [],
    });

    await store.writeStateAtomic({
      runId: id2,
      status: "running",
      createdAt: "2026-12-06T11:00:00.000Z",
      updatedAt: "2026-12-06T11:00:00.000Z",
      repo: "C:/repo",
      base: "main",
      branch: "feat/second",
      model: "opencode-go/glm-5.3-flash",
      worktreePath: path.join(store.runDir(id2), "worktree"),
      hooksPath: path.join(store.runDir(id2), "hooks"),
      timeoutSeconds: 900,
      verifyCommands: ["pnpm test"],
    });

    const updated = await store.updateState(id1, { status: "completed" });
    assert.equal(updated.status, "completed");

    await store.appendEvent(id2, { type: "session.created", seq: 1 });
    await store.appendEvent(id2, { type: "session.idle", seq: 2 });
    const events = await store.readEvents(id2);
    assert.equal(events.length, 2);

    await store.writeVerifyResult(id2, { status: "passed", steps: [] });
    const verify = await store.readVerifyResult(id2);
    assert.equal(verify?.status, "passed");

    const list = await store.listRuns();
    assert.deepEqual(
      list.map((r) => r.runId),
      [id2, id1],
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
