import test from "node:test";
import assert from "node:assert/strict";
import { buildReviewPacket, renderReviewPacketMarkdown } from "../dist/packet.js";

test("buildReviewPacket and renderReviewPacketMarkdown include git, verify, and worker evidence", () => {
  const packet = buildReviewPacket({
    state: {
      runId: "20261206-feat-demo-a1b2",
      status: "verify_failed",
      createdAt: "2026-12-06T20:00:00.000Z",
      updatedAt: "2026-12-06T20:05:00.000Z",
      repo: "C:/repo",
      base: "main",
      branch: "feat/demo",
      model: "opencode-go/glm-5.3-flash",
      sessionID: "ses_123",
      worktreePath: "C:/state/runs/20261206-feat-demo-a1b2/worktree",
      hooksPath: "C:/state/runs/20261206-feat-demo-a1b2/hooks",
      timeoutSeconds: 900,
      verifyCommands: ["pnpm test"],
    },
    git: {
      commits: [{ hash: "abcdef1234567", subject: "feat: add widget" }],
      diffStat: " src/widget.ts | 12 ++++++++++++\n 1 file changed, 12 insertions(+)",
      dirtyFiles: [],
    },
    verify: {
      status: "failed",
      steps: [
        {
          command: "pnpm test",
          exitCode: 1,
          durationMs: 320,
          stdoutTail: "",
          stderrTail: "AssertionError: expected 2 to equal 3",
          logFile: "step-1.log",
        },
      ],
    },
    workerFinalReply: "Implemented widget and committed.",
  });

  assert.equal(packet.runId, "20261206-feat-demo-a1b2");
  assert.equal(packet.commits.length, 1);
  assert.equal(packet.verify?.status, "failed");
  assert.equal(packet.workerFinalReply, "Implemented widget and committed.");

  const md = renderReviewPacketMarkdown(packet);
  assert.match(md, /# Review Packet: 20261206-feat-demo-a1b2/);
  assert.match(md, /abcdef1/);
  assert.match(md, /AssertionError: expected 2 to equal 3/);
  assert.match(md, /Implemented widget and committed\./);
});
