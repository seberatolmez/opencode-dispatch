import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  SpecValidationError,
  loadAndValidateTaskSpec,
  parseTaskMarkdown,
  validatePreFlight,
} from "../dist/spec.js";

function initTempGitRepo() {
  const dir = execFileSync("node", ["-e", "console.log(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ocd-spec-')))"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["init", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(path.join(dir, "README.md"))}, 'hi\\n')`]);
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "init"]);
  return dir;
}

test("parseTaskMarkdown parses valid frontmatter and applies defaults", () => {
  const raw = [
    "---",
    "repo: ./my-repo",
    "base: main",
    "branch: feat/demo",
    "model: opencode-go/glm-5.3-flash",
    "---",
    "",
    "Implement feature X.",
  ].join("\r\n");

  const spec = parseTaskMarkdown(raw, "C:\\work");
  assert.equal(spec.repo, path.resolve("C:\\work", "./my-repo"));
  assert.equal(spec.base, "main");
  assert.equal(spec.branch, "feat/demo");
  assert.equal(spec.providerID, "opencode-go");
  assert.equal(spec.modelID, "glm-5.3-flash");
  assert.equal(spec.timeoutSeconds, 900);
  assert.deepEqual(spec.verify, []);
  assert.deepEqual(spec.denyShell, []);
  assert.deepEqual(spec.allowShell, []);
  assert.equal(spec.prompt, "Implement feature X.");
});

test("parseTaskMarkdown rejects malformed model, missing fields, protected branch, and empty prompt", () => {
  assert.throws(
    () =>
      parseTaskMarkdown(`---\nrepo: .\nbase: main\nbranch: feat/a\nmodel: glm-5.3-flash\n---\n\nDo it`),
    (err) => err instanceof SpecValidationError && err.code === "INVALID_SCHEMA",
  );

  assert.throws(
    () =>
      parseTaskMarkdown(`---\nrepo: .\nbase: main\nbranch: main\nmodel: p/m\n---\n\nDo it`),
    (err) => err instanceof SpecValidationError && err.code === "INVALID_SCHEMA",
  );

  assert.throws(
    () =>
      parseTaskMarkdown(`---\nrepo: .\nbase: main\nbranch: MASTER\nmodel: p/m\n---\n\nDo it`),
    (err) => err instanceof SpecValidationError && err.code === "INVALID_SCHEMA",
  );

  assert.throws(
    () =>
      parseTaskMarkdown(`---\nrepo: .\nbase: main\nmodel: p/m\n---\n\nDo it`),
    (err) => err instanceof SpecValidationError && err.code === "INVALID_SCHEMA",
  );

  assert.throws(
    () =>
      parseTaskMarkdown(`---\nrepo: .\nbase: main\nbranch: feat/a\nmodel: p/m\n---\n   \n`),
    (err) => err instanceof SpecValidationError && err.code === "EMPTY_PROMPT",
  );
});

test("validatePreFlight rejects non-git dir and unknown base ref cleanly", async () => {
  const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-nongit-"));
  const repoDir = initTempGitRepo();
  try {
    const specNonGit = parseTaskMarkdown(
      `---\nrepo: ${nonGitDir}\nbase: main\nbranch: feat/a\nmodel: p/m\n---\n\nTask`,
    );
    await assert.rejects(
      () => validatePreFlight(specNonGit),
      (err) => err instanceof SpecValidationError && err.code === "NOT_GIT_REPO",
    );

    const specBadBase = parseTaskMarkdown(
      `---\nrepo: ${repoDir}\nbase: does-not-exist\nbranch: feat/a\nmodel: p/m\n---\n\nTask`,
    );
    await assert.rejects(
      () => validatePreFlight(specBadBase),
      (err) => err instanceof SpecValidationError && err.code === "BASE_REF_NOT_FOUND",
    );

    const taskFile = path.join(nonGitDir, "task.md");
    await fs.writeFile(
      taskFile,
      `---\nrepo: ${repoDir}\nbase: main\nbranch: feat/ok\nmodel: opencode-go/glm-5.3-flash\nverify:\n  - node -v\n---\n\nBuild it.\n`,
      "utf8",
    );
    const loaded = await loadAndValidateTaskSpec(taskFile);
    assert.equal(loaded.branch, "feat/ok");
    assert.deepEqual(loaded.verify, ["node -v"]);
  } finally {
    await fs.rm(nonGitDir, { recursive: true, force: true });
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
