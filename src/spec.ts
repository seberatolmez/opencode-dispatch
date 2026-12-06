import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export const DEFAULT_DENY_SHELL = [
  "git push*",
  "gh workflow run*",
  "gh pr merge*",
  "gh release*",
  "gh repo delete*",
] as const;

export const PROTECTED_BRANCHES = new Set(["main", "master"]);

export class SpecValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SpecValidationError";
    this.code = code;
  }
}

export interface TaskSpec {
  repo: string;
  base: string;
  branch: string;
  model: string;
  providerID: string;
  modelID: string;
  prompt: string;
  title?: string;
  agent?: string;
  timeoutSeconds: number;
  verify: string[];
  serverUrl?: string;
  denyShell: string[];
  allowShell: string[];
}

const frontmatterSchema = z.object({
  repo: z.string().trim().min(1, "repo must be a non-empty path"),
  base: z.string().trim().min(1, "base must be a non-empty git ref"),
  branch: z
    .string()
    .trim()
    .min(1, "branch must be a non-empty branch name")
    .refine(
      (b) => !PROTECTED_BRANCHES.has(b.toLowerCase()),
      "branch cannot be a protected branch (main or master)",
    ),
  model: z
    .string()
    .trim()
    .min(1, "model must be in <providerID>/<modelID> format")
    .refine((m) => {
      const idx = m.indexOf("/");
      return idx > 0 && idx < m.length - 1 && m.slice(0, idx).trim().length > 0 && m.slice(idx + 1).trim().length > 0;
    }, "model must be in <providerID>/<modelID> format with non-empty providerID and modelID"),
  title: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
  timeoutSeconds: z.number().int().positive().default(900),
  verify: z.array(z.string().trim().min(1)).default([]),
  serverUrl: z
    .string()
    .trim()
    .url("serverUrl must be a valid URL")
    .refine((u) => {
      const parsed = new URL(u);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    }, "serverUrl must use http or https")
    .optional(),
  denyShell: z.array(z.string().trim().min(1)).default([]),
  allowShell: z.array(z.string().trim().min(1)).default([]),
});

export function parseTaskMarkdown(raw: string, resolveDir: string = process.cwd()): TaskSpec {
  const clean = raw.replace(/^\uFEFF/, "");
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new SpecValidationError(
      "MISSING_FRONTMATTER",
      "Task file must begin with YAML frontmatter delimited by --- lines",
    );
  }

  let rawData: unknown;
  try {
    rawData = YAML.parse(match[1]);
  } catch (err) {
    throw new SpecValidationError(
      "INVALID_YAML",
      `Failed to parse YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
    throw new SpecValidationError("INVALID_FRONTMATTER", "YAML frontmatter must be a key-value mapping");
  }

  const parsed = frontmatterSchema.safeParse(rawData);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "frontmatter"}: ${issue.message}`)
      .join("; ");
    throw new SpecValidationError("INVALID_SCHEMA", `Invalid task specification: ${details}`);
  }

  const prompt = match[2].trim();
  if (!prompt) {
    throw new SpecValidationError("EMPTY_PROMPT", "Task prompt body (after frontmatter) must be non-empty");
  }

  const data = parsed.data;
  const slash = data.model.indexOf("/");
  const providerID = data.model.slice(0, slash).trim();
  const modelID = data.model.slice(slash + 1).trim();

  return {
    repo: path.resolve(resolveDir, data.repo),
    base: data.base,
    branch: data.branch,
    model: `${providerID}/${modelID}`,
    providerID,
    modelID,
    prompt,
    title: data.title,
    agent: data.agent,
    timeoutSeconds: data.timeoutSeconds,
    verify: data.verify,
    serverUrl: data.serverUrl,
    denyShell: data.denyShell,
    allowShell: data.allowShell,
  };
}

export async function validatePreFlight(spec: TaskSpec): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(spec.repo);
  } catch {
    throw new SpecValidationError("REPO_NOT_FOUND", `Repository path does not exist: ${spec.repo}`);
  }
  if (!stat.isDirectory()) {
    throw new SpecValidationError("REPO_NOT_DIRECTORY", `Repository path is not a directory: ${spec.repo}`);
  }

  try {
    const [{ stdout }, repoReal] = await Promise.all([
      execFileAsync("git", ["-C", spec.repo, "rev-parse", "--show-toplevel"], {
        windowsHide: true,
      }),
      fs.realpath(spec.repo),
    ]);
    const topReal = await fs.realpath(path.resolve(stdout.trim()));
    const sameRoot =
      process.platform === "win32"
        ? topReal.toLowerCase() === repoReal.toLowerCase()
        : topReal === repoReal;
    if (!sameRoot) {
      throw new SpecValidationError(
        "NOT_GIT_REPO",
        `Path is not a git repository root (resolved to ${topReal}): ${spec.repo}`,
      );
    }
  } catch (err) {
    if (err instanceof SpecValidationError) throw err;
    throw new SpecValidationError("NOT_GIT_REPO", `Path is not a git repository: ${spec.repo}`);
  }

  try {
    await execFileAsync("git", ["-C", spec.repo, "rev-parse", "--verify", "--quiet", `${spec.base}^{commit}`], {
      windowsHide: true,
    });
  } catch {
    throw new SpecValidationError(
      "BASE_REF_NOT_FOUND",
      `Base ref '${spec.base}' does not resolve to a commit in ${spec.repo}`,
    );
  }
}

export async function loadAndValidateTaskSpec(filePath: string): Promise<TaskSpec> {
  const absPath = path.resolve(filePath);
  let raw: string;
  try {
    raw = await fs.readFile(absPath, "utf8");
  } catch (err) {
    throw new SpecValidationError(
      "TASK_FILE_UNREADABLE",
      `Unable to read task file '${absPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const spec = parseTaskMarkdown(raw, path.dirname(absPath));
  await validatePreFlight(spec);
  return spec;
}
