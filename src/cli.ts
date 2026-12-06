#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import {
  OpenCodeClient,
  OpenCodeError,
  WaitOutcome,
  buildWorkerPermissions,
  resolveServerConnection,
} from "./opencode.js";
import { ReviewPacket, buildReviewPacket, renderReviewPacketMarkdown } from "./packet.js";
import { SpecValidationError, loadAndValidateTaskSpec } from "./spec.js";
import { RunState, RunStore, TERMINAL_STATUSES, generateRunId } from "./store.js";
import { runVerifyGate } from "./verify.js";
import { collectGitEvidence, createWorktree, removeWorktree } from "./worktree.js";

interface ParsedArgs {
  command?: string;
  positionals: string[];
  detach: boolean;
  json: boolean;
  deleteBranch: boolean;
  continueOnError: boolean;
  forceVerify: boolean;
  help: boolean;
  version: boolean;
  server?: string;
  stateDir?: string;
}

const HELP_TEXT = `opencode-dispatch (ocd) v0.1.0

Usage:
  ocd run <task.md> [options]     Create worktree, launch OpenCode worker, wait & verify
  ocd status [<run-id>] [options] Show run status (or list all recorded runs)
  ocd wait <run-id> [options]     Wait for a detached run, run verify gate, emit packet
  ocd collect <run-id> [options]  Print Review Packet (Markdown or --json)
  ocd cancel <run-id> [options]   Interrupt active worker session and mark cancelled
  ocd clean <run-id> [options]    Remove run worktree (keeps branch unless --delete-branch)

Options:
  --detach              Launch session and return runId immediately (run only)
  --json                Emit machine-readable JSON output
  --server <url>        OpenCode server URL (overrides task.md / env / service status)
  --state-dir <dir>     Run state directory (default: ~/.local/state/opencode-dispatch)
  --continue-on-error   Run all verify commands even after a failure (run, wait)
  --force-verify        Run verify commands even if worker did not finish cleanly
  --delete-branch       Also delete the git branch when cleaning up (clean only)
  -h, --help            Show this help message
  -v, --version         Show version
`;

export function parseArgs(argv: string[]): ParsedArgs {
  const res: ParsedArgs = {
    positionals: [],
    detach: false,
    json: false,
    deleteBranch: false,
    continueOnError: false,
    forceVerify: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      res.help = true;
    } else if (arg === "-v" || arg === "--version") {
      res.version = true;
    } else if (arg === "--detach") {
      res.detach = true;
    } else if (arg === "--json") {
      res.json = true;
    } else if (arg === "--delete-branch") {
      res.deleteBranch = true;
    } else if (arg === "--continue-on-error") {
      res.continueOnError = true;
    } else if (arg === "--force-verify") {
      res.forceVerify = true;
    } else if (arg === "--server") {
      const val = argv[++i];
      if (!val) throw new Error("--server requires a URL argument");
      res.server = val;
    } else if (arg.startsWith("--server=")) {
      res.server = arg.slice("--server=".length);
    } else if (arg === "--state-dir") {
      const val = argv[++i];
      if (!val) throw new Error("--state-dir requires a directory argument");
      res.stateDir = val;
    } else if (arg.startsWith("--state-dir=")) {
      res.stateDir = arg.slice("--state-dir=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!res.command) {
      res.command = arg;
    } else {
      res.positionals.push(arg);
    }
  }
  return res;
}

function exitCodeForStatus(status: RunState["status"]): number {
  return status === "completed" ? 0 : 1;
}

async function resolveClient(cliServer?: string, specOrStateServer?: string): Promise<{
  client: OpenCodeClient;
  baseUrl: string;
}> {
  const conn = await resolveServerConnection({
    cliServer,
    specServer: specOrStateServer,
  });
  return { client: new OpenCodeClient(conn), baseUrl: conn.baseUrl };
}

async function waitOutcomeForSession(
  client: OpenCodeClient,
  store: RunStore,
  state: RunState,
): Promise<WaitOutcome> {
  if (!state.sessionID) {
    return { outcome: "worker_failed", error: "Run has no recorded sessionID" };
  }

  const active = await client.getActiveSessions();
  if (!(state.sessionID in active)) {
    const info = await client.getSession(state.sessionID);
    if (info.outcome === "failed") {
      return { outcome: "worker_failed", error: "Session ended with outcome=failed" };
    }
    if (info.outcome === "interrupted") {
      return { outcome: "cancelled" };
    }
    return { outcome: "succeeded" };
  }

  const startedMs = state.startedAt ? Date.parse(state.startedAt) : Date.now();
  const elapsedSec = Math.max(0, (Date.now() - startedMs) / 1000);
  const remainingSec = Math.max(1, state.timeoutSeconds - elapsedSec);

  return client.waitForSession({
    sessionID: state.sessionID,
    timeoutSeconds: remainingSec,
    onEvent: async (ev) => {
      await store.appendEvent(state.runId, ev);
    },
  });
}

async function buildPacketForState(
  store: RunStore,
  state: RunState,
  client?: OpenCodeClient,
): Promise<ReviewPacket> {
  let git = { commits: [] as { hash: string; subject: string }[], diffStat: "", dirtyFiles: [] as string[] };
  try {
    await fs.stat(state.worktreePath);
    git = await collectGitEvidence(state.worktreePath, state.base);
  } catch {
    // Worktree may already have been cleaned
  }

  const verify = await store.readVerifyResult(state.runId);
  let workerFinalReply = "";
  if (client && state.sessionID) {
    workerFinalReply = await client.getFinalAssistantReply(state.sessionID).catch(() => "");
  }

  return buildReviewPacket({ state, git, verify, workerFinalReply });
}

async function finalizeRun(opts: {
  store: RunStore;
  runId: string;
  client: OpenCodeClient;
  continueOnError: boolean;
  forceVerify: boolean;
}): Promise<{ state: RunState; packet: ReviewPacket; markdown: string }> {
  let state = await opts.store.readState(opts.runId);

  if (!TERMINAL_STATUSES.has(state.status)) {
    const waitRes = await waitOutcomeForSession(opts.client, opts.store, state);

    if (waitRes.outcome === "succeeded") {
      state = await opts.store.updateState(opts.runId, {
        status: "verifying",
        usage: waitRes.usage ?? state.usage,
      });
      const verify = await runVerifyGate({
        worktreePath: state.worktreePath,
        commands: state.verifyCommands,
        runDir: opts.store.runDir(opts.runId),
        workerOutcome: "succeeded",
        continueOnError: opts.continueOnError,
        forceVerify: opts.forceVerify,
      });
      await opts.store.writeVerifyResult(opts.runId, verify);
      state = await opts.store.updateState(opts.runId, {
        status: verify.status === "failed" ? "verify_failed" : "completed",
        finishedAt: new Date().toISOString(),
      });
    } else {
      const verify = await runVerifyGate({
        worktreePath: state.worktreePath,
        commands: state.verifyCommands,
        runDir: opts.store.runDir(opts.runId),
        workerOutcome: waitRes.outcome,
        continueOnError: opts.continueOnError,
        forceVerify: opts.forceVerify,
      });
      await opts.store.writeVerifyResult(opts.runId, verify);
      state = await opts.store.updateState(opts.runId, {
        status: waitRes.outcome,
        finishedAt: new Date().toISOString(),
        usage: waitRes.usage ?? state.usage,
        blockedPermission: waitRes.outcome === "blocked_on_permission" ? waitRes.blockedPermission : undefined,
        error: waitRes.outcome === "worker_failed" ? waitRes.error : undefined,
      });
    }
  }

  const packet = await buildPacketForState(opts.store, state, opts.client);
  const markdown = renderReviewPacketMarkdown(packet);
  await opts.store.writeReviewPacket(opts.runId, markdown);
  return { state, packet, markdown };
}

async function cmdRun(args: ParsedArgs, store: RunStore): Promise<number> {
  const taskPath = args.positionals[0];
  if (!taskPath) {
    throw new Error("Usage: ocd run <task.md> [options]");
  }

  const spec = await loadAndValidateTaskSpec(taskPath);
  const { client, baseUrl } = await resolveClient(args.server, spec.serverUrl);
  await client.checkHealth();

  const runId = generateRunId(spec.branch);
  const runDir = store.runDir(runId);
  const worktreePath = path.join(runDir, "worktree");
  const hooksPath = path.join(runDir, "hooks");

  await createWorktree({
    repo: spec.repo,
    base: spec.base,
    branch: spec.branch,
    worktreePath,
    hooksPath,
  });

  const now = new Date().toISOString();
  const initialState: RunState = {
    runId,
    status: "pending",
    createdAt: now,
    updatedAt: now,
    repo: spec.repo,
    base: spec.base,
    branch: spec.branch,
    model: spec.model,
    title: spec.title,
    serverUrl: baseUrl,
    worktreePath,
    hooksPath,
    timeoutSeconds: spec.timeoutSeconds,
    verifyCommands: spec.verify,
  };
  await store.writeStateAtomic(initialState);

  let session;
  try {
    session = await client.createSession({
      directory: worktreePath,
      providerID: spec.providerID,
      modelID: spec.modelID,
      title: spec.title ?? spec.branch,
      agent: spec.agent,
      metadata: {
        dispatchRunId: runId,
        branch: spec.branch,
        repo: spec.repo,
      },
      permissions: buildWorkerPermissions(spec),
    });
    await store.updateState(runId, {
      sessionID: session.id,
      status: "running",
      startedAt: new Date().toISOString(),
    });
    await client.sendPrompt(session.id, spec.prompt);
  } catch (err) {
    await store.updateState(runId, {
      status: "worker_failed",
      finishedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {});
    throw err;
  }

  if (args.detach) {
    const detachedInfo = {
      runId,
      status: "running",
      sessionID: session.id,
      branch: spec.branch,
      worktreePath,
    };
    if (args.json) {
      console.log(JSON.stringify(detachedInfo, null, 2));
    } else {
      console.log(`Dispatched ${runId}`);
      console.log(`  session:  ${session.id}`);
      console.log(`  branch:   ${spec.branch}`);
      console.log(`  worktree: ${worktreePath}`);
    }
    return 0;
  }

  const { state, packet, markdown } = await finalizeRun({
    store,
    runId,
    client,
    continueOnError: args.continueOnError,
    forceVerify: args.forceVerify,
  });

  if (args.json) {
    console.log(JSON.stringify(packet, null, 2));
  } else {
    console.log(markdown);
  }
  return exitCodeForStatus(state.status);
}

async function cmdStatus(args: ParsedArgs, store: RunStore): Promise<number> {
  const runId = args.positionals[0];
  if (!runId) {
    const runs = await store.listRuns();
    if (args.json) {
      console.log(JSON.stringify(runs, null, 2));
    } else if (runs.length === 0) {
      console.log("No runs recorded.");
    } else {
      for (const r of runs) {
        console.log(`${r.runId}\t${r.status}\t${r.branch}\t${r.repo}`);
      }
    }
    return 0;
  }

  let state = await store.readState(runId);
  if (state.status === "running" && state.sessionID) {
    try {
      const { client } = await resolveClient(args.server, state.serverUrl);
      const active = await client.getActiveSessions();
      if (!(state.sessionID in active)) {
        const info = await client.getSession(state.sessionID);
        if (info.outcome === "failed") {
          state = await store.updateState(runId, {
            status: "worker_failed",
            finishedAt: new Date().toISOString(),
            error: "Session ended with outcome=failed",
          });
        } else if (info.outcome === "interrupted") {
          state = await store.updateState(runId, {
            status: "cancelled",
            finishedAt: new Date().toISOString(),
          });
        }
      }
    } catch {
      // Server offline: report persisted state as-is
    }
  }

  if (args.json) {
    console.log(JSON.stringify(state, null, 2));
  } else {
    console.log(`${state.runId}: ${state.status}`);
    console.log(`  branch:   ${state.branch} (base: ${state.base})`);
    console.log(`  repo:     ${state.repo}`);
    console.log(`  worktree: ${state.worktreePath}`);
    if (state.sessionID) console.log(`  session:  ${state.sessionID}`);
    if (state.error) console.log(`  error:    ${state.error}`);
  }
  return 0;
}

async function cmdWait(args: ParsedArgs, store: RunStore): Promise<number> {
  const runId = args.positionals[0];
  if (!runId) {
    throw new Error("Usage: ocd wait <run-id> [options]");
  }
  const existing = await store.readState(runId);
  const { client } = await resolveClient(args.server, existing.serverUrl);
  const { state, packet, markdown } = await finalizeRun({
    store,
    runId,
    client,
    continueOnError: args.continueOnError,
    forceVerify: args.forceVerify,
  });

  if (args.json) {
    console.log(JSON.stringify(packet, null, 2));
  } else {
    console.log(markdown);
  }
  return exitCodeForStatus(state.status);
}

async function cmdCollect(args: ParsedArgs, store: RunStore): Promise<number> {
  const runId = args.positionals[0];
  if (!runId) {
    throw new Error("Usage: ocd collect <run-id> [options]");
  }
  const state = await store.readState(runId);
  let client: OpenCodeClient | undefined;
  try {
    ({ client } = await resolveClient(args.server, state.serverUrl));
  } catch {
    client = undefined;
  }

  const packet = await buildPacketForState(store, state, client);
  const markdown = renderReviewPacketMarkdown(packet);
  await store.writeReviewPacket(runId, markdown);

  if (args.json) {
    console.log(JSON.stringify(packet, null, 2));
  } else {
    console.log(markdown);
  }
  return 0;
}

async function cmdCancel(args: ParsedArgs, store: RunStore): Promise<number> {
  const runId = args.positionals[0];
  if (!runId) {
    throw new Error("Usage: ocd cancel <run-id> [options]");
  }
  const state = await store.readState(runId);
  if (state.sessionID) {
    const { client } = await resolveClient(args.server, state.serverUrl);
    await client.interruptSession(state.sessionID).catch(() => {});
  }
  const next = await store.updateState(runId, {
    status: "cancelled",
    finishedAt: new Date().toISOString(),
  });
  if (args.json) {
    console.log(JSON.stringify(next, null, 2));
  } else {
    console.log(`Cancelled ${runId}`);
  }
  return 0;
}

async function cmdClean(args: ParsedArgs, store: RunStore): Promise<number> {
  const runId = args.positionals[0];
  if (!runId) {
    throw new Error("Usage: ocd clean <run-id> [options]");
  }
  const state = await store.readState(runId);
  try {
    const { client } = await resolveClient(args.server, state.serverUrl);
    await client.evictLocation(state.worktreePath).catch(() => {});
  } catch {
    // Server offline: proceed directly with git worktree removal
  }
  const result = await removeWorktree({
    repo: state.repo,
    worktreePath: state.worktreePath,
    branch: state.branch,
    hooksPath: state.hooksPath,
    deleteBranch: args.deleteBranch,
  });
  const payload = { runId, branch: state.branch, ...result };
  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `Cleaned ${runId}: worktreeRemoved=${result.worktreeRemoved}, branchDeleted=${result.branchDeleted} (${state.branch})`,
    );
  }
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (args.version) {
    console.log("0.1.0");
    return 0;
  }

  if (args.help || !args.command) {
    console.log(HELP_TEXT);
    return args.help ? 0 : 1;
  }

  const store = new RunStore(args.stateDir);
  try {
    switch (args.command) {
      case "run":
        return await cmdRun(args, store);
      case "status":
        return await cmdStatus(args, store);
      case "wait":
        return await cmdWait(args, store);
      case "collect":
        return await cmdCollect(args, store);
      case "cancel":
        return await cmdCancel(args, store);
      case "clean":
        return await cmdClean(args, store);
      default:
        console.error(`Unknown command: ${args.command}`);
        console.error(HELP_TEXT);
        return 1;
    }
  } catch (err) {
    if (err instanceof SpecValidationError || err instanceof OpenCodeError) {
      console.error(`[${err.code}] ${err.message}`);
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }
}

const isEntrypoint =
  process.argv[1] &&
  (path.resolve(process.argv[1]).endsWith("cli.js") || path.resolve(process.argv[1]).endsWith("cli.ts"));

if (isEntrypoint) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
