import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_DENY_SHELL, TaskSpec } from "./spec.js";
import { BlockedPermissionInfo } from "./store.js";

const execFileAsync = promisify(execFile);

/**
 * OpenCode v2.4.5 verified wire contract:
 * - Local service state (`~/.local/state/opencode/service.json`) stores `{ url, password }`
 *   and requests require HTTP Basic auth (`opencode:<password>`).
 * - `POST /api/session` accepts `{ title, agent, model: { providerID, id }, location: { directory }, metadata, permissions }`.
 * - `POST /api/session/{id}/permission/{requestID}/reply` uses `decision: "once" | "always" | "reject"`.
 */

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface ServerConnection {
  baseUrl: string;
  authHeader?: string;
}

export interface SessionInfo {
  id: string;
  projectID?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  cost?: number;
  tokens?: Record<string, unknown>;
  time?: {
    created: number;
    updated: number;
    busy?: number;
    idle?: number;
  };
  permissions?: PermissionRule[];
}

export interface OpenCodeEvent {
  id?: string;
  created?: number;
  type: string;
  data?: Record<string, unknown>;
}

export type WaitOutcome =
  | { outcome: "succeeded"; usage?: Record<string, unknown> }
  | { outcome: "worker_failed"; error: string; usage?: Record<string, unknown> }
  | { outcome: "blocked_on_permission"; blockedPermission: BlockedPermissionInfo; usage?: Record<string, unknown> }
  | { outcome: "timed_out"; usage?: Record<string, unknown> }
  | { outcome: "cancelled"; usage?: Record<string, unknown> };

export class OpenCodeError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "OpenCodeError";
    this.code = code;
    this.status = status;
  }
}

export interface ResolveServerOptions {
  cliServer?: string;
  specServer?: string;
  env?: NodeJS.ProcessEnv;
  stateServicePath?: string;
  configServicePath?: string;
  execServiceStatus?: () => Promise<string>;
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function defaultExecServiceStatus(): Promise<string> {
  const { stdout, stderr } = await execFileAsync("opencode", ["service", "status"], {
    windowsHide: true,
    shell: process.platform === "win32",
  });
  return `${stdout}\n${stderr}`;
}

export async function resolveServerConnection(opts: ResolveServerOptions = {}): Promise<ServerConnection> {
  const env = opts.env ?? process.env;
  const stateServicePath =
    opts.stateServicePath ?? path.join(os.homedir(), ".local", "state", "opencode", "service.json");
  const configServicePath =
    opts.configServicePath ?? path.join(os.homedir(), ".config", "opencode", "service.json");

  const stateService = await readJsonFile(stateServicePath);
  const configService = await readJsonFile(configServicePath);

  const explicitUrl =
    opts.cliServer?.trim() ||
    opts.specServer?.trim() ||
    env.OPENCODE_SERVER_URL?.trim() ||
    "";

  let baseUrl = explicitUrl;
  if (!baseUrl && typeof stateService?.url === "string" && stateService.url.trim()) {
    baseUrl = stateService.url.trim();
  }

  if (!baseUrl) {
    const runStatus = opts.execServiceStatus ?? defaultExecServiceStatus;
    try {
      const statusText = await runStatus();
      const match = statusText.match(/https?:\/\/[^\s"'<>]+/);
      if (match) {
        baseUrl = match[0];
      }
    } catch {
      // Handled below
    }
  }

  if (!baseUrl) {
    throw new OpenCodeError(
      "SERVER_NOT_FOUND",
      "Could not resolve OpenCode server URL. Pass --server, set OPENCODE_SERVER_URL, or start `opencode service start`.",
    );
  }

  baseUrl = baseUrl.replace(/\/+$/, "");

  const envPassword = env.OPENCODE_SERVER_PASSWORD?.trim();
  const envUsername = env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  const localPassword =
    (typeof stateService?.password === "string" && stateService.password) ||
    (typeof configService?.password === "string" && configService.password) ||
    undefined;

  const stateUrl = typeof stateService?.url === "string" ? stateService.url.trim().replace(/\/+$/, "") : "";
  const password = envPassword || (!explicitUrl || explicitUrl.replace(/\/+$/, "") === stateUrl ? localPassword : undefined);

  const authHeader = password
    ? `Basic ${Buffer.from(`${envUsername}:${password}`, "utf8").toString("base64")}`
    : undefined;

  return { baseUrl, authHeader };
}

export function buildWorkerPermissions(spec: Pick<TaskSpec, "allowShell" | "denyShell">): PermissionRule[] {
  const rules: PermissionRule[] = [
    { action: "read", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "write", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "list", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
  ];

  for (const pattern of spec.allowShell) {
    rules.push({ action: "shell", resource: pattern, effect: "allow" });
  }

  const denials = new Set<string>([...DEFAULT_DENY_SHELL, ...spec.denyShell]);
  for (const pattern of denials) {
    rules.push({ action: "shell", resource: pattern, effect: "deny" });
  }

  return rules;
}

export class OpenCodeClient {
  readonly baseUrl: string;
  private readonly authHeader?: string;

  constructor(conn: ServerConnection) {
    this.baseUrl = conn.baseUrl.replace(/\/+$/, "");
    this.authHeader = conn.authHeader;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra ?? {}) };
    if (this.authHeader) {
      h.Authorization = this.authHeader;
    }
    return h;
  }

  private async requestJson<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${apiPath}`, {
        method,
        headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new OpenCodeError(
        "SERVER_UNREACHABLE",
        `Cannot reach OpenCode server at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new OpenCodeError(
        res.status === 401 ? "UNAUTHORIZED" : "HTTP_ERROR",
        `OpenCode ${method} ${apiPath} failed with HTTP ${res.status}: ${text.slice(0, 300)}`,
        res.status,
      );
    }
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  async checkHealth(): Promise<void> {
    await this.getActiveSessions();
  }

  async createSession(input: {
    directory: string;
    providerID: string;
    modelID: string;
    title?: string;
    agent?: string;
    metadata?: Record<string, unknown>;
    permissions: PermissionRule[];
  }): Promise<SessionInfo> {
    const res = await this.requestJson<{ data: SessionInfo }>("POST", "/api/session", {
      title: input.title,
      agent: input.agent,
      model: { providerID: input.providerID, id: input.modelID },
      location: { directory: input.directory },
      metadata: input.metadata,
      permissions: input.permissions,
    });
    return res.data;
  }

  async getSession(sessionID: string): Promise<SessionInfo> {
    const res = await this.requestJson<{ data: SessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionID)}`,
    );
    return res.data;
  }

  async getActiveSessions(): Promise<Record<string, unknown>> {
    const res = await this.requestJson<{ data: Record<string, unknown> }>("GET", "/api/session/active");
    return res.data ?? {};
  }

  async sendPrompt(sessionID: string, text: string): Promise<void> {
    await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text });
  }

  async interruptSession(sessionID: string): Promise<void> {
    await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, {});
  }

  async evictLocation(directory: string): Promise<void> {
    const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
    await this.requestJson("DELETE", `/api/debug/location?${query}`);
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    message: string,
  ): Promise<void> {
    await this.requestJson(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { decision, message },
    );
  }

  async getFinalAssistantReply(sessionID: string): Promise<string> {
    const res = await this.requestJson<{
      data: Array<{
        id: string;
        type?: string;
        role?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
    }>("GET", `/api/session/${encodeURIComponent(sessionID)}/message`);

    const messages = res?.data ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.type === "assistant" || msg.role === "assistant") {
        const parts = (msg.content ?? [])
          .filter((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0)
          .map((p) => p.text!.trim());
        if (parts.length > 0) {
          return parts.join("\n\n");
        }
      }
    }
    return "";
  }

  async waitForSession(opts: {
    sessionID: string;
    timeoutSeconds: number;
    onEvent?: (ev: OpenCodeEvent) => void | Promise<void>;
    signal?: AbortSignal;
    reconnectDelayMs?: number;
  }): Promise<WaitOutcome> {
    const deadlineMs = Date.now() + opts.timeoutSeconds * 1000;
    const reconnectDelayMs = opts.reconnectDelayMs ?? 250;
    let lastUsage: Record<string, unknown> | undefined;

    while (true) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        await this.interruptSession(opts.sessionID).catch(() => {});
        return { outcome: "timed_out", usage: lastUsage };
      }
      if (opts.signal?.aborted) {
        await this.interruptSession(opts.sessionID).catch(() => {});
        return { outcome: "cancelled", usage: lastUsage };
      }

      const ac = new AbortController();
      let timedOut = false;
      let userCancelled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, remainingMs);

      const onAbort = () => {
        userCancelled = true;
        ac.abort();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const outcome = await this.consumeSseUntilDoneOrEof({
          sessionID: opts.sessionID,
          signal: ac.signal,
          onEvent: async (ev) => {
            if (ev.type === "session.usage.updated" && ev.data) {
              lastUsage = ev.data;
            }
            if (opts.onEvent) {
              await opts.onEvent(ev);
            }
          },
        });

        if (outcome) {
          return { ...outcome, usage: lastUsage };
        }

        // Stream ended cleanly/EOF before terminal event: reconcile with active + session info
        const active = await this.getActiveSessions();
        if (!(opts.sessionID in active)) {
          const info = await this.getSession(opts.sessionID);
          if (info.outcome === "failed") {
            return { outcome: "worker_failed", error: "Session ended with outcome=failed", usage: lastUsage };
          }
          if (info.outcome === "interrupted") {
            return { outcome: "cancelled", usage: lastUsage };
          }
          return { outcome: "succeeded", usage: lastUsage };
        }
      } catch (err) {
        if (timedOut) {
          await this.interruptSession(opts.sessionID).catch(() => {});
          return { outcome: "timed_out", usage: lastUsage };
        }
        if (userCancelled) {
          await this.interruptSession(opts.sessionID).catch(() => {});
          return { outcome: "cancelled", usage: lastUsage };
        }
        // Transient SSE drop: reconcile before reconnecting
        try {
          const active = await this.getActiveSessions();
          if (!(opts.sessionID in active)) {
            const info = await this.getSession(opts.sessionID);
            if (info.outcome === "failed") {
              return { outcome: "worker_failed", error: "Session ended with outcome=failed", usage: lastUsage };
            }
            if (info.outcome === "interrupted") {
              return { outcome: "cancelled", usage: lastUsage };
            }
            return { outcome: "succeeded", usage: lastUsage };
          }
        } catch {
          throw err;
        }
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }

      if (timedOut) {
        await this.interruptSession(opts.sessionID).catch(() => {});
        return { outcome: "timed_out", usage: lastUsage };
      }
      if (userCancelled) {
        await this.interruptSession(opts.sessionID).catch(() => {});
        return { outcome: "cancelled", usage: lastUsage };
      }

      await new Promise((r) => setTimeout(r, Math.min(reconnectDelayMs, Math.max(10, deadlineMs - Date.now()))));
    }
  }

  private async consumeSseUntilDoneOrEof(opts: {
    sessionID: string;
    signal: AbortSignal;
    onEvent: (ev: OpenCodeEvent) => Promise<void>;
  }): Promise<WaitOutcome | null> {
    const res = await fetch(`${this.baseUrl}/api/event`, {
      method: "GET",
      headers: this.headers({ Accept: "text/event-stream" }),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      throw new OpenCodeError("SSE_FAILED", `GET /api/event failed with HTTP ${res.status}`, res.status);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];

    const flushEvent = async (): Promise<WaitOutcome | null> => {
      if (dataLines.length === 0) return null;
      const raw = dataLines.join("\n").trim();
      dataLines = [];
      if (!raw) return null;

      let ev: OpenCodeEvent;
      try {
        ev = JSON.parse(raw) as OpenCodeEvent;
      } catch {
        return null;
      }

      const evSession = ev.data?.sessionID;
      if (evSession !== opts.sessionID) {
        return null;
      }

      await opts.onEvent(ev);

      if (ev.type === "permission.asked") {
        const requestId = String(ev.data?.id ?? "");
        const action = String(ev.data?.action ?? "unknown");
        const resources = Array.isArray(ev.data?.resources)
          ? ev.data!.resources.map((r) => String(r))
          : [];
        const message = typeof ev.data?.message === "string" ? ev.data.message : undefined;
        if (requestId) {
          await this.replyPermission(
            opts.sessionID,
            requestId,
            "reject",
            "Blocked by opencode-dispatch headless policy",
          ).catch(() => {});
        }
        await this.interruptSession(opts.sessionID).catch(() => {});
        return {
          outcome: "blocked_on_permission",
          blockedPermission: { requestId, action, resources, message },
        };
      }

      if (ev.type === "session.execution.succeeded" || ev.type === "session.idle") {
        return { outcome: "succeeded" };
      }

      if (ev.type === "session.execution.failed") {
        const msg =
          (typeof ev.data?.error === "string" && ev.data.error) ||
          (typeof ev.data?.message === "string" && ev.data.message) ||
          "Worker execution failed";
        return { outcome: "worker_failed", error: msg };
      }

      if (ev.type === "session.execution.interrupted") {
        return { outcome: "cancelled" };
      }

      return null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
          buffer = buffer.slice(nlIdx + 1);
          if (line === "") {
            const outcome = await flushEvent();
            if (outcome) return outcome;
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
      if (buffer.trim().startsWith("data:")) {
        dataLines.push(buffer.trim().slice(5).trimStart());
      }
      return await flushEvent();
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}
