import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CLI_PATH = path.resolve("dist/cli.js");

function startCliMockServer(repoWorktreeMutator) {
  let active = {};
  let interrupted = 0;

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

        if (req.method === "GET" && req.url === "/api/session/active") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: active }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/session") {
          const dir = body.location?.directory;
          active = { ses_cli1: { type: "running" } };
          if (repoWorktreeMutator && dir) {
            await repoWorktreeMutator(dir);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_cli1", permissions: body.permissions } }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/session/ses_cli1/prompt") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { ok: true } }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/session/ses_cli1/interrupt") {
          interrupted++;
          active = {};
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === "GET" && req.url === "/api/session/ses_cli1") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_cli1", outcome: interrupted ? "interrupted" : "succeeded" } }));
          return;
        }
        if (req.method === "GET" && req.url === "/api/session/ses_cli1/message") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "m1", type: "assistant", content: [{ type: "text", text: "Worker finished cleanly." }] }],
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/api/event") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
          setTimeout(() => {
            active = {};
            res.write(
              `data: ${JSON.stringify({ type: "session.execution.succeeded", data: { sessionID: "ses_cli1" } })}\n\n`,
            );
            res.end();
          }, 50);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        getInterrupted: () => interrupted,
      });
    });
  });
}

async function runCliProc(args) {
  try {
    const { stdout, stderr } = await execFileAsync("node", [CLI_PATH, ...args], { encoding: "utf8" });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("CLI supports run --detach, status, wait, collect --json, cancel, and clean", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-cli-"));
  const repo = path.join(root, "repo");
  const stateDir = path.join(root, "state");

  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  await fs.writeFile(path.join(repo, "README.md"), "base\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"]);

  const mock = await startCliMockServer(async (wtDir) => {
    await fs.writeFile(path.join(wtDir, "feature.txt"), "added\n", "utf8");
    execFileSync("git", ["-C", wtDir, "add", "."]);
    execFileSync("git", ["-C", wtDir, "commit", "-m", "feat: worker output"]);
  });

  try {
    const taskPath = path.join(root, "task.md");
    await fs.writeFile(
      taskPath,
      [
        "---",
        `repo: ${repo}`,
        "base: main",
        "branch: feat/cli-test",
        "model: opencode-go/glm-5.3-flash",
        "verify:",
        "  - node -e \"if (!require('fs').existsSync('feature.txt')) process.exit(2)\"",
        "---",
        "",
        "Create feature.txt and commit.",
      ].join("\n"),
      "utf8",
    );

    // 1. run --detach --json
    const runRes = await runCliProc(["run", taskPath, "--detach", "--json", "--server", mock.url, "--state-dir", stateDir]);
    assert.equal(runRes.status, 0, runRes.stderr);
    const runJson = JSON.parse(runRes.stdout);
    assert.equal(runJson.status, "running");
    const runId = runJson.runId;

    // 2. status --json (list)
    const listRes = await runCliProc(["status", "--json", "--state-dir", stateDir]);
    assert.equal(listRes.status, 0);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.length, 1);
    assert.equal(listJson[0].runId, runId);

    // 3. wait --json
    const waitRes = await runCliProc(["wait", runId, "--json", "--server", mock.url, "--state-dir", stateDir]);
    assert.equal(waitRes.status, 0, waitRes.stderr);
    const waitJson = JSON.parse(waitRes.stdout);
    assert.equal(waitJson.status, "completed");
    assert.equal(waitJson.commits.length, 1);
    assert.equal(waitJson.verify.status, "passed");
    assert.equal(waitJson.workerFinalReply, "Worker finished cleanly.");

    // 4. collect --json
    const collectRes = await runCliProc(["collect", runId, "--json", "--server", mock.url, "--state-dir", stateDir]);
    assert.equal(collectRes.status, 0);
    assert.equal(JSON.parse(collectRes.stdout).status, "completed");

    // 5. clean (keeps branch)
    const cleanRes = await runCliProc(["clean", runId, "--json", "--state-dir", stateDir]);
    assert.equal(cleanRes.status, 0);
    assert.equal(JSON.parse(cleanRes.stdout).branchDeleted, false);

    // 6. cancel flow on second run
    const task2 = path.join(root, "task2.md");
    await fs.writeFile(
      task2,
      `---\nrepo: ${repo}\nbase: main\nbranch: feat/cli-cancel\nmodel: opencode-go/glm-5.3-flash\n---\n\nDo work.\n`,
      "utf8",
    );
    const run2 = JSON.parse(
      (await runCliProc(["run", task2, "--detach", "--json", "--server", mock.url, "--state-dir", stateDir])).stdout,
    );
    const cancelRes = await runCliProc(["cancel", run2.runId, "--json", "--server", mock.url, "--state-dir", stateDir]);
    assert.equal(cancelRes.status, 0);
    assert.equal(JSON.parse(cancelRes.stdout).status, "cancelled");
    assert.equal(mock.getInterrupted(), 1);
    await runCliProc(["clean", run2.runId, "--delete-branch", "--state-dir", stateDir]);
  } finally {
    mock.server.closeAllConnections?.();
    mock.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
