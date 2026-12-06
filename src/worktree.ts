import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class WorktreeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorktreeError";
    this.code = code;
  }
}

export interface CreateWorktreeOptions {
  repo: string;
  base: string;
  branch: string;
  worktreePath: string;
  hooksPath: string;
}

export interface RemoveWorktreeOptions {
  repo: string;
  worktreePath: string;
  branch: string;
  hooksPath: string;
  deleteBranch?: boolean;
}

export interface GitCommitInfo {
  hash: string;
  subject: string;
}

export interface GitEvidence {
  commits: GitCommitInfo[];
  diffStat: string;
  dirtyFiles: string[];
}

interface WorktreeEntry {
  path: string;
  branch?: string;
}

async function git(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, { windowsHide: true });
}

export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const { stdout } = await git(["-C", repo, "worktree", "list", "--porcelain"]);
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim();
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

async function refExists(repo: string, ref: string): Promise<boolean> {
  try {
    await git(["-C", repo, "show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

async function ensureWorktreeConfigEnabled(repo: string): Promise<void> {
  try {
    const { stdout } = await git(["-C", repo, "config", "--get", "extensions.worktreeConfig"]);
    if (stdout.trim().toLowerCase() === "true") {
      return;
    }
  } catch {
    // Not configured yet
  }
  await git(["-C", repo, "config", "extensions.worktreeConfig", "true"]);
}

export async function createWorktree(opts: CreateWorktreeOptions): Promise<void> {
  const targetRef = `refs/heads/${opts.branch}`;
  const worktrees = await listWorktrees(opts.repo);
  const conflict = worktrees.find((w) => w.branch === targetRef);
  if (conflict) {
    throw new WorktreeError(
      "BRANCH_ALREADY_CHECKED_OUT",
      `Branch '${opts.branch}' is already checked out at worktree: ${conflict.path}`,
    );
  }

  if (await refExists(opts.repo, targetRef)) {
    throw new WorktreeError(
      "BRANCH_ALREADY_EXISTS",
      `Branch '${opts.branch}' already exists in ${opts.repo}; pick a fresh target branch`,
    );
  }

  await fs.mkdir(path.dirname(opts.worktreePath), { recursive: true });
  await git(["-C", opts.repo, "worktree", "add", "-b", opts.branch, opts.worktreePath, opts.base]);

  try {
    await ensureWorktreeConfigEnabled(opts.repo);
    await fs.mkdir(opts.hooksPath, { recursive: true });
    const prePushPath = path.join(opts.hooksPath, "pre-push");
    const script = [
      "#!/bin/sh",
      'echo "opencode-dispatch: remote push blocked inside dispatch worktree" >&2',
      "exit 1",
      "",
    ].join("\n");
    await fs.writeFile(prePushPath, script, { encoding: "utf8", mode: 0o755 });
    const hooksForward = path.resolve(opts.hooksPath).replace(/\\/g, "/");
    await git(["-C", opts.worktreePath, "config", "--worktree", "core.hooksPath", hooksForward]);
  } catch (err) {
    // Clean up partially created worktree if hook setup fails
    await removeWorktree({
      repo: opts.repo,
      worktreePath: opts.worktreePath,
      branch: opts.branch,
      hooksPath: opts.hooksPath,
      deleteBranch: true,
    }).catch(() => {});
    throw err;
  }
}

export async function collectGitEvidence(worktreePath: string, base: string): Promise<GitEvidence> {
  let commits: GitCommitInfo[] = [];
  try {
    const { stdout } = await git(["-C", worktreePath, "log", "--format=%H%x09%s", `${base}..HEAD`]);
    commits = stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const tab = line.indexOf("\t");
        if (tab === -1) return { hash: line.trim(), subject: "" };
        return { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
      });
  } catch {
    commits = [];
  }

  let diffStat = "";
  try {
    const { stdout } = await git(["-C", worktreePath, "diff", "--stat", `${base}..HEAD`]);
    diffStat = stdout.trim();
  } catch {
    diffStat = "";
  }

  let dirtyFiles: string[] = [];
  try {
    const { stdout } = await git(["-C", worktreePath, "status", "--short"]);
    dirtyFiles = stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
  } catch {
    dirtyFiles = [];
  }

  return { commits, diffStat, dirtyFiles };
}

export async function removeWorktree(opts: RemoveWorktreeOptions): Promise<{
  worktreeRemoved: boolean;
  branchDeleted: boolean;
}> {
  let worktreeRemoved = false;
  try {
    await git(["-C", opts.repo, "worktree", "remove", "--force", opts.worktreePath]);
    worktreeRemoved = true;
  } catch {
    // Fallback if already deleted or locked
  }
  await git(["-C", opts.repo, "worktree", "prune"]).catch(() => {});
  await fs.rm(opts.hooksPath, { recursive: true, force: true }).catch(() => {});

  let branchDeleted = false;
  if (opts.deleteBranch) {
    const targetRef = `refs/heads/${opts.branch}`;
    if (await refExists(opts.repo, targetRef)) {
      await git(["-C", opts.repo, "branch", "-D", opts.branch]);
      branchDeleted = true;
    }
  }

  try {
    await fs.rm(opts.worktreePath, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    worktreeRemoved = true;
  } catch (err) {
    if (!worktreeRemoved) throw err;
  }

  return { worktreeRemoved, branchDeleted };
}
