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
import { readGitDiff, runGitAction, type ReconGitAction } from "./shared/git-actions";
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
  changes: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      staged: z.boolean(),
      untracked: z.boolean(),
    }),
  ),
  changesTruncated: z.boolean(),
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

const gitActionSchema = z.enum(["commit", "stash", "discard", "push", "pull"]);

const gitActionResponseSchema = z.object({
  ok: z.boolean(),
  action: gitActionSchema,
  message: z.string(),
  snapshot: snapshotSchema,
});

const solveResponseSchema = z.object({
  ok: z.boolean(),
  threadId: z.string().nullable(),
  message: z.string(),
});

const diffSchema = z.object({
  text: z.string(),
  truncated: z.boolean(),
  binary: z.boolean(),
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
  recon_git_action: {
    input: z.object({
      targetId: z.string(),
      action: gitActionSchema,
      message: z.string().optional(),
    }),
    output: gitActionResponseSchema,
  },
  recon_solve: {
    input: z.object({ targetId: z.string() }),
    output: solveResponseSchema,
  },
  recon_solve_all: {
    input: z.object({}),
    output: solveResponseSchema,
  },
  recon_diff: {
    input: z.object({
      targetId: z.string(),
      file: z.string().nullable().optional(),
    }),
    output: diffSchema,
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

  const findGitTarget = async (targetId: string): Promise<ReconTarget> => {
    const snapshot = await runScan(false);
    const target = snapshot.targets.find((item) => item.id === targetId);
    if (!target) throw new Error("Workspace non trovato nella mappa.");
    if (!target.exists) throw new Error("Path del workspace mancante.");
    if (!target.isGitRepo) throw new Error("Il workspace non è un repository git.");
    return target;
  };

  const runAction = async (target: ReconTarget, action: ReconGitAction, message = "") => {
    const result = await runGitAction(target.path, action, message);
    cache = null;
    const snapshot = await runScan(true);
    return { ...result, snapshot };
  };

  const resolveProjectId = async (target: ReconTarget): Promise<string> => {
    if (target.id.startsWith("project:")) {
      const projectId = target.id.split(":")[1]?.trim();
      if (projectId) return projectId;
    }
    if (target.id.startsWith("env:")) {
      const envId = target.id.slice(4).trim();
      const environments = await room.sdk.environments.list();
      const env = environments.find((item) => item.id === envId);
      if (env?.projectId) return env.projectId;
    }
    const projects = await room.sdk.projects.list({ includePersonal: true });
    const key = pathKey(target.path);
    const match = projects.find((project) =>
      project.sources.some((source) => pathKey(source.path) === key),
    );
    if (match) return match.id;
    throw new Error("Nessun progetto Cloudroom collegato a questo workspace.");
  };

  const hasProblem = (target: ReconTarget): boolean =>
    !target.exists ||
    Boolean(target.error) ||
    target.dirtyFiles > 0 ||
    target.ahead > 0 ||
    target.behind > 0 ||
    target.upstreamGone ||
    target.detached ||
    target.envMissingKeys.length > 0;

  const describeTarget = (target: ReconTarget): string[] => {
    const lines: string[] = [`Workspace: ${target.label} (${target.path})`];
    if (target.projectName) {
      lines.push(`Progetto: ${target.projectName}${target.environmentName ? ` · ambiente ${target.environmentName}` : ""}`);
    }
    if (!target.exists) {
      lines.push(`Path MANCANTE${target.error ? ` · ${target.error}` : ""}${target.kind === "environment" ? " · ambiente/worktree orfano" : ""}`);
    } else if (!target.isGitRepo) {
      lines.push("Non è un repository git.");
    } else {
      lines.push(
        `Stato git: branch ${target.branch ?? "HEAD staccato"}${target.tracking ? ` → ${target.tracking}` : ""} · ahead ${target.ahead} · behind ${target.behind} · sporchi ${target.dirtyFiles} (${target.untrackedFiles} untracked)`,
      );
      if (target.upstreamGone) lines.push("Upstream sparito: il branch non ha più un tracking valido.");
      if (target.detached) lines.push("HEAD staccato: serve tornare su un branch.");
      if (target.lastCommit) {
        lines.push(`Ultimo commit: ${target.lastCommit.hash} · ${target.lastCommit.subject}`);
      }
      if (target.changes.length > 0) {
        lines.push("File modificati:");
        for (const change of target.changes.slice(0, 30)) {
          lines.push(`- ${change.untracked ? "??" : change.status} ${change.path}`);
        }
        if (target.changesTruncated || target.changes.length > 30) {
          lines.push(`- … altri ${Math.max(0, target.dirtyFiles - Math.min(30, target.changes.length))} file`);
        }
      } else {
        lines.push("Working tree pulito.");
      }
      if (target.envMissingKeys.length > 0) {
        lines.push(`Chiavi .env mancanti: ${target.envMissingKeys.join(", ")}`);
      }
    }
    if (target.flags.length > 0) lines.push(`Flag Recon: ${target.flags.join(", ")}`);
    return lines;
  };

  const buildSolvePrompt = (target: ReconTarget): string => {
    const lines: string[] = [
      "Recon ha rilevato questo workspace locale e ti chiede di risolvere la situazione.",
      "",
      ...describeTarget(target),
      "",
      "Obiettivo: sistema il workspace in modo che il working tree sia pulito e il branch allineato al suo upstream (pull/rebase, commit o pulizia dei file spuri, push se ci sono commit locali), senza perdere modifiche importanti.",
      "Diagnostica anche eventuali falsi positivi (per esempio permessi file o core.filemode su Windows).",
      "Se il workspace è sul computer dell'utente e serve accesso locale, usa room-cli mac run (o chiedi all'utente se l'accesso non è attivo).",
      "Alla fine verifica con git status e rispondi con cosa hai fatto.",
    ];
    return lines.join("\n");
  };

  const buildSolveAllPrompt = (targets: ReconTarget[], cleanupNote: string | null): string => {
    const lines: string[] = [
      `Recon ha rilevato ${targets.length} problemi in ${targets.length === 1 ? "un workspace" : `${targets.length} workspace`} e ti chiede di risolverli tutti.`,
      "",
    ];
    if (cleanupNote) lines.push(cleanupNote, "");
    targets.forEach((target, index) => {
      lines.push(`### ${index + 1}. ${target.label}`);
      lines.push(...describeTarget(target));
      lines.push("");
    });
    lines.push(
      "Obiettivo: risolvi TUTTI i problemi elencati qui sopra, in un colpo solo.",
      "- Path mancanti / ambienti orfani: se restano riferimenti a worktree o ambienti inesistenti, puliscili (room-cli recon clean oppure archiveThreads + environments.delete) e verifica che la mappa non mostri più errori.",
      "- Repository git: working tree pulito e branch allineato all'upstream (pull/rebase, commit o pulizia dei file spuri, push se ci sono commit locali), senza perdere modifiche importanti; sistema anche upstream sparito, HEAD staccato, ahead/behind.",
      "- Chiavi .env mancanti: aggiungi valori o placeholder sensati, oppure spiega cosa manca.",
      "- Diagnostica anche eventuali falsi positivi (per esempio permessi file o core.filemode su Windows).",
      "- Se i workspace sono sul computer dell'utente e serve accesso locale, usa room-cli mac run (o chiedi all'utente se l'accesso non è attivo).",
      "- Alla fine riesegui room-cli recon scan e verifica git status; rispondi con cosa hai fatto per ogni problema.",
    );
    return lines.join("\n");
  };

  const solveWithAgent = async (target: ReconTarget) => {
    const projectId = await resolveProjectId(target);
    const thread = await room.sdk.threads.spawn({
      projectId,
      environment: { type: "project-default" },
      title: `Recon · ${target.label}`,
      prompt: buildSolvePrompt(target),
    });
    return {
      ok: true,
      threadId: thread.id,
      message: `Cloudroom al lavoro: thread ${thread.id} avviato per ${target.label}.`,
    };
  };

  const solveAllWithAgent = async () => {
    const snapshot = await runScan(true);
    const missingEnvIds = snapshot.targets.flatMap((target) => {
      if (target.exists || target.kind !== "environment" || !target.id.startsWith("env:")) return [];
      const id = target.id.slice(4).trim();
      return id ? [id] : [];
    });

    let cleanupNote: string | null = null;
    let removed = 0;
    if (missingEnvIds.length > 0) {
      const cleanup = await cleanupMissing();
      removed = cleanup.removedEnvironments;
      const parts = [`Pulizia automatica workspace mancanti: ${removed} ambienti rimossi, ${cleanup.archivedThreads} thread archiviati.`];
      if (cleanup.failed.length > 0) {
        parts.push(`Falliti: ${cleanup.failed.map((item) => `${item.label} (${item.error})`).join("; ")}.`);
      }
      cleanupNote = parts.join(" ");
    }

    const after = await runScan(false);
    const problems = after.targets.filter(hasProblem);
    if (problems.length === 0) {
      return {
        ok: true,
        threadId: null,
        message:
          removed > 0
            ? `Pulizia completata: ${removed} ambienti mancanti rimossi, nessun altro problema.`
            : "Nessun problema da risolvere.",
      };
    }

    let projectId: string | null = null;
    for (const target of problems) {
      try {
        projectId = await resolveProjectId(target);
        break;
      } catch {
        // prova con il target successivo
      }
    }
    if (!projectId) {
      for (const target of after.targets) {
        try {
          projectId = await resolveProjectId(target);
          break;
        } catch {
          // prova con il target successivo
        }
      }
    }
    if (!projectId) throw new Error("Nessun progetto Cloudroom collegato ai workspace.");

    const thread = await room.sdk.threads.spawn({
      projectId,
      environment: { type: "project-default" },
      title: `Recon · risolvi tutti (${problems.length})`,
      prompt: buildSolveAllPrompt(problems, cleanupNote),
    });
    return {
      ok: true,
      threadId: thread.id,
      message: `${removed > 0 ? `${removed} ambienti mancanti rimossi · ` : ""}Cloudroom al lavoro: thread ${thread.id} avviato per ${problems.length} problemi.`,
    };
  };

  room.rpc.register(rpcContract, {
    recon_get: ({ force }) => runScan(Boolean(force)),
    recon_scan: () => runScan(true),
    recon_cleanup_missing: () => cleanupMissing(),
    recon_git_action: async ({ targetId, action, message }) => {
      const target = await findGitTarget(targetId);
      return runAction(target, action, message ?? "");
    },
    recon_solve: async ({ targetId }) => {
      const target = await findGitTarget(targetId);
      return solveWithAgent(target);
    },
    recon_solve_all: () => solveAllWithAgent(),
    recon_diff: async ({ targetId, file }) => {
      const target = await findGitTarget(targetId);
      const requested = file?.trim() || null;
      const change = requested ? target.changes.find((item) => item.path === requested) ?? null : null;
      if (requested && !change) throw new Error("File non presente tra le modifiche del workspace.");
      return readGitDiff(target.path, change, requested);
    },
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
    "Dal pannello: elenco modifiche, diff, commit, stash, scarta, push e pull per workspace, Risolvi tu per un workspace o Risolvi tutti per aprire un thread Cloudroom che sistema ogni problema.",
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
