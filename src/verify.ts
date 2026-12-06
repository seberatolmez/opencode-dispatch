import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { VerifyResult, VerifyStepResult } from "./store.js";

export interface RunVerifyOptions {
  worktreePath: string;
  commands: string[];
  runDir: string;
  workerOutcome: string;
  continueOnError?: boolean;
  forceVerify?: boolean;
}

function tailText(text: string, maxLines = 40, maxBytes = 4096): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return "";
  const lines = trimmed.split(/\r?\n/);
  let tail = lines.slice(-maxLines).join("\n");
  if (Buffer.byteLength(tail, "utf8") > maxBytes) {
    tail = Buffer.from(tail, "utf8").subarray(-maxBytes).toString("utf8");
  }
  return tail;
}

function runShellCommand(
  command: string,
  cwd: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        durationMs: Date.now() - start,
      });
    });
  });
}

export async function runVerifyGate(opts: RunVerifyOptions): Promise<VerifyResult> {
  if (opts.workerOutcome !== "succeeded" && !opts.forceVerify) {
    return {
      status: "skipped",
      reason: `worker_not_succeeded (${opts.workerOutcome})`,
      steps: [],
    };
  }

  if (opts.commands.length === 0) {
    return {
      status: "skipped",
      reason: "no_verify_commands",
      steps: [],
    };
  }

  const logsDir = path.join(opts.runDir, "verify-logs");
  await fs.mkdir(logsDir, { recursive: true });

  const steps: VerifyStepResult[] = [];
  let allPassed = true;

  for (let i = 0; i < opts.commands.length; i++) {
    const command = opts.commands[i];
    const res = await runShellCommand(command, opts.worktreePath);
    const logFile = path.join(logsDir, `step-${i + 1}.log`);
    const combinedLog = [
      `$ ${command}`,
      `exitCode=${res.exitCode} durationMs=${res.durationMs}`,
      "--- stdout ---",
      res.stdout,
      "--- stderr ---",
      res.stderr,
    ].join("\n");
    await fs.writeFile(logFile, combinedLog, "utf8");

    steps.push({
      command,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      stdoutTail: tailText(res.stdout),
      stderrTail: tailText(res.stderr),
      logFile,
    });

    if (res.exitCode !== 0) {
      allPassed = false;
      if (!opts.continueOnError) {
        break;
      }
    }
  }

  return {
    status: allPassed ? "passed" : "failed",
    steps,
  };
}
