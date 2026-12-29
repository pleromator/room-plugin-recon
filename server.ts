// Recon — ricognizione locale read-only di repository e workspace Cloudroom.
import { defineRpcContract, type RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  RECON_MAX_TARGETS,
  RECON_TTL_MS,
  formatCleanupResult,
  formatReport,
  summarizeTargets,
  type ReconCleanupResult,
  type ReconSnapshot,
  type ReconTarget,
  type ReconTargetInput,
} from "./shared/format";
import { cleanupMissingEnvironments } from "./shared/cleanup";
import { scanTargets } from "./shared/scan";

const targetSchema: z.ZodType<ReconTarget> = z.object({
  id: z.string(),
  path: z.string(),
  label: z.string(),
  projectName: z.string().nullable(),
  environmentName: z.string().nullable(),
  kind: z.enum(["project-source", "environment"]),
  exists: z.boolean(),
  isGitRepo: z.boolean(),
  isWorktree: z.boolean(),
  branch: z.string().nullable(),
  tracking: z.string().nullable(),
  upstreamGone: z.boolean(),
  ahead: z.number(),
  behind: z.number(),
  detached: z.boolean(),
  dirtyFiles: z.number(),
  untrackedFiles: z.number(),
  lastCommit: z
    .object({
      hash: z.string(),
      subject: z.string(),
      at: z.number(),
    })
    .nullable(),
  stack: z.array(z.string()),
  packageManager: z.string().nullable(),
  envFile: z.boolean(),
  envExample: z.boolean(),
  envMissingKeys: z.array(z.string()),
  todoCount: z.number(),
  fixmeCount: z.number(),
  filesScanned: z.number(),
  truncated: z.boolean(),
  risk: z.enum(["clean", "info", "warn", "error"]),
  flags: z.array(z.string()),
  error: z.string().nullable(),
});

const cleanupResultSchema: z.ZodType<ReconCleanupResult> = z.object({
  at: z.number(),
  removedEnvironments: z.number(),
  archivedThreads: z.number(),
  skippedProjectSources: z.number(),
  failed: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      error: z.string(),
    }),
  ),
});

export const snapshotSchema: z.ZodType<ReconSnapshot> = z.object({
  at: z.number(),
  scanMs: z.number(),
  cached: z.boolean(),
  targets: z.array(targetSchema),
  summary: z.object({
    targets: z.number(),
    gitRepos: z.number(),
    nonGit: z.number(),
    dirty: z.number(),
    dirtyFiles: z.number(),
    ahead: z.number(),
    behind: z.number(),
    missing: z.number(),
    detached: z.number(),
    envMissing: z.number(),
    todos: z.number(),
    fixmes: z.number(),
    warn: z.number(),
    error: z.number(),
    info: z.number(),
    clean: z.number(),
  }),
  warnings: z.array(z.string()),
});

export const rpcContract = defineRpcContract({
  recon_get: {
    input: z.object({ force: z.boolean().optional() }),
    output: snapshotSchema,
  },
  recon_scan: {
    input: z.null(),
    output: snapshotSchema,
  },
  recon_cleanup_missing: {
    input: z.object({}),
    output: cleanupResultSchema,
  },
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortText(value: string, max = 110): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function attempt<T>(label: string, warnings: string[], fallback: T, run: () => Promise<T>, ms = 4000): Promise<T> {
  try {
    return await withTimeout(run(), ms);
  } catch (error) {
    warnings.push(`${label}: ${shortText(errorMessage(error), 70)}`);
    return fallback;
  }
}

function pathKey(raw: string): string {
  return raw.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function baseName(raw: string): string {
  const parts = raw.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || raw;
}

interface PendingTarget extends ReconTargetInput {
  priority: number;
  updatedAt: number;
}

async function collectTargets(room: RoomPluginApi): Promise<{ targets: ReconTargetInput[]; warnings: string[] }> {
  const warnings: string[] = [];
  const [projectsRes, environmentsRes] = await Promise.all([
    attempt("Progetti", warnings, null, () => room.sdk.projects.list({ includePersonal: true }), 4000),
    attempt("Ambienti", warnings, null, () => room.sdk.environments.list(), 5000),
  ]);

  const projectNames = new Map<string, string>();
  const pending = new Map<string, PendingTarget>();
  const addTarget = (input: ReconTargetInput, priority: number, updatedAt: number) => {
    const key = pathKey(input.path);
    if (!key) return;
    const existing = pending.get(key);
    if (!existing) {
      pending.set(key, { ...input, priority, updatedAt });
      return;
    }
    if (priority < existing.priority) {
      pending.set(key, {
        ...input,
        projectName: input.projectName ?? existing.projectName,
        environmentName: existing.environmentName ?? input.environmentName,
        branchName: input.branchName ?? existing.branchName,
        isGitRepo: input.isGitRepo || existing.isGitRepo,
        isWorktree: input.isWorktree || existing.isWorktree,
        priority,
        updatedAt: Math.max(existing.updatedAt, updatedAt),
      });
      return;
    }
    existing.environmentName = existing.environmentName ?? input.environmentName;
    existing.projectName = existing.projectName ?? input.projectName;
    existing.branchName = existing.branchName ?? input.branchName;
    existing.isGitRepo = existing.isGitRepo || input.isGitRepo;
    existing.isWorktree = existing.isWorktree || input.isWorktree;
    existing.updatedAt = Math.max(existing.updatedAt, updatedAt);
  };

  for (const project of projectsRes ?? []) {
    projectNames.set(project.id, project.name);
    for (const source of project.sources) {
      addTarget(
        {
          id: `project:${project.id}:${source.id}`,
          path: source.path,
          label: project.name,
          projectName: project.name,
          environmentName: null,
          kind: "project-source",
          branchName: null,
          isGitRepo: false,
          isWorktree: false,
        },
        0,
        project.updatedAt,
      );
    }
  }

  for (const env of environmentsRes ?? []) {
    if (!env.path) continue;
    if (env.status === "destroyed" || env.lifecycle.phase === "destroyed") continue;
    const projectName = projectNames.get(env.projectId) ?? null;
    const label = env.name?.trim() || projectName || baseName(env.path) || env.id.slice(0, 8);
    addTarget(
      {
        id: `env:${env.id}`,
        path: env.path,
        label,
        projectName,
        environmentName: env.name ?? null,
        kind: "environment",
        branchName: env.branchName ?? null,
        isGitRepo: env.isGitRepo,
        isWorktree: env.isWorktree,
      },
      1,
      env.updatedAt,
    );
  }

  const all = [...pending.values()].sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt);
  if (all.length > RECON_MAX_TARGETS) {
    warnings.push(`Scansione limitata ai primi ${RECON_MAX_TARGETS} workspace su ${all.length}`);
  }
  return { targets: all.slice(0, RECON_MAX_TARGETS), warnings };
}

export default async function plugin(room: RoomPluginApi) {
  let cache: { at: number; snapshot: ReconSnapshot } | null = null;
  let inflight: Promise<ReconSnapshot> | null = null;

  const runScan = async (force: boolean): Promise<ReconSnapshot> => {
    const now = Date.now();
    if (!force && cache && now - cache.at < RECON_TTL_MS) {
      return { ...cache.snapshot, cached: true };
    }
    if (inflight) return inflight;
    inflight = (async () => {
      const started = Date.now();
      const { targets: inputs, warnings } = await collectTargets(room);
      const targets = await scanTargets(inputs, { concurrency: 4 });
      const snapshot: ReconSnapshot = {
        at: Date.now(),
        scanMs: Date.now() - started,
        cached: false,
        targets,
        summary: summarizeTargets(targets),
        warnings,
      };
      cache = { at: snapshot.at, snapshot };
      return snapshot;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  const waitForRemovedEnvironments = async (environmentIds: string[], timeoutMs = 3000): Promise<void> => {
    if (environmentIds.length === 0) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const envs = await room.sdk.environments.list();
        const present = new Set(envs.map((env) => env.id));
        if (environmentIds.every((id) => !present.has(id))) return;
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  const cleanupMissing = async (): Promise<ReconCleanupResult> => {
    const snapshot = await runScan(true);
    const missingEnvIds = snapshot.targets.flatMap((target) => {
      if (target.exists || target.kind !== "environment" || !target.id.startsWith("env:")) return [];
      const id = target.id.slice(4).trim();
      return id ? [id] : [];
    });
    const result = await cleanupMissingEnvironments(snapshot.targets, {
      archiveThreads: (environmentId) => room.sdk.environments.archiveThreads({ environmentId }),
      deleteEnvironment: (environmentId) => room.sdk.environments.delete({ environmentId }),
    });
    if (result.removedEnvironments > 0) {
      const failedIds = new Set(result.failed.map((failure) => failure.id));
      const removedIds = missingEnvIds.filter((id) => !failedIds.has(`env:${id}`));
      await waitForRemovedEnvironments(removedIds);
      cache = null;
      await runScan(true);
    }
    return result;
  };

  room.rpc.register(rpcContract, {
    recon_get: ({ force }) => runScan(Boolean(force)),
    recon_scan: () => runScan(true),
    recon_cleanup_missing: () => cleanupMissing(),
  });

  const help = [
    "Recon — ricognizione locale di repository e workspace Cloudroom",
    "",
    "Uso:",
    "  room-cli recon status [--json]",
    "  room-cli recon scan [--json]",
    "  room-cli recon clean [--json]",
    "",
    "Scan read-only: branch, stato git, ultimo commit, stack, chiavi .env mancanti, TODO/FIXME.",
    "Clean: archivia i thread e rimuove gli ambienti dei workspace mancanti.",
  ].join("\n");

  room.cli.register({
    name: "recon",
    summary: "Recon: mappa e audit locale di repository e workspace; pulizia esplicita dei mancanti",
    commands: [
      { name: "status", summary: "Report ricognizione (cache 60s)", usage: "room-cli recon status [--json]" },
      { name: "scan", summary: "Forza una nuova scansione locale", usage: "room-cli recon scan [--json]" },
      {
        name: "clean",
        summary: "Archivia i thread e rimuove gli ambienti dei workspace mancanti",
        usage: "room-cli recon clean [--json]",
      },
    ],
    async run(argv) {
      const wantsJson = argv.includes("--json");
      const fail = (message: string) => ({
        exitCode: 1,
        ...(wantsJson
          ? { stdout: JSON.stringify({ ok: false, error: { code: "invalid_value", message } }, null, 2) }
          : {}),
        stderr: `${message}\n`,
      });
      try {
        const [subcommand, ...rest] = argv;
        if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
          return { exitCode: 0, stdout: help };
        }
        const allowed = new Set(["--json"]);
        for (const token of rest) {
          if (!allowed.has(token)) return fail(`Opzione sconosciuta: ${token}`);
        }
        if (subcommand === "status") {
          const snapshot = await runScan(false);
          return {
            exitCode: 0,
            stdout: wantsJson ? JSON.stringify(snapshot, null, 2) : formatReport(snapshot),
          };
        }
        if (subcommand === "scan") {
          const snapshot = await runScan(true);
          return {
            exitCode: 0,
            stdout: wantsJson ? JSON.stringify(snapshot, null, 2) : formatReport(snapshot),
          };
        }
        if (subcommand === "clean") {
          const result = await cleanupMissing();
          return {
            exitCode: result.failed.length > 0 ? 1 : 0,
            stdout: wantsJson ? JSON.stringify(result, null, 2) : formatCleanupResult(result),
          };
        }
        return fail(`Sottocomando sconosciuto: ${subcommand}. Prova: room-cli recon help`);
      } catch (error) {
        return fail(errorMessage(error));
      }
    },
  });

  room.onDispose(() => {
    room.log.info("Recon in standby");
  });
}
