import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeRisk,
  detectStack,
  formatCleanupResult,
  formatReport,
  missingEnvKeys,
  parseEnvKeys,
  parsePorcelainChanges,
  parsePorcelainStatus,
  summarizeTargets,
  type ReconSnapshot,
  type ReconTarget,
} from "../shared/format.ts";
import { cleanupMissingEnvironments } from "../shared/cleanup.ts";
import { readGitDiff, runGitAction } from "../shared/git-actions.ts";
import { scanTarget } from "../shared/scan.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function readText(file: string): Promise<string> {
  return (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "recon@example.test"]);
  git(cwd, ["config", "user.name", "Recon Test"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
}

test("parsePorcelainStatus legge branch, upstream, ahead/behind e file", () => {
  const raw = [
    "## main...origin/main [ahead 2, behind 1]",
    " M src/app.ts",
    "?? notes.txt",
    "A  new.ts",
  ].join("\n");
  const parsed = parsePorcelainStatus(raw);
  assert.equal(parsed.branch, "main");
  assert.equal(parsed.tracking, "origin/main");
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.dirtyFiles, 3);
  assert.equal(parsed.untrackedFiles, 1);
  assert.equal(parsed.detached, false);

  const detached = parsePorcelainStatus("## HEAD (no branch)\n");
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);

  const gone = parsePorcelainStatus("## feat...origin/feat [gone]\n");
  assert.equal(gone.branch, "feat");
  assert.equal(gone.upstreamGone, true);
});

test("parsePorcelainChanges elenca stato, staged e untracked", () => {
  const changes = parsePorcelainChanges(
    ["## main...origin/main", " M src/app.ts", "?? notes.txt", "A  new.ts", "R  old.ts -> renamed.ts", "MM both.ts"].join("\n"),
  );
  assert.deepEqual(changes, [
    { path: "src/app.ts", status: "M", staged: false, untracked: false },
    { path: "notes.txt", status: "??", staged: false, untracked: true },
    { path: "new.ts", status: "A", staged: true, untracked: false },
    { path: "renamed.ts", status: "R", staged: true, untracked: false },
    { path: "both.ts", status: "MM", staged: true, untracked: false },
  ]);
});

test("parseEnvKeys e missingEnvKeys ignorano commenti ed export", () => {
  const keys = parseEnvKeys("# commento\nFOO=1\nexport BAR = due\nBAZ=\n");
  assert.deepEqual(keys, ["BAR", "BAZ", "FOO"]);
  assert.deepEqual(missingEnvKeys(["FOO", "BAR", "DB_URL"], keys), ["DB_URL"]);
});

test("detectStack riconosce stack e package manager", () => {
  const result = detectStack(["package.json", "tsconfig.json", "package-lock.json", "Dockerfile", "next.config.mjs"]);
  assert.deepEqual(result.stack, ["Docker", "Next.js", "Node", "TypeScript"]);
  assert.equal(result.packageManager, "npm");
  const python = detectStack(["pyproject.toml", "uv.lock"]);
  assert.ok(python.stack.includes("Python"));
  assert.equal(python.packageManager, "uv");
});

test("computeRisk e summarizeTargets classificano i segnali", () => {
  const base = {
    id: "x",
    path: "/tmp/x",
    label: "x",
    projectName: "x",
    environmentName: null,
    kind: "project-source" as const,
    exists: true,
    isGitRepo: true,
    isWorktree: false,
    branch: "main",
    tracking: "origin/main",
    upstreamGone: false,
    ahead: 1,
    behind: 0,
    detached: false,
    dirtyFiles: 2,
    untrackedFiles: 1,
    changes: [
      { path: "src/app.ts", status: "M", staged: false, untracked: false },
      { path: "scratch.txt", status: "??", staged: false, untracked: true },
    ],
    changesTruncated: false,
    lastCommit: null,
    stack: ["Node"],
    packageManager: "npm",
    envFile: true,
    envExample: true,
    envMissingKeys: ["DB_URL"],
    todoCount: 2,
    fixmeCount: 1,
    filesScanned: 10,
    truncated: false,
    error: null,
  };
  const computed = computeRisk(base);
  assert.equal(computed.risk, "warn");
  assert.ok(computed.flags.includes("dirty"));
  assert.ok(computed.flags.includes("ahead"));
  assert.ok(computed.flags.includes("env-missing"));
  assert.ok(computed.flags.includes("fixme"));

  const target: ReconTarget = { ...base, ...computed };
  const summary = summarizeTargets([target]);
  assert.equal(summary.targets, 1);
  assert.equal(summary.gitRepos, 1);
  assert.equal(summary.dirty, 1);
  assert.equal(summary.dirtyFiles, 2);
  assert.equal(summary.ahead, 1);
  assert.equal(summary.envMissing, 1);
  assert.equal(summary.warn, 1);

  const missing = computeRisk({ ...base, exists: false, error: "ENOENT" });
  assert.equal(missing.risk, "error");
  assert.ok(missing.flags.includes("missing"));
});

test("formatReport include riepilogo e target", () => {
  const target: ReconTarget = {
    id: "x",
    path: "C:\\repo\\app",
    label: "App",
    projectName: "App",
    environmentName: null,
    kind: "project-source",
    exists: true,
    isGitRepo: true,
    isWorktree: false,
    branch: "feat/x",
    tracking: "origin/feat/x",
    upstreamGone: false,
    ahead: 1,
    behind: 0,
    detached: false,
    dirtyFiles: 1,
    untrackedFiles: 0,
    changes: [{ path: "src/app.ts", status: "M", staged: false, untracked: false }],
    changesTruncated: false,
    lastCommit: { hash: "abc1234", subject: "init", at: Date.UTC(2026, 0, 2, 10, 0) },
    stack: ["Node", "TypeScript"],
    packageManager: "npm",
    envFile: true,
    envExample: true,
    envMissingKeys: ["API_URL"],
    todoCount: 1,
    fixmeCount: 0,
    filesScanned: 5,
    truncated: false,
    risk: "warn",
    flags: ["dirty", "ahead", "env-missing", "todo"],
    error: null,
  };
  const snapshot: ReconSnapshot = {
    at: Date.UTC(2026, 0, 2, 12, 0),
    scanMs: 42,
    cached: false,
    targets: [target],
    summary: summarizeTargets([target]),
    warnings: [],
  };
  const report = formatReport(snapshot);
  assert.match(report, /CLOUDROOM RECON/);
  assert.match(report, /TARGET 1 · git 1 · sporchi 1/);
  assert.match(report, /\[WARN\] App · C:\\repo\\app/);
  assert.match(report, /env mancanti \(1\): API_URL/);
});

test("cleanupMissingEnvironments archivia i thread e rimuove gli ambienti mancanti", async () => {
  const makeTarget = (overrides: Partial<ReconTarget>): ReconTarget => ({
    id: "env:env_e1",
    path: "C:\\missing",
    label: "Missing",
    projectName: null,
    environmentName: null,
    kind: "environment",
    exists: false,
    isGitRepo: false,
    isWorktree: false,
    branch: null,
    tracking: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    dirtyFiles: 0,
    untrackedFiles: 0,
    changes: [],
    changesTruncated: false,
    lastCommit: null,
    stack: [],
    packageManager: null,
    envFile: false,
    envExample: false,
    envMissingKeys: [],
    todoCount: 0,
    fixmeCount: 0,
    filesScanned: 0,
    truncated: false,
    risk: "error",
    flags: ["missing", "error"],
    error: "ENOENT",
    ...overrides,
  });
  const targets = [
    makeTarget({ id: "env:env_e1", label: "E1" }),
    makeTarget({ id: "env:env_e2", label: "E2" }),
    makeTarget({ id: "env:env_e3", label: "OK", exists: true, path: "C:\\ok" }),
    makeTarget({ id: "project:p1:s1", label: "Progetto", kind: "project-source" }),
  ];
  const calls: string[] = [];
  const result = await cleanupMissingEnvironments(targets, {
    async archiveThreads(id) {
      calls.push(`archive:${id}`);
      if (id === "env_e2") throw new Error("nessun thread attivo");
      return { archivedThreadIds: ["t1", "t2"] };
    },
    async deleteEnvironment(id) {
      calls.push(`delete:${id}`);
      return { ok: true };
    },
  });
  assert.equal(result.removedEnvironments, 2);
  assert.equal(result.archivedThreads, 2);
  assert.equal(result.skippedProjectSources, 1);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(calls, ["archive:env_e1", "delete:env_e1", "archive:env_e2", "delete:env_e2"]);
  assert.match(formatCleanupResult(result), /2 ambienti rimossi · 2 thread archiviati/);

  const failed = await cleanupMissingEnvironments([makeTarget({ id: "env:env_bad" })], {
    async archiveThreads() {
      return { archivedThreadIds: [] };
    },
    async deleteEnvironment() {
      throw new Error("HTTP 409: Environment still has live threads");
    },
  });
  assert.equal(failed.removedEnvironments, 0);
  assert.equal(failed.failed.length, 1);
  assert.match(failed.failed[0]!.error, /409/);
});

test("scanTarget legge un repository git reale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "recon-scan-"));
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    await writeFile(join(dir, "package-lock.json"), "{}");
    await writeFile(join(dir, "tsconfig.json"), "{}");
    await writeFile(join(dir, ".env.example"), "API_KEY=\nDB_URL=\n");
    await writeFile(join(dir, ".env"), "API_KEY=secret-value\n");
    await writeFile(join(dir, "app.ts"), "// TODO fix\n// FIXME later\nexport const x = 1;\n");

    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "recon@example.test"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Recon Test"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
    await writeFile(join(dir, "app.ts"), "// TODO fix\n// FIXME later\nexport const x = 2;\n");
    await writeFile(join(dir, "scratch.txt"), "untracked TODO\n");

    const target = await scanTarget({
      id: "env:test",
      path: dir,
      label: "Demo",
      projectName: null,
      environmentName: "Demo env",
      kind: "environment",
      branchName: "main",
      isGitRepo: true,
      isWorktree: false,
    });

    assert.equal(target.exists, true);
    assert.equal(target.isGitRepo, true);
    assert.equal(target.branch, "main");
    assert.ok(target.dirtyFiles >= 2);
    assert.ok(target.untrackedFiles >= 1);
    assert.ok(target.changes.some((change) => change.path === "app.ts" && !change.untracked));
    assert.ok(target.changes.some((change) => change.path === "scratch.txt" && change.untracked));
    assert.equal(target.lastCommit?.subject, "init");
    assert.ok(target.stack.includes("Node"));
    assert.ok(target.stack.includes("TypeScript"));
    assert.equal(target.packageManager, "npm");
    assert.equal(target.envFile, true);
    assert.equal(target.envExample, true);
    assert.deepEqual(target.envMissingKeys, ["DB_URL"]);
    assert.ok(target.todoCount >= 2);
    assert.ok(target.fixmeCount >= 1);
    assert.equal(target.risk, "warn");
    assert.ok(target.flags.includes("dirty"));
    assert.ok(target.flags.includes("env-missing"));

    const missing = await scanTarget({
      id: "env:missing",
      path: join(dir, "does-not-exist"),
      label: "Missing",
      projectName: null,
      environmentName: null,
      kind: "environment",
      branchName: null,
      isGitRepo: false,
      isWorktree: false,
    });
    assert.equal(missing.exists, false);
    assert.equal(missing.risk, "error");
    assert.ok(missing.flags.includes("missing"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("git actions committano, mettono in stash, scartano e sincronizzano", async () => {
  const dir = await mkdtemp(join(tmpdir(), "recon-actions-"));
  const bare = await mkdtemp(join(tmpdir(), "recon-bare-"));
  const clone = await mkdtemp(join(tmpdir(), "recon-clone-"));
  try {
    initRepo(dir);
    await writeFile(join(dir, "app.ts"), "export const x = 1;\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"]);

    await writeFile(join(dir, "app.ts"), "export const x = 2;\n");
    await writeFile(join(dir, "notes.txt"), "untracked\n");
    const diff = await readGitDiff(dir, { path: "app.ts", status: "M", staged: false, untracked: false }, "app.ts");
    assert.match(diff.text, /\+export const x = 2;/);
    const untrackedDiff = await readGitDiff(dir, { path: "notes.txt", status: "??", staged: false, untracked: true }, "notes.txt");
    assert.match(untrackedDiff.text, /untracked/);

    const committed = await runGitAction(dir, "commit", "feat: update app");
    assert.equal(committed.ok, true, committed.message);
    assert.match(committed.message, /Commit /);
    assert.equal(git(dir, ["status", "--porcelain"]), "");
    assert.equal(git(dir, ["log", "-1", "--format=%s"]), "feat: update app");

    await writeFile(join(dir, "app.ts"), "export const x = 3;\n");
    await writeFile(join(dir, "stash.txt"), "keep me\n");
    const stashed = await runGitAction(dir, "stash");
    assert.equal(stashed.ok, true, stashed.message);
    assert.equal(git(dir, ["status", "--porcelain"]), "");
    assert.match(git(dir, ["stash", "list"]), /recon /);
    git(dir, ["stash", "pop"]);
    assert.equal(await readText(join(dir, "app.ts")), "export const x = 3;\n");
    const discardedPopped = await runGitAction(dir, "discard");
    assert.equal(discardedPopped.ok, true, discardedPopped.message);
    assert.equal(await readText(join(dir, "app.ts")), "export const x = 2;\n");
    assert.equal(existsSync(join(dir, "stash.txt")), false);

    await writeFile(join(dir, ".gitignore"), "ignored.log\n");
    git(dir, ["add", ".gitignore"]);
    git(dir, ["commit", "-m", "chore: ignore log"]);
    await writeFile(join(dir, "app.ts"), "export const x = 4;\n");
    await writeFile(join(dir, "trash.txt"), "delete me\n");
    await writeFile(join(dir, "ignored.log"), "keep ignored\n");
    const discarded = await runGitAction(dir, "discard");
    assert.equal(discarded.ok, true, discarded.message);
    assert.equal(await readText(join(dir, "app.ts")), "export const x = 2;\n");
    assert.equal(existsSync(join(dir, "trash.txt")), false);
    assert.equal(existsSync(join(dir, "ignored.log")), true);

    git(bare, ["init", "--bare", "-b", "main"]);
    git(dir, ["remote", "add", "origin", bare]);
    git(dir, ["push", "-u", "origin", "main"]);
    await writeFile(join(dir, "app.ts"), "export const x = 5;\n");
    await runGitAction(dir, "commit", "feat: push me");
    const pushed = await runGitAction(dir, "push");
    assert.equal(pushed.ok, true, pushed.message);
    assert.equal(git(dir, ["rev-list", "--count", "@{u}..HEAD"]), "0");

    git(clone, ["clone", bare, "."]);
    git(clone, ["config", "user.email", "recon@example.test"]);
    git(clone, ["config", "user.name", "Recon Test"]);
    await writeFile(join(dir, "app.ts"), "export const x = 6;\n");
    await runGitAction(dir, "commit", "feat: pull me");
    await runGitAction(dir, "push");
    const pulled = await runGitAction(clone, "pull");
    assert.equal(pulled.ok, true, pulled.message);
    assert.equal(await readText(join(clone, "app.ts")), "export const x = 6;\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
    await rm(clone, { recursive: true, force: true });
  }
});
