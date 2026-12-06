import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenCodeClient,
  OpenCodeError,
  buildWorkerPermissions,
  resolveServerConnection,
} from "../dist/opencode.js";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("resolveServerConnection applies precedence and loads local service.json Basic auth", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ocd-oc-"));
  try {
    const stateSvc = path.join(tmp, "state-service.json");
    const cfgSvc = path.join(tmp, "cfg-service.json");
    await fs.writeFile(stateSvc, JSON.stringify({ url: "http://127.0.0.1:28894", password: "pw1" }));
    await fs.writeFile(cfgSvc, JSON.stringify({ password: "pw2" }));

    const fromCli = await resolveServerConnection({
      cliServer: "http://127.0.0.1:4096/",
      specServer: "http://127.0.0.1:5000",
      env: { OPENCODE_SERVER_URL: "http://127.0.0.1:6000" },
      stateServicePath: stateSvc,
      configServicePath: cfgSvc,
    });
    assert.equal(fromCli.baseUrl, "http://127.0.0.1:4096");
    assert.equal(fromCli.authHeader, undefined);

    const fromState = await resolveServerConnection({
      env: {},
      stateServicePath: stateSvc,
      configServicePath: cfgSvc,
    });
    assert.equal(fromState.baseUrl, "http://127.0.0.1:28894");
    assert.equal(fromState.authHeader, `Basic ${Buffer.from("opencode:pw1").toString("base64")}`);

    const fromExec = await resolveServerConnection({
      env: {},
      stateServicePath: path.join(tmp, "missing.json"),
      configServicePath: path.join(tmp, "missing2.json"),
      execServiceStatus: async () => "http://127.0.0.1:29999\n",
    });
    assert.equal(fromExec.baseUrl, "http://127.0.0.1:29999");

    await assert.rejects(
      () =>
        resolveServerConnection({
          env: {},
          stateServicePath: path.join(tmp, "missing.json"),
          configServicePath: path.join(tmp, "missing2.json"),
          execServiceStatus: async () => "",
        }),
      (err) => err instanceof OpenCodeError && err.code === "SERVER_NOT_FOUND",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("buildWorkerPermissions places default and custom deny rules after allows", () => {
  const rules = buildWorkerPermissions({
    allowShell: ["pnpm test*"],
    denyShell: ["rm -rf /*"],
  });
  const denyGitPush = rules.find((r) => r.action === "shell" && r.resource === "git push*");
  const denyCustom = rules.find((r) => r.action === "shell" && r.resource === "rm -rf /*");
  const allowAllShell = rules.findIndex((r) => r.action === "shell" && r.resource === "*" && r.effect === "allow");
  const denyIdx = rules.findIndex((r) => r.action === "shell" && r.resource === "git push*" && r.effect === "deny");
  assert.equal(denyGitPush?.effect, "deny");
  assert.equal(denyCustom?.effect, "deny");
  assert.ok(allowAllShell !== -1 && denyIdx > allowAllShell);
});

test("OpenCodeClient handles createSession, SSE completion, permission deadlock, EOF reconciliation, and timeout", async () => {
  let mode = "clean";
  let active = true;
  let capturedCreateBody = null;
  let permissionReplies = [];
  let interrupts = 0;

  const { server, url } = await startMockServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/session") {
        capturedCreateBody = JSON.parse(bodyStr);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { id: "ses_test1", permissions: capturedCreateBody.permissions } }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/session/ses_test1/prompt") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { ok: true } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/session/active") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: active ? { ses_test1: { type: "running" } } : {} }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/session/ses_test1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { id: "ses_test1", outcome: "succeeded" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/session/ses_test1/interrupt") {
        interrupts++;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "DELETE" && req.url?.startsWith("/api/debug/location?")) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && req.url === "/api/session/ses_test1/permission/perm_1/reply") {
        permissionReplies.push(JSON.parse(bodyStr));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && req.url === "/api/session/ses_test1/message") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "m1", type: "user", content: [{ type: "text", text: "go" }] },
              { id: "m2", type: "assistant", content: [{ type: "text", text: "All done." }] },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
        if (mode === "clean") {
          res.write(`data: ${JSON.stringify({ type: "session.tool.called", data: { sessionID: "ses_test1", name: "edit" } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "session.usage.updated", data: { sessionID: "ses_test1", cost: 0.01 } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "session.execution.succeeded", data: { sessionID: "ses_test1" } })}\n\n`);
          res.end();
        } else if (mode === "permission") {
          res.write(
            `data: ${JSON.stringify({
              type: "permission.asked",
              data: { id: "perm_1", sessionID: "ses_test1", action: "shell", resources: ["git push origin main"] },
            })}\n\n`,
          );
          res.end();
        } else if (mode === "eof_reconcile") {
          active = false;
          res.end();
        } else if (mode === "hang") {
          // keep open to trigger timeout
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    const client = new OpenCodeClient({ baseUrl: url });
    const session = await client.createSession({
      directory: "C:/wt",
      providerID: "opencode-go",
      modelID: "glm-5.3-flash",
      permissions: buildWorkerPermissions({ allowShell: [], denyShell: [] }),
    });
    assert.equal(session.id, "ses_test1");
    assert.equal(capturedCreateBody.location.directory, "C:/wt");

    // 1. Clean SSE completion
    const seen = [];
    const cleanRes = await client.waitForSession({
      sessionID: "ses_test1",
      timeoutSeconds: 5,
      onEvent: (ev) => seen.push(ev.type),
    });
    assert.equal(cleanRes.outcome, "succeeded");
    assert.deepEqual(seen, ["session.tool.called", "session.usage.updated", "session.execution.succeeded"]);
    assert.equal(await client.getFinalAssistantReply("ses_test1"), "All done.");

    // 2. Permission deadlock handling
    mode = "permission";
    const permRes = await client.waitForSession({ sessionID: "ses_test1", timeoutSeconds: 5 });
    assert.equal(permRes.outcome, "blocked_on_permission");
    assert.equal(permRes.blockedPermission.action, "shell");
    assert.equal(permissionReplies[0].decision, "reject");
    assert.equal(interrupts, 1);

    // 3. EOF reconciliation
    mode = "eof_reconcile";
    const eofRes = await client.waitForSession({ sessionID: "ses_test1", timeoutSeconds: 5 });
    assert.equal(eofRes.outcome, "succeeded");

    // 4. Timeout
    mode = "hang";
    active = true;
    const toRes = await client.waitForSession({ sessionID: "ses_test1", timeoutSeconds: 0.2 });
    assert.equal(toRes.outcome, "timed_out");
    assert.equal(interrupts, 2);

    // 5. Evict location
    await client.evictLocation("C:/wt");
  } finally {
    server.close();
  }
});
