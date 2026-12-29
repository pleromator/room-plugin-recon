// Recon — azioni git esplicite richieste dall'interfaccia (commit, stash, scarta, push, pull).
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { parsePorcelainChanges, type ReconChange } from "./format.ts";

export type ReconGitAction = "commit" | "stash" | "discard" | "push" | "pull";

export interface ReconGitActionResult {
  ok: boolean;
  action: ReconGitAction;
  message: string;
}

export interface ReconDiffResult {
  text: string;
  truncated: boolean;
  binary: boolean;
}

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error: string;
}

const DIFF_MAX_CHARS = 60_000;
const DIFF_MAX_BYTES = 128 * 1024;

function shortText(value: string, max = 220): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function runGit(cwd: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          resolvePromise({
            ok: false,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            error: shortText(String(stderr || error.message || code || "comando git fallito")),
          });
          return;
        }
        resolvePromise({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: "" });
      },
    );
  });
}

async function readChanges(root: string): Promise<ReconChange[]> {
  const result = await runGit(root, ["status", "--porcelain=v1", "--untracked-files=normal"], 5000);
  if (!result.ok) return [];
  return parsePorcelainChanges(result.stdout);
}

export async function gitCommit(root: string, rawMessage: string): Promise<ReconGitActionResult> {
  const message = rawMessage.replace(/\s+/g, " ").trim();
  if (!message) return { ok: false, action: "commit", message: "Scrivi un messaggio di commit." };
  if (message.length > 400) return { ok: false, action: "commit", message: "Messaggio troppo lungo (max 400 caratteri)." };
  const changes = await readChanges(root);
  if (changes.length === 0) return { ok: false, action: "commit", message: "Nessuna modifica da committare." };
  const add = await runGit(root, ["add", "-A"], 10_000);
  if (!add.ok) return { ok: false, action: "commit", message: `git add fallito: ${add.error}` };
  const commit = await runGit(root, ["commit", "-m", message], 30_000);
  if (!commit.ok) return { ok: false, action: "commit", message: `git commit fallito: ${commit.error}` };
  const log = await runGit(root, ["log", "-1", "--format=%h%x00%s"], 4000);
  const [hash = "", subject = message] = log.ok ? log.stdout.trim().split("\0") : [];
  return {
    ok: true,
    action: "commit",
    message: `Commit ${hash}${subject ? ` · ${shortText(subject, 90)}` : ""}`.trim(),
  };
}

export async function gitStash(root: string): Promise<ReconGitActionResult> {
  const changes = await readChanges(root);
  if (changes.length === 0) return { ok: false, action: "stash", message: "Nessuna modifica da mettere in stash." };
  const label = `recon ${new Date().toISOString().slice(0, 19).replace("T", " ")}`;
  const result = await runGit(root, ["stash", "push", "--include-untracked", "-m", label], 30_000);
  if (!result.ok) return { ok: false, action: "stash", message: `git stash fallito: ${result.error}` };
  return {
    ok: true,
    action: "stash",
    message: `Stash creato (${changes.length} file). Recuperabile con git stash pop.`,
  };
}

export async function gitDiscard(root: string): Promise<ReconGitActionResult> {
  const changes = await readChanges(root);
  if (changes.length === 0) return { ok: false, action: "discard", message: "Nessuna modifica da scartare." };
  const head = await runGit(root, ["rev-parse", "--verify", "HEAD"], 4000);
  if (!head.ok) {
    return { ok: false, action: "discard", message: "Repository senza commit: scarta non disponibile." };
  }
  const restore = await runGit(root, ["restore", "--staged", "--worktree", "--", "."], 10_000);
  if (!restore.ok) return { ok: false, action: "discard", message: `git restore fallito: ${restore.error}` };
  const untracked = changes.filter((change) => change.untracked).length;
  if (untracked > 0) {
    const clean = await runGit(root, ["clean", "-fd"], 10_000);
    if (!clean.ok) return { ok: false, action: "discard", message: `git clean fallito: ${clean.error}` };
  }
  const tracked = changes.length - untracked;
  const parts: string[] = [];
  if (tracked > 0) parts.push(`${tracked} modificati`);
  if (untracked > 0) parts.push(`${untracked} untracked`);
  return {
    ok: true,
    action: "discard",
    message: `Scartati ${changes.length} file (${parts.join(", ")}).`,
  };
}

export async function gitPush(root: string): Promise<ReconGitActionResult> {
  const upstream = await runGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], 4000);
  let result: CommandResult;
  if (upstream.ok && upstream.stdout.trim()) {
    result = await runGit(root, ["push"], 60_000);
  } else {
    const branch = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"], 4000);
    const name = branch.ok ? branch.stdout.trim() : "";
    if (!name || name === "HEAD") {
      return { ok: false, action: "push", message: "Branch senza upstream: impossibile fare push." };
    }
    result = await runGit(root, ["push", "-u", "origin", name], 60_000);
  }
  if (!result.ok) return { ok: false, action: "push", message: `git push fallito: ${result.error}` };
  return { ok: true, action: "push", message: shortText(result.stdout || result.stderr || "Push completato.", 180) };
}

export async function gitPull(root: string): Promise<ReconGitActionResult> {
  const result = await runGit(root, ["pull", "--ff-only"], 60_000);
  if (!result.ok) return { ok: false, action: "pull", message: `git pull fallito: ${result.error}` };
  return { ok: true, action: "pull", message: shortText(result.stdout || "Pull completato.", 180) };
}

export async function runGitAction(
  root: string,
  action: ReconGitAction,
  message = "",
): Promise<ReconGitActionResult> {
  if (action === "commit") return gitCommit(root, message);
  if (action === "stash") return gitStash(root);
  if (action === "discard") return gitDiscard(root);
  if (action === "push") return gitPush(root);
  return gitPull(root);
}

function trimDiff(text: string): ReconDiffResult {
  const truncated = text.length > DIFF_MAX_CHARS;
  return { text: truncated ? text.slice(0, DIFF_MAX_CHARS) : text, truncated, binary: text.includes("\0") };
}

async function readUntrackedDiff(root: string, filePath: string): Promise<ReconDiffResult> {
  const resolved = resolve(root, filePath);
  const rel = relative(resolve(root), resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { text: "", truncated: false, binary: false };
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return { text: "", truncated: false, binary: false };
    const truncatedBySize = info.size > DIFF_MAX_BYTES;
    const buffer = await readFile(resolved);
    const slice = truncatedBySize ? buffer.subarray(0, DIFF_MAX_BYTES) : buffer;
    if (slice.includes(0)) return { text: "", truncated: truncatedBySize, binary: true };
    const text = slice.toString("utf8");
    const truncated = truncatedBySize || text.length > DIFF_MAX_CHARS;
    return {
      text: truncated ? text.slice(0, DIFF_MAX_CHARS) : text,
      truncated,
      binary: false,
    };
  } catch {
    return { text: "", truncated: false, binary: false };
  }
}

export async function readGitDiff(root: string, change: ReconChange | null, file: string | null): Promise<ReconDiffResult> {
  const targetFile = file ?? change?.path ?? null;
  if (change?.untracked && targetFile) {
    return readUntrackedDiff(root, targetFile);
  }
  const args = ["diff", "--no-color", "--no-ext-diff"];
  if (targetFile) args.push("HEAD", "--", targetFile);
  let result = await runGit(root, args, 10_000);
  if (!result.ok) {
    const fallback = ["diff", "--no-color", "--no-ext-diff"];
    if (targetFile) fallback.push("--", targetFile);
    result = await runGit(root, fallback, 10_000);
  }
  if (!result.ok) return { text: "", truncated: false, binary: false };
  return trimDiff(result.stdout);
}
