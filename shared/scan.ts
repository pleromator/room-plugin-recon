// Recon — scansione read-only di una directory/repository locale.
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  RECON_MAX_CHANGES,
  RECON_SCAN_MAX_DEPTH,
  RECON_SCAN_MAX_FILES,
  computeRisk,
  detectStack,
  isScannableFile,
  missingEnvKeys,
  parseEnvKeys,
  parsePorcelainChanges,
  parsePorcelainStatus,
  shouldSkipDir,
  type ReconChange,
  type ReconCommit,
  type ReconTarget,
  type ReconTargetInput,
} from "./format.ts";

export interface ScanOptions {
  maxFiles?: number;
  maxDepth?: number;
  concurrency?: number;
}

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error: string;
}

function shortText(value: string, max = 160): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function runCommand(command: string, args: string[], cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          resolvePromise({
            ok: false,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            error: shortText(String(stderr || error.message || code || "comando fallito")),
          });
          return;
        }
        resolvePromise({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: "" });
      },
    );
  });
}

async function readTextFile(filePath: string, maxBytes = 256 * 1024): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = await readFile(filePath);
    if (buffer.includes(0)) return null;
    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

async function countMarkers(
  root: string,
  maxFiles: number,
  maxDepth: number,
): Promise<{ todoCount: number; fixmeCount: number; filesScanned: number; truncated: boolean }> {
  let todoCount = 0;
  let fixmeCount = 0;
  let filesScanned = 0;
  let truncated = false;
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];

  while (stack.length > 0) {
    if (filesScanned >= maxFiles) {
      truncated = true;
      break;
    }
    const current = stack.pop();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesScanned >= maxFiles) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;
        if (current.depth < maxDepth) {
          stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
        } else {
          truncated = true;
        }
        continue;
      }
      if (!entry.isFile() || !isScannableFile(entry.name)) continue;
      const text = await readTextFile(join(current.dir, entry.name), 200 * 1024);
      if (text === null) {
        truncated = true;
        continue;
      }
      filesScanned += 1;
      todoCount += text.match(/\bTODO\b/g)?.length ?? 0;
      fixmeCount += text.match(/\bFIXME\b/g)?.length ?? 0;
    }
  }

  return { todoCount, fixmeCount, filesScanned, truncated };
}

function parseLastCommit(stdout: string): ReconCommit | null {
  const parts = stdout.trim().split("\0");
  if (parts.length < 3) return null;
  const seconds = Number(parts[0]);
  const hash = (parts[1] ?? "").trim();
  const subject = (parts[2] ?? "").trim();
  if (!Number.isFinite(seconds) || !hash) return null;
  return { hash, subject: shortText(subject, 120), at: seconds * 1000 };
}

export async function scanTarget(input: ReconTargetInput, options: ScanOptions = {}): Promise<ReconTarget> {
  const maxFiles = Math.max(1, options.maxFiles ?? RECON_SCAN_MAX_FILES);
  const maxDepth = Math.max(0, options.maxDepth ?? RECON_SCAN_MAX_DEPTH);
  const root = resolve(input.path);
  const base = {
    id: input.id,
    path: root,
    label: input.label,
    projectName: input.projectName,
    environmentName: input.environmentName,
    kind: input.kind,
    exists: true,
    isGitRepo: false,
    isWorktree: input.isWorktree,
    branch: null,
    tracking: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    dirtyFiles: 0,
    untrackedFiles: 0,
    changes: [] as ReconChange[],
    changesTruncated: false,
    lastCommit: null,
    stack: [] as string[],
    packageManager: null,
    envFile: false,
    envExample: false,
    envMissingKeys: [] as string[],
    todoCount: 0,
    fixmeCount: 0,
    filesScanned: 0,
    truncated: false,
    error: null as string | null,
  };

  let entries;
  try {
    const info = await stat(root);
    if (!info.isDirectory()) {
      const failed = { ...base, exists: false, error: "non è una directory" };
      return { ...failed, ...computeRisk(failed) };
    }
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const failed = {
      ...base,
      exists: false,
      error: shortText(error instanceof Error ? error.message : String(error)),
    };
    return { ...failed, ...computeRisk(failed) };
  }

  const names = entries.map((entry) => entry.name);
  const detected = detectStack(names);
  const gitEntry = entries.find((entry) => entry.name === ".git");
  const looksGit = input.isGitRepo || Boolean(gitEntry);
  const isWorktree = input.isWorktree || Boolean(gitEntry?.isFile());
  let isGitRepo = false;
  let branch: string | null = null;
  let tracking: string | null = null;
  let upstreamGone = false;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  let dirtyFiles = 0;
  let untrackedFiles = 0;
  let changes: ReconChange[] = [];
  let changesTruncated = false;
  let lastCommit: ReconCommit | null = null;
  let error: string | null = null;

  if (looksGit) {
    const statusResult = await runCommand(
      "git",
      ["status", "--porcelain=v1", "-b", "--untracked-files=normal"],
      root,
      5000,
    );
    const hasHeader = statusResult.stdout.split(/\r?\n/).some((line) => line.startsWith("## "));
    if (statusResult.ok && hasHeader) {
      isGitRepo = true;
      const parsed = parsePorcelainStatus(statusResult.stdout);
      branch = parsed.branch;
      tracking = parsed.tracking;
      upstreamGone = parsed.upstreamGone;
      ahead = parsed.ahead;
      behind = parsed.behind;
      detached = parsed.detached;
      dirtyFiles = parsed.dirtyFiles;
      untrackedFiles = parsed.untrackedFiles;
      const allChanges = parsePorcelainChanges(statusResult.stdout);
      changes = allChanges.slice(0, RECON_MAX_CHANGES);
      changesTruncated = allChanges.length > RECON_MAX_CHANGES;
      const logResult = await runCommand("git", ["log", "-1", "--format=%ct%x00%h%x00%s"], root, 4000);
      if (logResult.ok) lastCommit = parseLastCommit(logResult.stdout);
    } else if (statusResult.ok) {
      error = "git status senza intestazione branch";
    } else {
      error = statusResult.error || "git status fallito";
    }
  }

  const envName = names.find((name) => name === ".env");
  const envExampleName = names.find(
    (name) => name === ".env.example" || name === ".env.sample" || name === ".env.template",
  );
  let envFile = false;
  let envExample = false;
  let envMissingKeys: string[] = [];
  if (envExampleName) {
    envExample = true;
    const exampleText = await readTextFile(join(root, envExampleName), 128 * 1024);
    const exampleKeys = exampleText ? parseEnvKeys(exampleText) : [];
    let envKeys: string[] = [];
    if (envName) {
      envFile = true;
      const envText = await readTextFile(join(root, envName), 128 * 1024);
      envKeys = envText ? parseEnvKeys(envText) : [];
    }
    envMissingKeys = missingEnvKeys(exampleKeys, envKeys);
  } else if (envName) {
    envFile = true;
  }

  const markers = await countMarkers(root, maxFiles, maxDepth);
  const partial: Omit<ReconTarget, "risk" | "flags"> = {
    ...base,
    isGitRepo,
    isWorktree,
    branch,
    tracking,
    upstreamGone,
    ahead,
    behind,
    detached,
    dirtyFiles,
    untrackedFiles,
    changes,
    changesTruncated,
    lastCommit,
    stack: detected.stack,
    packageManager: detected.packageManager,
    envFile,
    envExample,
    envMissingKeys,
    todoCount: markers.todoCount,
    fixmeCount: markers.fixmeCount,
    filesScanned: markers.filesScanned,
    truncated: markers.truncated,
    error,
  };
  return { ...partial, ...computeRisk(partial) };
}

export async function scanTargets(inputs: ReconTargetInput[], options: ScanOptions = {}): Promise<ReconTarget[]> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  const results: (ReconTarget | null)[] = new Array(inputs.length).fill(null);
  let nextIndex = 0;
  const worker = async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= inputs.length) return;
      const input = inputs[index];
      if (!input) continue;
      results[index] = await scanTarget(input, options);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, inputs.length)) }, () => worker()));
  return results.filter((item): item is ReconTarget => item !== null);
}
