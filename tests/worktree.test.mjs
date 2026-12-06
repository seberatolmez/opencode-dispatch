import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  WorktreeError,
  collectGitEvidence,
  createWorktree,
  removeWorktree,
} from "../dist/worktree.js";

async function createRepoWithOrigin() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-wt-"));
  const origin = path.join(root, "origin.git");
  const primary = path.join(root, "primary");
  const runDir = path.join(root, "run-1");

  execFileSync("git", ["init", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-b", "main", primary]);
  execFileSync("git", ["-C", primary, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", primary, "config", "user.name", "Test"]);
  await fs.writeFile(path.join(primary, "file.txt"), "hello\n", "utf8");
  execFileSync("git", ["-C", primary, "add", "."]);
  execFileSync("git", ["-C", primary, "commit", "-m", "initial"]);
  execFileSync("git", ["-C", primary, "remote", "add", "origin", origin]);
  execFileSync("git", ["-C", primary, "push", "-u", "origin", "main"]);

  return { root, origin, primary, runDir };
}

test("worktree isolates branch, blocks push locally, preserves primary hooks, and cleans cleanly", async () => {
  const { root, primary, runDir } = await createRepoWithOrigin();
  const worktreePath = path.join(runDir, "worktree");
  const hooksPath = path.join(runDir, "hooks");

  try {
    await createWorktree({
      repo: primary,
      base: "main",
      branch: "feat/worker-slice",
      worktreePath,
      hooksPath,
    });

    // Primary checkout stays on main and untouched
    const primaryBranch = execFileSync("git", ["-C", primary, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
    assert.equal(primaryBranch, "main");

    // Existing checked-out branch fails cleanly
    await assert.rejects(
      () =>
        createWorktree({
          repo: primary,
          base: "main",
          branch: "main",
          worktreePath: path.join(root, "run-bad", "worktree"),
          hooksPath: path.join(root, "run-bad", "hooks"),
        }),
      (err) => err instanceof WorktreeError && err.code === "BRANCH_ALREADY_CHECKED_OUT",
    );

    // Commit a change inside worktree
    await fs.writeFile(path.join(worktreePath, "worker.txt"), "done\n", "utf8");
    execFileSync("git", ["-C", worktreePath, "add", "."]);
    execFileSync("git", ["-C", worktreePath, "commit", "-m", "feat: worker change"]);

    // pre-push inside worktree MUST fail
    const pushWorktree = spawnSync("git", ["-C", worktreePath, "push", "origin", "feat/worker-slice"], {
      encoding: "utf8",
    });
    assert.notEqual(pushWorktree.status, 0);
    assert.match(pushWorktree.stderr, /remote push blocked inside dispatch worktree/);

    // Primary checkout push MUST still succeed (hooks unaffected)
    await fs.writeFile(path.join(primary, "main-edit.txt"), "ok\n", "utf8");
    execFileSync("git", ["-C", primary, "add", "."]);
    execFileSync("git", ["-C", primary, "commit", "-m", "chore: primary edit"]);
    const pushPrimary = spawnSync("git", ["-C", primary, "push", "origin", "main"], {
      encoding: "utf8",
    });
    assert.equal(pushPrimary.status, 0, pushPrimary.stderr);

    // Collect git evidence
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "uncommitted\n", "utf8");
    const evidence = await collectGitEvidence(worktreePath, "main");
    assert.equal(evidence.commits.length, 1);
    assert.equal(evidence.commits[0].subject, "feat: worker change");
    assert.match(evidence.diffStat, /worker\.txt/);
    assert.ok(evidence.dirtyFiles.some((f) => f.includes("dirty.txt")));

    // Clean without --delete-branch preserves the branch
    const resKeep = await removeWorktree({
      repo: primary,
      worktreePath,
      branch: "feat/worker-slice",
      hooksPath,
      deleteBranch: false,
    });
    assert.equal(resKeep.branchDeleted, false);
    const branchesAfterKeep = execFileSync("git", ["-C", primary, "branch", "--list", "feat/worker-slice"], {
      encoding: "utf8",
    });
    assert.match(branchesAfterKeep, /feat\/worker-slice/);

    // Clean with --delete-branch deletes the branch
    const resDel = await removeWorktree({
      repo: primary,
      worktreePath,
      branch: "feat/worker-slice",
      hooksPath,
      deleteBranch: true,
    });
    assert.equal(resDel.branchDeleted, true);
    const branchesAfterDel = execFileSync("git", ["-C", primary, "branch", "--list", "feat/worker-slice"], {
      encoding: "utf8",
    }).trim();
    assert.equal(branchesAfterDel, "");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
