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

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync("node", [CLI_PATH, ...args], { encoding: "utf8" });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("end-to-end foreground run, verify_failed gating, and permission deadlock", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-e2e-"));
  const repo = path.join(root, "repo");
  const stateDir = path.join(root, "state");

  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  await fs.writeFile(path.join(repo, "index.txt"), "v1\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"]);

  let seq = 0;
  let scenario = "succeed";
  const sessions = new Map();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

      if (req.method === "GET" && req.url === "/api/session/active") {
        const active = {};
        for (const [id, info] of sessions) {
          if (info.active) active[id] = { type: "running" };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: active }));
        return;
      }

      if (req.method === "POST" && req.url === "/api/session") {
        const sid = `ses_e2e_${++seq}`;
        const dir = body.location.directory;
        sessions.set(sid, { active: true, dir, outcome: undefined, permissions: body.permissions });
        if (scenario === "succeed" || scenario === "verify_fail") {
          await fs.writeFile(path.join(dir, "output.txt"), "generated\n", "utf8");
          execFileSync("git", ["-C", dir, "add", "."]);
          execFileSync("git", ["-C", dir, "commit", "-m", "feat: add output"]);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { id: sid } }));
        return;
      }

      const promptMatch = req.url?.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { ok: true } }));
        return;
      }

      const permMatch = req.url?.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/);
      if (req.method === "POST" && permMatch) {
        res.writeHead(204);
        res.end();
        return;
      }

      const intMatch = req.url?.match(/^\/api\/session\/([^/]+)\/interrupt$/);
      if (req.method === "POST" && intMatch) {
        const s = sessions.get(intMatch[1]);
        if (s) {
          s.active = false;
          s.outcome = "interrupted";
        }
        res.writeHead(204);
        res.end();
        return;
      }

      const msgMatch = req.url?.match(/^\/api\/session\/([^/]+)\/message$/);
      if (req.method === "GET" && msgMatch) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "m1", type: "assistant", content: [{ type: "text", text: "E2E reply." }] }],
          }),
        );
        return;
      }

      if (req.method === "GET" && req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
        const latestSid = `ses_e2e_${seq}`;
        setTimeout(() => {
          const s = sessions.get(latestSid);
          if (scenario === "perm_block") {
            res.write(
              `data: ${JSON.stringify({
                type: "permission.asked",
                data: { id: "perm_e2e", sessionID: latestSid, action: "shell", resources: ["git push origin x"] },
              })}\n\n`,
            );
          } else {
            if (s) {
              s.active = false;
              s.outcome = "succeeded";
            }
            res.write(
              `data: ${JSON.stringify({ type: "session.execution.succeeded", data: { sessionID: latestSid } })}\n\n`,
            );
          }
          res.end();
        }, 40);
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Foreground happy path
    scenario = "succeed";
    const t1 = path.join(root, "t1.md");
    await fs.writeFile(
      t1,
      `---\nrepo: ${repo}\nbase: main\nbranch: feat/e2e-ok\nmodel: opencode-go/glm-5.3-flash\nverify:\n  - node -e "if (!require('fs').existsSync('output.txt')) process.exit(1)"\n---\n\nAdd output.\n`,
      "utf8",
    );
    const res1 = await runCli(["run", t1, "--json", "--server", url, "--state-dir", stateDir]);
    assert.equal(res1.status, 0, res1.stderr);
    const p1 = JSON.parse(res1.stdout);
    assert.equal(p1.status, "completed");
    assert.equal(p1.commits[0].subject, "feat: add output");
    assert.match(p1.diffStat, /output\.txt/);
    assert.equal(p1.verify.status, "passed");
    assert.equal(p1.workerFinalReply, "E2E reply.");
    // Verify primary repo stayed untouched on main
    const mainBranch = execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim();
    assert.equal(mainBranch, "main");
    await runCli(["clean", p1.runId, "--state-dir", stateDir]);

    // 2. Verify failure exits non-zero and preserves review packet
    scenario = "verify_fail";
    const t2 = path.join(root, "t2.md");
    await fs.writeFile(
      t2,
      `---\nrepo: ${repo}\nbase: main\nbranch: feat/e2e-vfail\nmodel: opencode-go/glm-5.3-flash\nverify:\n  - node -e "process.exit(3)"\n---\n\nFail verify.\n`,
      "utf8",
    );
    const res2 = await runCli(["run", t2, "--json", "--server", url, "--state-dir", stateDir]);
    assert.notEqual(res2.status, 0);
    const p2 = JSON.parse(res2.stdout);
    assert.equal(p2.status, "verify_failed");
    assert.equal(p2.verify.steps[0].exitCode, 3);
    await runCli(["clean", p2.runId, "--delete-branch", "--state-dir", stateDir]);

    // 3. Permission deadlock transitions to blocked_on_permission and skips verify
    scenario = "perm_block";
    const t3 = path.join(root, "t3.md");
    await fs.writeFile(
      t3,
      `---\nrepo: ${repo}\nbase: main\nbranch: feat/e2e-perm\nmodel: opencode-go/glm-5.3-flash\nverify:\n  - node -e "process.exit(0)"\n---\n\nTry push.\n`,
      "utf8",
    );
    const res3 = await runCli(["run", t3, "--json", "--server", url, "--state-dir", stateDir]);
    assert.notEqual(res3.status, 0);
    const p3 = JSON.parse(res3.stdout);
    assert.equal(p3.status, "blocked_on_permission");
    assert.equal(p3.verify.status, "skipped");
    assert.equal(p3.blockedPermission.action, "shell");
    await runCli(["clean", p3.runId, "--delete-branch", "--state-dir", stateDir]);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
