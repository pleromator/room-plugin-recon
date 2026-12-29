// Recon — tipi, parsing git/env, rischio e formattazione del report locale.

export type ReconRisk = "clean" | "info" | "warn" | "error";
export type ReconTargetKind = "project-source" | "environment";

export interface ReconCommit {
  hash: string;
  subject: string;
  at: number;
}

export interface ReconChange {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
}

export interface ReconTarget {
  id: string;
  path: string;
  label: string;
  projectName: string | null;
  environmentName: string | null;
  kind: ReconTargetKind;
  exists: boolean;
  isGitRepo: boolean;
  isWorktree: boolean;
  branch: string | null;
  tracking: string | null;
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  detached: boolean;
  dirtyFiles: number;
  untrackedFiles: number;
  changes: ReconChange[];
  changesTruncated: boolean;
  lastCommit: ReconCommit | null;
  stack: string[];
  packageManager: string | null;
  envFile: boolean;
  envExample: boolean;
  envMissingKeys: string[];
  todoCount: number;
  fixmeCount: number;
  filesScanned: number;
  truncated: boolean;
  risk: ReconRisk;
  flags: string[];
  error: string | null;
}

export interface ReconSummary {
  targets: number;
  gitRepos: number;
  nonGit: number;
  dirty: number;
  dirtyFiles: number;
  ahead: number;
  behind: number;
  missing: number;
  detached: number;
  envMissing: number;
  todos: number;
  fixmes: number;
  warn: number;
  error: number;
  info: number;
  clean: number;
}

export interface ReconSnapshot {
  at: number;
  scanMs: number;
  cached: boolean;
  targets: ReconTarget[];
  summary: ReconSummary;
  warnings: string[];
}

export interface ReconCleanupFailure {
  id: string;
  label: string;
  error: string;
}

export interface ReconCleanupResult {
  at: number;
  removedEnvironments: number;
  archivedThreads: number;
  skippedProjectSources: number;
  failed: ReconCleanupFailure[];
}

export interface ReconTargetInput {
  id: string;
  path: string;
  label: string;
  projectName: string | null;
  environmentName: string | null;
  kind: ReconTargetKind;
  branchName: string | null;
  isGitRepo: boolean;
  isWorktree: boolean;
}

export interface ParsedGitStatus {
  branch: string | null;
  tracking: string | null;
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  detached: boolean;
  dirtyFiles: number;
  untrackedFiles: number;
}

export const RECON_TTL_MS = 60_000;
export const RECON_MAX_TARGETS = 60;
export const RECON_MAX_CHANGES = 200;
export const RECON_SCAN_MAX_FILES = 220;
export const RECON_SCAN_MAX_DEPTH = 4;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
  ".cache",
  "out",
  "target",
  ".idea",
  ".vscode",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".rb",
  ".php",
  ".cs",
  ".cpp",
  ".cc",
  ".c",
  ".h",
  ".hpp",
  ".css",
  ".scss",
  ".md",
  ".mdx",
  ".yml",
  ".yaml",
  ".toml",
  ".sh",
  ".bash",
  ".ps1",
  ".sql",
  ".html",
  ".vue",
  ".svelte",
  ".txt",
]);

export function isScannableFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "dockerfile" || lower === "makefile") return true;
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return CODE_EXTENSIONS.has(lower.slice(dot));
}

export function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(name);
}

export function parsePorcelainChanges(raw: string): ReconChange[] {
  const changes: ReconChange[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith("## ")) continue;
    const status = line.slice(0, 2);
    let path = line.slice(3);
    const rename = path.indexOf(" -> ");
    if (rename >= 0) path = path.slice(rename + 4);
    if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) path = path.slice(1, -1);
    path = path.trim();
    if (!path) continue;
    const x = status[0] ?? " ";
    changes.push({
      path,
      status: status.trim() || "?",
      staged: x !== " " && x !== "?",
      untracked: status === "??",
    });
  }
  return changes;
}

export function parsePorcelainStatus(raw: string): ParsedGitStatus {
  const lines = raw.split(/\r?\n/).filter((line) => line.length > 0);
  const result: ParsedGitStatus = {
    branch: null,
    tracking: null,
    upstreamGone: false,
    ahead: 0,
    behind: 0,
    detached: false,
    dirtyFiles: 0,
    untrackedFiles: 0,
  };
  for (const line of lines) {
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      if (header.startsWith("HEAD (no branch)")) {
        result.detached = true;
        continue;
      }
      const noCommits = /^No commits yet on (.+)$/.exec(header);
      if (noCommits) {
        result.branch = noCommits[1]?.trim() || null;
        continue;
      }
      const bracket = header.indexOf(" [");
      const main = bracket >= 0 ? header.slice(0, bracket) : header;
      const meta = bracket >= 0 ? header.slice(bracket + 1) : "";
      const dots = main.indexOf("...");
      if (dots >= 0) {
        result.branch = main.slice(0, dots).trim() || null;
        const upstream = main.slice(dots + 3).trim();
        result.tracking = upstream || null;
      } else {
        result.branch = main.trim() || null;
      }
      if (/\bgone\b/i.test(meta)) result.upstreamGone = true;
      const ahead = /ahead (\d+)/i.exec(meta);
      const behind = /behind (\d+)/i.exec(meta);
      if (ahead) result.ahead = Number(ahead[1]);
      if (behind) result.behind = Number(behind[1]);
      continue;
    }
    result.dirtyFiles += 1;
    if (line.startsWith("??")) result.untrackedFiles += 1;
  }
  return result;
}

export function parseEnvKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match?.[1]) keys.add(match[1]);
  }
  return [...keys].sort();
}

export function missingEnvKeys(exampleKeys: string[], envKeys: string[]): string[] {
  const present = new Set(envKeys);
  return exampleKeys.filter((key) => !present.has(key)).sort();
}

export function detectStack(entries: string[]): { stack: string[]; packageManager: string | null } {
  const lower = new Set(entries.map((name) => name.toLowerCase()));
  const stack = new Set<string>();
  let packageManager: string | null = null;

  const hasPrefix = (prefix: string) => [...lower].some((name) => name.startsWith(prefix));

  if (lower.has("package.json")) stack.add("Node");
  if (lower.has("tsconfig.json")) stack.add("TypeScript");
  if (hasPrefix("next.config.")) stack.add("Next.js");
  if (hasPrefix("vite.config.")) stack.add("Vite");
  if (hasPrefix("astro.config.")) stack.add("Astro");
  if (hasPrefix("svelte.config.") || lower.has(".svelte-kit")) stack.add("Svelte");
  if (hasPrefix("nuxt.config.")) stack.add("Nuxt");
  if (lower.has("angular.json")) stack.add("Angular");
  if (hasPrefix("vue.config.")) stack.add("Vue");
  if (hasPrefix("tailwind.config.")) stack.add("Tailwind");
  if (
    lower.has("requirements.txt") ||
    lower.has("pyproject.toml") ||
    lower.has("pipfile") ||
    hasPrefix("manage.py")
  ) {
    stack.add("Python");
  }
  if (lower.has("cargo.toml")) stack.add("Rust");
  if (lower.has("go.mod")) stack.add("Go");
  if (lower.has("composer.json")) stack.add("PHP");
  if (lower.has("gemfile")) stack.add("Ruby");
  if (lower.has("pom.xml") || hasPrefix("build.gradle")) stack.add("Java");
  if (hasPrefix(".csproj") || [...lower].some((name) => name.endsWith(".csproj"))) stack.add(".NET");
  if (lower.has("dockerfile") || hasPrefix("docker-compose.") || lower.has("compose.yml") || lower.has("compose.yaml")) {
    stack.add("Docker");
  }
  if (lower.has(".github")) stack.add("CI");

  if (lower.has("package-lock.json")) packageManager = "npm";
  else if (lower.has("pnpm-lock.yaml")) packageManager = "pnpm";
  else if (lower.has("yarn.lock")) packageManager = "yarn";
  else if (lower.has("bun.lockb") || lower.has("bun.lock")) packageManager = "bun";
  else if (lower.has("uv.lock")) packageManager = "uv";
  else if (lower.has("poetry.lock")) packageManager = "poetry";
  else if (lower.has("pipfile.lock")) packageManager = "pipenv";
  else if (lower.has("cargo.lock")) packageManager = "cargo";
  else if (lower.has("go.sum")) packageManager = "go";
  else if (lower.has("composer.lock")) packageManager = "composer";
  else if (lower.has("gemfile.lock")) packageManager = "bundler";

  return {
    stack: [...stack].sort(),
    packageManager,
  };
}

export function computeRisk(target: Omit<ReconTarget, "risk" | "flags">): {
  risk: ReconRisk;
  flags: string[];
} {
  const flags: string[] = [];
  let risk: ReconRisk = "clean";
  if (!target.exists) {
    flags.push("missing");
    risk = "error";
  }
  if (target.error) {
    flags.push("error");
    risk = "error";
  }
  if (target.detached) {
    flags.push("detached");
    if (risk !== "error") risk = "warn";
  }
  if (target.upstreamGone) {
    flags.push("gone");
    if (risk !== "error") risk = "warn";
  }
  if (target.dirtyFiles > 0) {
    flags.push("dirty");
    if (risk !== "error" && risk !== "warn") risk = "warn";
  }
  if (target.ahead > 0) {
    flags.push("ahead");
    if (risk !== "error" && risk !== "warn") risk = "warn";
  }
  if (target.behind > 0) {
    flags.push("behind");
    if (risk === "clean") risk = "info";
  }
  if (target.envMissingKeys.length > 0) {
    flags.push("env-missing");
    if (risk !== "error" && risk !== "warn") risk = "warn";
  }
  if (target.fixmeCount > 0) {
    flags.push("fixme");
    if (risk === "clean") risk = "info";
  }
  if (target.todoCount > 0) {
    flags.push("todo");
    if (risk === "clean") risk = "info";
  }
  if (target.exists && !target.isGitRepo) {
    flags.push("non-git");
    if (risk === "clean") risk = "info";
  }
  return { risk, flags };
}

export function summarizeTargets(targets: ReconTarget[]): ReconSummary {
  const summary: ReconSummary = {
    targets: targets.length,
    gitRepos: 0,
    nonGit: 0,
    dirty: 0,
    dirtyFiles: 0,
    ahead: 0,
    behind: 0,
    missing: 0,
    detached: 0,
    envMissing: 0,
    todos: 0,
    fixmes: 0,
    warn: 0,
    error: 0,
    info: 0,
    clean: 0,
  };
  for (const target of targets) {
    if (target.isGitRepo) summary.gitRepos += 1;
    else summary.nonGit += 1;
    if (target.dirtyFiles > 0) {
      summary.dirty += 1;
      summary.dirtyFiles += target.dirtyFiles;
    }
    if (target.ahead > 0) summary.ahead += 1;
    if (target.behind > 0) summary.behind += 1;
    if (!target.exists) summary.missing += 1;
    if (target.detached) summary.detached += 1;
    if (target.envMissingKeys.length > 0) summary.envMissing += 1;
    summary.todos += target.todoCount;
    summary.fixmes += target.fixmeCount;
    if (target.risk === "warn") summary.warn += 1;
    else if (target.risk === "error") summary.error += 1;
    else if (target.risk === "info") summary.info += 1;
    else if (target.risk === "clean") summary.clean += 1;
  }
  return summary;
}

export function riskLabel(risk: ReconRisk): string {
  if (risk === "error") return "ERR";
  if (risk === "warn") return "WARN";
  if (risk === "info") return "INFO";
  return "OK";
}

export function formatClock(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDay(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatStamp(at: number): string {
  return `${formatDay(at)} ${formatClock(at)}`;
}

export function formatRelative(at: number, now = Date.now()): string {
  const delta = Math.max(0, now - at);
  const minute = 60_000;
  const hour = 3600_000;
  const day = 24 * hour;
  if (delta < minute) return "ora";
  if (delta < hour) return `${Math.floor(delta / minute)}m fa`;
  if (delta < day) return `${Math.floor(delta / hour)}h fa`;
  if (delta < 30 * day) return `${Math.floor(delta / day)}g fa`;
  return formatDay(at);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatBranchLine(target: ReconTarget): string {
  if (!target.isGitRepo) return "non git";
  const branch = target.detached ? "(detached)" : target.branch ?? "(sconosciuto)";
  const upstream = target.tracking ? ` -> ${target.tracking}${target.upstreamGone ? " (gone)" : ""}` : "";
  const sync = [
    target.ahead > 0 ? `+${target.ahead}` : "",
    target.behind > 0 ? `-${target.behind}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${branch}${upstream}${sync ? ` (${sync})` : ""}`;
}

export function formatTargetLine(target: ReconTarget): string {
  const head = `[${riskLabel(target.risk)}] ${target.label} · ${target.path}`;
  if (!target.exists) return `${head}\n  mancante${target.error ? ` · ${target.error}` : ""}`;
  const lines = [head];
  lines.push(
    `  ${formatBranchLine(target)} · sporchi ${target.dirtyFiles}${
      target.untrackedFiles > 0 ? ` (${target.untrackedFiles} untracked)` : ""
    }`,
  );
  if (target.changes.length > 0) {
    const shown = target.changes.slice(0, 8).map((change) => `${change.untracked ? "??" : change.status} ${change.path}`);
    const more = target.dirtyFiles > shown.length ? ` (+${target.dirtyFiles - shown.length})` : "";
    lines.push(`  file: ${shown.join(", ")}${more}`);
  }
  if (target.lastCommit) {
    lines.push(
      `  ultimo ${target.lastCommit.hash} ${formatStamp(target.lastCommit.at)} · ${target.lastCommit.subject}`,
    );
  }
  const stack = target.stack.length > 0 ? `stack ${target.stack.join(", ")}` : "stack n/d";
  const pm = target.packageManager ? ` · pkg ${target.packageManager}` : "";
  lines.push(`  ${stack}${pm}`);
  if (target.envExample) {
    lines.push(
      target.envMissingKeys.length > 0
        ? `  env mancanti (${target.envMissingKeys.length}): ${target.envMissingKeys.join(", ")}`
        : "  env allineato",
    );
  }
  if (target.todoCount > 0 || target.fixmeCount > 0) {
    lines.push(`  marker TODO ${target.todoCount} · FIXME ${target.fixmeCount}`);
  }
  if (target.error) lines.push(`  errore: ${target.error}`);
  return lines.join("\n");
}

export function formatCleanupResult(result: ReconCleanupResult): string {
  const lines = [`CLOUDROOM RECON CLEAN // ${formatStamp(result.at)}`];
  lines.push(
    `PULIZIA ${result.removedEnvironments} ambienti rimossi · ${result.archivedThreads} thread archiviati · ${result.skippedProjectSources} sorgenti progetto ignorate`,
  );
  if (result.failed.length > 0) {
    lines.push(`FALLITI ${result.failed.length}`);
    for (const failure of result.failed) {
      lines.push(`  ${failure.label} · ${failure.error}`);
    }
  }
  return lines.join("\n");
}

export function formatReport(snapshot: ReconSnapshot): string {
  const s = snapshot.summary;
  const lines: string[] = [];
  lines.push(`CLOUDROOM RECON // ${formatStamp(snapshot.at)}`);
  lines.push(
    `TARGET ${s.targets} · git ${s.gitRepos} · sporchi ${s.dirty} (${s.dirtyFiles} file) · avanti ${s.ahead} · dietro ${s.behind} · mancanti ${s.missing} · env ${s.envMissing}`,
  );
  lines.push(
    `MARKER TODO ${s.todos} · FIXME ${s.fixmes} · rischio warn ${s.warn} · error ${s.error} · info ${s.info} · clean ${s.clean} · scan ${snapshot.scanMs}ms${snapshot.cached ? " · cache" : ""}`,
  );
  if (snapshot.warnings.length > 0) {
    lines.push(`AVVISI ${snapshot.warnings.join(" · ")}`);
  }
  lines.push("");
  if (snapshot.targets.length === 0) {
    lines.push("Nessun repository o workspace da scansionare.");
    return lines.join("\n");
  }
  for (const target of snapshot.targets) lines.push(formatTargetLine(target));
  return lines.join("\n");
}
