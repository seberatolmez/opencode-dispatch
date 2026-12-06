import { RunState, RunStatus, VerifyResult } from "./store.js";
import { GitCommitInfo, GitEvidence } from "./worktree.js";

export interface ReviewPacket {
  runId: string;
  status: RunStatus;
  repo: string;
  base: string;
  branch: string;
  model: string;
  title?: string;
  sessionID?: string;
  worktreePath: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  commits: GitCommitInfo[];
  diffStat: string;
  dirtyFiles: string[];
  verify: VerifyResult | null;
  workerFinalReply: string;
  usage?: Record<string, unknown>;
  blockedPermission?: RunState["blockedPermission"];
  error?: string;
}

export function buildReviewPacket(input: {
  state: RunState;
  git: GitEvidence;
  verify: VerifyResult | null;
  workerFinalReply: string;
}): ReviewPacket {
  return {
    runId: input.state.runId,
    status: input.state.status,
    repo: input.state.repo,
    base: input.state.base,
    branch: input.state.branch,
    model: input.state.model,
    title: input.state.title,
    sessionID: input.state.sessionID,
    worktreePath: input.state.worktreePath,
    createdAt: input.state.createdAt,
    startedAt: input.state.startedAt,
    finishedAt: input.state.finishedAt,
    commits: input.git.commits,
    diffStat: input.git.diffStat,
    dirtyFiles: input.git.dirtyFiles,
    verify: input.verify,
    workerFinalReply: input.workerFinalReply,
    usage: input.state.usage,
    blockedPermission: input.state.blockedPermission,
    error: input.state.error,
  };
}

export function renderReviewPacketMarkdown(packet: ReviewPacket): string {
  const lines: string[] = [];
  lines.push(`# Review Packet: ${packet.runId}`);
  lines.push("");
  lines.push(`- **Status:** \`${packet.status}\``);
  if (packet.title) lines.push(`- **Title:** ${packet.title}`);
  lines.push(`- **Repo:** \`${packet.repo}\``);
  lines.push(`- **Branch:** \`${packet.branch}\` (base: \`${packet.base}\`)`);
  lines.push(`- **Model:** \`${packet.model}\``);
  if (packet.sessionID) lines.push(`- **Session ID:** \`${packet.sessionID}\``);
  lines.push(`- **Worktree:** \`${packet.worktreePath}\``);
  if (packet.error) lines.push(`- **Error:** ${packet.error}`);
  if (packet.blockedPermission) {
    lines.push(
      `- **Blocked Permission:** action=\`${packet.blockedPermission.action}\` resources=\`${packet.blockedPermission.resources.join(", ")}\``,
    );
  }
  lines.push("");

  lines.push("## Commits");
  if (packet.commits.length === 0) {
    lines.push("_No commits beyond base._");
  } else {
    for (const c of packet.commits) {
      lines.push(`- \`${c.hash.slice(0, 7)}\` ${c.subject}`);
    }
  }
  lines.push("");

  lines.push("## Diff Stat");
  if (!packet.diffStat) {
    lines.push("_No committed diff._");
  } else {
    lines.push("```text");
    lines.push(packet.diffStat);
    lines.push("```");
  }
  lines.push("");

  lines.push("## Uncommitted Worktree Changes");
  if (packet.dirtyFiles.length === 0) {
    lines.push("_Clean working tree._");
  } else {
    lines.push("```text");
    lines.push(...packet.dirtyFiles);
    lines.push("```");
  }
  lines.push("");

  lines.push("## Independent Verification");
  if (!packet.verify) {
    lines.push("_Verification not recorded._");
  } else {
    lines.push(`Status: **${packet.verify.status}**${packet.verify.reason ? ` (${packet.verify.reason})` : ""}`);
    if (packet.verify.steps.length > 0) {
      lines.push("");
      lines.push("| Command | Exit | Duration |");
      lines.push("|---|---|---|");
      for (const s of packet.verify.steps) {
        lines.push(`| \`${s.command}\` | ${s.exitCode} | ${s.durationMs} ms |`);
      }
      for (const s of packet.verify.steps) {
        if (s.exitCode !== 0 && (s.stdoutTail || s.stderrTail)) {
          lines.push("");
          lines.push(`### Failure Tail: \`${s.command}\``);
          lines.push("```text");
          if (s.stdoutTail) lines.push(s.stdoutTail);
          if (s.stderrTail) lines.push(s.stderrTail);
          lines.push("```");
        }
      }
    }
  }
  lines.push("");

  lines.push("## Worker Final Reply");
  lines.push(packet.workerFinalReply ? packet.workerFinalReply : "_No assistant reply captured._");
  lines.push("");

  return lines.join("\n");
}
