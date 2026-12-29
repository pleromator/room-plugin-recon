// Pulizia esplicita di Recon: archivia i thread e rimuove gli ambienti dei workspace mancanti.
import type { ReconCleanupResult, ReconTarget } from "./format.ts";

export interface ReconCleanupApi {
  archiveThreads(environmentId: string): Promise<{ archivedThreadIds: string[] }>;
  deleteEnvironment(environmentId: string): Promise<{ ok: boolean }>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function environmentId(target: ReconTarget): string | null {
  if (target.kind !== "environment" || !target.id.startsWith("env:")) return null;
  const id = target.id.slice(4).trim();
  return id || null;
}

async function deleteEnvironment(api: ReconCleanupApi, environmentIdValue: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await api.deleteEnvironment(environmentIdValue);
      return;
    } catch (error) {
      lastError = error;
      const message = errorMessage(error);
      if (attempt === 2 || !/live threads|409/i.test(message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError;
}

export async function cleanupMissingEnvironments(
  targets: ReconTarget[],
  api: ReconCleanupApi,
): Promise<ReconCleanupResult> {
  const missing = targets.filter((target) => !target.exists);
  const result: ReconCleanupResult = {
    at: Date.now(),
    removedEnvironments: 0,
    archivedThreads: 0,
    skippedProjectSources: missing.filter((target) => target.kind === "project-source").length,
    failed: [],
  };

  for (const target of missing) {
    if (target.kind !== "environment") continue;
    const id = environmentId(target);
    if (!id) {
      result.failed.push({ id: target.id, label: target.label, error: "id ambiente non riconosciuto" });
      continue;
    }
    try {
      try {
        const archived = await api.archiveThreads(id);
        result.archivedThreads += archived.archivedThreadIds?.length ?? 0;
      } catch {
        // L'archivio può fallire se non ci sono thread attivi: proviamo comunque a rimuovere l'ambiente.
      }
      await deleteEnvironment(api, id);
      result.removedEnvironments += 1;
    } catch (error) {
      result.failed.push({
        id: target.id,
        label: target.label,
        error: errorMessage(error).replace(/\s+/g, " ").trim().slice(0, 140) || "errore sconosciuto",
      });
    }
  }

  result.at = Date.now();
  return result;
}
