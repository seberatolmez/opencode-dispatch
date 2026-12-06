import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type RunStatus =
  | "pending"
  | "running"
  | "verifying"
  | "completed"
  | "verify_failed"
  | "worker_failed"
  | "blocked_on_permission"
  | "timed_out"
  | "cancelled";

export const TERMINAL_STATUSES = new Set<RunStatus>([
  "completed",
  "verify_failed",
  "worker_failed",
  "blocked_on_permission",
  "timed_out",
  "cancelled",
]);

export interface BlockedPermissionInfo {
  requestId: string;
  action: string;
  resources: string[];
  message?: string;
}

export interface VerifyStepResult {
  command: string;
  exitCode: number | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  logFile: string;
}

export interface VerifyResult {
  status: "passed" | "failed" | "skipped";
  reason?: string;
  steps: VerifyStepResult[];
}

export interface RunState {
  runId: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  repo: string;
  base: string;
  branch: string;
  model: string;
  title?: string;
  serverUrl?: string;
  sessionID?: string;
  worktreePath: string;
  hooksPath: string;
  timeoutSeconds: number;
  verifyCommands: string[];
  usage?: Record<string, unknown>;
  blockedPermission?: BlockedPermissionInfo;
  error?: string;
}

export function resolveStateDir(override?: string): string {
  if (override && override.trim()) {
    return path.resolve(override);
  }
  if (process.env.OPENCODE_DISPATCH_STATE_DIR?.trim()) {
    return path.resolve(process.env.OPENCODE_DISPATCH_STATE_DIR.trim());
  }
  return path.join(os.homedir(), ".local", "state", "opencode-dispatch");
}

export function generateRunId(branch: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const slug = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28) || "run";
  const rand = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${slug}-${rand}`;
}

export class RunStore {
  readonly stateDir: string;

  constructor(stateDir?: string) {
    this.stateDir = resolveStateDir(stateDir);
  }

  runsDir(): string {
    return path.join(this.stateDir, "runs");
  }

  runDir(runId: string): string {
    return path.join(this.runsDir(), runId);
  }

  statePath(runId: string): string {
    return path.join(this.runDir(runId), "state.json");
  }

  eventsPath(runId: string): string {
    return path.join(this.runDir(runId), "events.jsonl");
  }

  verifyPath(runId: string): string {
    return path.join(this.runDir(runId), "verify.json");
  }

  packetPath(runId: string): string {
    return path.join(this.runDir(runId), "review-packet.md");
  }

  async ensureRunDir(runId: string): Promise<string> {
    const dir = this.runDir(runId);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  async writeStateAtomic(state: RunState): Promise<void> {
    const dir = await this.ensureRunDir(state.runId);
    const target = this.statePath(state.runId);
    const tmp = path.join(dir, `.state.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await fs.rename(tmp, target);
  }

  async updateState(runId: string, patch: Partial<RunState>): Promise<RunState> {
    const current = await this.readState(runId);
    const next: RunState = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this.writeStateAtomic(next);
    return next;
  }

  async readState(runId: string): Promise<RunState> {
    const raw = await fs.readFile(this.statePath(runId), "utf8");
    return JSON.parse(raw) as RunState;
  }

  async appendEvent(runId: string, event: unknown): Promise<void> {
    await this.ensureRunDir(runId);
    await fs.appendFile(this.eventsPath(runId), JSON.stringify(event) + "\n", "utf8");
  }

  async readEvents(runId: string): Promise<unknown[]> {
    try {
      const raw = await fs.readFile(this.eventsPath(runId), "utf8");
      return raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  async writeVerifyResult(runId: string, result: VerifyResult): Promise<void> {
    const dir = await this.ensureRunDir(runId);
    const tmp = path.join(dir, `.verify.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(result, null, 2) + "\n", "utf8");
    await fs.rename(tmp, this.verifyPath(runId));
  }

  async readVerifyResult(runId: string): Promise<VerifyResult | null> {
    try {
      const raw = await fs.readFile(this.verifyPath(runId), "utf8");
      return JSON.parse(raw) as VerifyResult;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async writeReviewPacket(runId: string, markdown: string): Promise<void> {
    await this.ensureRunDir(runId);
    await fs.writeFile(this.packetPath(runId), markdown, "utf8");
  }

  async readReviewPacket(runId: string): Promise<string | null> {
    try {
      return await fs.readFile(this.packetPath(runId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async listRuns(): Promise<RunState[]> {
    let entries;
    try {
      entries = await fs.readdir(this.runsDir(), { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const runs: RunState[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        runs.push(await this.readState(entry.name));
      } catch {
        // Ignore incomplete run directories with no valid state.json
      }
    }
    runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return runs;
  }
}
