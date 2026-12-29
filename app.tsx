// Recon — mappa di ricognizione in stile terminale fosforo verde.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_saveFile,
  useRpc,
} from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { ReconGitAction } from "./shared/git-actions";
import {
  formatBranchLine,
  formatClock,
  formatDay,
  formatRelative,
  formatReport,
  formatStamp,
  riskLabel,
  type ReconRisk,
  type ReconSnapshot,
  type ReconTarget,
} from "./shared/format";
import { UI as C, UI_CSS, TermButton, PanelHeader, PluginHeader, Banner, Chip, HeroMetric, MiniBars, SegmentedBar, EmptyState, ErrorBox, LoadLine, StatusStrip, ShortcutHelp, useHotkeys, useBootOnce } from "./shared/ui";

function riskColor(risk: ReconRisk): string {
  if (risk === "error") return C.error;
  if (risk === "warn") return C.warn;
  if (risk === "info") return C.info;
  return C.ok;
}

function riskRank(risk: ReconRisk): number {
  if (risk === "error") return 0;
  if (risk === "warn") return 1;
  if (risk === "info") return 2;
  return 3;
}

const FLAG_LABELS: Record<string, string> = {
  missing: "path mancante",
  error: "errore scansione",
  dirty: "modifiche locali",
  ahead: "commit da pushare",
  behind: "commit da pullare",
  detached: "HEAD staccato",
  gone: "upstream sparito",
  "env-missing": "env incompleto",
  todo: "TODO",
  fixme: "FIXME",
  "non-git": "non git",
};

function flagLabel(flag: string): string {
  return FLAG_LABELS[flag] ?? flag;
}

function targetNeedsFix(target: ReconTarget): boolean {
  return (
    !target.exists ||
    Boolean(target.error) ||
    target.dirtyFiles > 0 ||
    target.ahead > 0 ||
    target.behind > 0 ||
    target.upstreamGone ||
    target.detached ||
    target.envMissingKeys.length > 0
  );
}

interface DiffState {
  targetId: string;
  file: string | null;
  text: string;
  truncated: boolean;
  binary: boolean;
  loading: boolean;
  error: string | null;
}

function TargetRow({
  target,
  selected,
  onSelect,
  actionBusy,
  onAction,
  onSolve,
  onShowDiff,
  onCloseDiff,
  diff,
}: {
  target: ReconTarget;
  selected: boolean;
  onSelect: () => void;
  actionBusy: string | null;
  onAction: (target: ReconTarget, action: ReconGitAction, message?: string) => Promise<boolean>;
  onSolve: (target: ReconTarget) => Promise<boolean>;
  onShowDiff: (target: ReconTarget, file: string | null) => void;
  onCloseDiff: () => void;
  diff: DiffState | null;
}) {
  const tone = riskColor(target.risk);
  const stack = target.stack.length > 0 ? target.stack : [];
  const flagged = target.flags.filter((flag) => flag !== "todo" && flag !== "fixme" && flag !== "non-git");
  const [message, setMessage] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!selected) setConfirmDiscard(false);
  }, [selected]);

  const busy = (action: ReconGitAction) => actionBusy === `${target.id}:${action}`;
  const solving = actionBusy === `${target.id}:solve`;
  const anyBusy = actionBusy !== null && actionBusy.startsWith(`${target.id}:`);
  const diffOpen = diff && diff.targetId === target.id ? diff : null;
  const submitCommit = async () => {
    if (message.trim().length === 0 || anyBusy) return;
    const ok = await onAction(target, "commit", message);
    if (ok) setMessage("");
  };

  return (
    <div className="border-b" style={{ borderColor: C.lineSoft }}>
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        aria-expanded={selected}
        title={target.isGitRepo ? "Seleziona target e apri le decisioni git" : "Seleziona target per il lock del reticolo"}
        className={`hx-row block w-full border-l-2 px-0 py-3 text-left ${selected ? "hx-row-selected" : ""}`}
        style={{ borderColor: C.lineSoft, borderLeftColor: tone }}
      >
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="w-10 shrink-0 text-[9px] font-bold uppercase tracking-[0.12em]" style={{ color: tone }}>
            {riskLabel(target.risk)}
          </span>
          <span className="min-w-0 text-[14px] font-semibold" style={{ color: C.ink }}>
            {target.label}
          </span>
          <span className="text-[9px] uppercase tracking-[0.12em]" style={{ color: C.faint }}>
            {target.kind === "project-source" ? "progetto" : "ambiente"}
          </span>
          {target.isWorktree ? <Chip label="worktree" color={C.info} /> : null}
          {target.projectName && target.projectName !== target.label ? (
            <span className="text-[9px]" style={{ color: C.faint }}>
              {target.projectName}
            </span>
          ) : null}
        </div>
        <div className="mt-1 break-all text-[11px]" style={{ color: C.dim }} title={target.path}>
          {target.path}
        </div>

        {!target.exists ? (
          <div className="mt-2 text-[11px]" style={{ color: C.error }}>
            path mancante{target.error ? ` · ${target.error}` : ""}
          </div>
        ) : (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
              <span style={{ color: target.isGitRepo ? C.ink : C.dim }}>
                {target.isGitRepo ? formatBranchLine(target) : "non git"}
              </span>
              {target.isGitRepo ? (
                <span style={{ color: target.dirtyFiles > 0 ? C.warn : C.dim }}>
                  sporchi {target.dirtyFiles}
                  {target.untrackedFiles > 0 ? ` (${target.untrackedFiles} untracked)` : ""}
                </span>
              ) : null}
              {target.lastCommit ? (
                <span className="truncate" style={{ color: C.dim }}>
                  ultimo {target.lastCommit.hash} · {formatRelative(target.lastCommit.at)} · {target.lastCommit.subject}
                </span>
              ) : null}
              {target.error ? <span style={{ color: C.error }}>{target.error}</span> : null}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {flagged.map((flag) => (
                <Chip
                  key={flag}
                  label={flagLabel(flag)}
                  color={flag === "ahead" || flag === "dirty" || flag === "env-missing" || flag === "detached" || flag === "gone" ? C.warn : C.dim}
                />
              ))}
              {stack.map((item) => (
                <Chip key={item} label={item} color={C.dim} />
              ))}
              {target.packageManager ? <Chip label={target.packageManager} color={C.dim} /> : null}
              {target.envExample && target.envMissingKeys.length === 0 ? (
                <Chip label="env ok" color={C.ok} />
              ) : null}
              {target.todoCount > 0 ? <Chip label={`todo ${target.todoCount}`} color={C.faint} /> : null}
              {target.fixmeCount > 0 ? <Chip label={`fixme ${target.fixmeCount}`} color={C.warn} /> : null}
            </div>

            {target.envMissingKeys.length > 0 ? (
              <div className="mt-2 text-[11px]" style={{ color: C.warn }}>
                env mancanti ({target.envMissingKeys.length}): {target.envMissingKeys.join(", ")}
              </div>
            ) : null}

            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[9px] uppercase tracking-[0.1em]" style={{ color: C.faint }}>
              <span>{target.filesScanned} file letti</span>
              {target.truncated ? <span>scansione parziale</span> : null}
              {target.lastCommit ? <span>{formatStamp(target.lastCommit.at)}</span> : null}
              {target.isGitRepo ? (
                <span style={{ color: selected ? C.accent : C.faint }}>{selected ? "▾ decisioni" : "▸ decisioni"}</span>
              ) : null}
            </div>
          </>
        )}
      </button>

      {selected && target.exists && target.isGitRepo ? (
        <div className="border-t px-3 py-3" style={{ borderColor: C.lineSoft, background: C.panel }}>
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-[9px] uppercase tracking-[0.14em]" style={{ color: C.dim }}>
              <span>// decisioni git · {target.label}</span>
              {target.changes.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onShowDiff(target, null)}
                  className="underline-offset-2 hover:underline"
                  style={{ color: C.dim }}
                >
                  diff completo
                </button>
              ) : null}
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-2 border px-2.5 py-2"
              style={{ borderColor: C.accent, background: "rgba(255,189,69,.06)" }}
            >
              <div className="min-w-0">
                <div className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: C.ink }}>
                  risolvi con Cloudroom
                </div>
                <div className="mt-0.5 text-[9px]" style={{ color: C.dim }}>
                  apre un thread agente con path, branch e modifiche di questo workspace
                </div>
              </div>
              <TermButton
                onClick={() => void onSolve(target)}
                disabled={anyBusy}
                title="Apre un thread Cloudroom che diagnostica e sistema questo workspace"
              >
                {solving ? "Avvio…" : "Risolvi tu ▸"}
              </TermButton>
            </div>

            {target.changes.length > 0 ? (
              <div className="border" style={{ borderColor: C.lineSoft }}>
                <div className="max-h-[190px] overflow-y-auto">
                  {target.changes.map((change, index) => {
                    const isOpen = diffOpen?.file === change.path;
                    return (
                      <div
                        key={`${change.path}:${change.status}:${index}`}
                        className="flex items-center gap-2 border-b px-2 py-1 text-[10px]"
                        style={{ borderColor: C.lineSoft }}
                      >
                        <span className="w-6 shrink-0 text-center font-bold" style={{ color: change.untracked ? C.info : C.warn }}>
                          {change.untracked ? "??" : change.status}
                        </span>
                        <span className="min-w-0 flex-1 truncate" style={{ color: C.ink }} title={change.path}>
                          {change.path}
                        </span>
                        <button
                          type="button"
                          onClick={() => (isOpen ? onCloseDiff() : onShowDiff(target, change.path))}
                          className="hx-btn px-1.5 py-0.5 text-[9px] uppercase tracking-[0.1em]"
                        >
                          {isOpen ? "chiudi" : "diff"}
                        </button>
                      </div>
                    );
                  })}
                </div>
                {target.changesTruncated ? (
                  <div className="px-2 py-1 text-[9px] uppercase tracking-[0.1em]" style={{ color: C.faint }}>
                    lista parziale · {target.dirtyFiles} file sporchi
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="text-[10px] uppercase tracking-[0.12em]" style={{ color: C.ok }}>
                working tree pulito
              </div>
            )}

            {diffOpen ? (
              <div className="border" style={{ borderColor: C.lineSoft, background: C.bg }}>
                <div className="flex items-center justify-between gap-2 border-b px-2 py-1 text-[9px] uppercase tracking-[0.12em]" style={{ borderColor: C.lineSoft, color: C.dim }}>
                  <span className="truncate">diff · {diffOpen.file ?? "workspace"}</span>
                  <button type="button" onClick={onCloseDiff} className="underline-offset-2 hover:underline">
                    chiudi
                  </button>
                </div>
                {diffOpen.loading ? (
                  <div className="px-2 py-2 text-[10px]" style={{ color: C.dim }}>carico diff…</div>
                ) : diffOpen.error ? (
                  <div className="px-2 py-2 text-[10px]" style={{ color: C.error }}>{diffOpen.error}</div>
                ) : diffOpen.binary ? (
                  <div className="px-2 py-2 text-[10px]" style={{ color: C.dim }}>file binario</div>
                ) : diffOpen.text.trim().length === 0 ? (
                  <div className="px-2 py-2 text-[10px]" style={{ color: C.dim }}>nessuna differenza testuale</div>
                ) : (
                  <pre
                    className="max-h-[240px] overflow-auto whitespace-pre-wrap break-words px-2 py-2 text-[10px] leading-relaxed"
                    style={{ color: C.ink }}
                  >
                    {diffOpen.text}
                    {diffOpen.truncated ? "\n… diff troncato" : ""}
                  </pre>
                )}
              </div>
            ) : null}

            {target.dirtyFiles > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.faint }}>commit</span>
                <input
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void submitCommit();
                    }
                  }}
                  placeholder="messaggio commit…"
                  className="hx-input min-w-[200px] flex-1 px-2.5 py-1.5 text-[11px]"
                  spellCheck={false}
                  autoComplete="off"
                />
                <TermButton
                  onClick={() => void submitCommit()}
                  disabled={anyBusy || message.trim().length === 0}
                  title="git add -A && git commit -m ..."
                >
                  {busy("commit") ? "Commit…" : "Commit tutto"}
                </TermButton>
              </div>
            ) : null}

            {target.dirtyFiles > 0 || target.ahead > 0 || target.behind > 0 || target.upstreamGone ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {target.dirtyFiles > 0 ? (
                  <>
                    <TermButton
                      onClick={() => void onAction(target, "stash")}
                      disabled={anyBusy}
                      title="Mette da parte le modifiche (recuperabili con git stash pop)"
                    >
                      {busy("stash") ? "Stash…" : "Stash"}
                    </TermButton>
                    {!confirmDiscard ? (
                      <TermButton
                        onClick={() => setConfirmDiscard(true)}
                        disabled={anyBusy}
                        title="Riporta i file all'ultimo commit; irreversibile"
                      >
                        {busy("discard") ? "Scarto…" : "Scarta…"}
                      </TermButton>
                    ) : null}
                  </>
                ) : null}
                {target.ahead > 0 || target.upstreamGone ? (
                  <TermButton onClick={() => void onAction(target, "push")} disabled={anyBusy} title="git push">
                    {busy("push") ? "Push…" : `Push${target.ahead > 0 ? ` (${target.ahead})` : ""}`}
                  </TermButton>
                ) : null}
                {target.behind > 0 ? (
                  <TermButton onClick={() => void onAction(target, "pull")} disabled={anyBusy} title="git pull --ff-only">
                    {busy("pull") ? "Pull…" : `Pull (${target.behind})`}
                  </TermButton>
                ) : null}
              </div>
            ) : (
              <div className="text-[9px] uppercase tracking-[0.12em]" style={{ color: C.faint }}>
                nulla da decidere · branch allineato
              </div>
            )}

            {confirmDiscard && target.dirtyFiles > 0 ? (
              <div className="border px-2.5 py-2" style={{ borderColor: C.error, background: "rgba(255,107,74,.07)" }}>
                <div className="text-[10px] leading-relaxed" style={{ color: C.error }}>
                  Scartare {target.dirtyFiles} file? {target.untrackedFiles > 0 ? `${target.untrackedFiles} untracked verranno eliminati. ` : ""}
                  Operazione irreversibile; usa Stash per conservarli.
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <TermButton
                    onClick={() => {
                      setConfirmDiscard(false);
                      void onAction(target, "discard");
                    }}
                    disabled={anyBusy}
                  >
                    {busy("discard") ? "Scarto…" : "Conferma scarta"}
                  </TermButton>
                  <TermButton onClick={() => setConfirmDiscard(false)} disabled={anyBusy}>
                    Annulla
                  </TermButton>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ReconPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<ReconSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [query, setQuery] = useState("");
  const [riskFilter, setRiskFilter] = useState<ReconRisk | "all">("all");
  const [now, setNow] = useState(() => Date.now());
  const [flash, setFlash] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffState | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const boot = useBootOnce();

  const load = useCallback(
    async (force: boolean) => {
      try {
        setScanning(true);
        const next = await rpc.call("recon_get", { force });
        setSnapshot(next);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        setScanning(false);
      }
    },
    [rpc],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 5000);
    return () => clearTimeout(timer);
  }, [flash]);

  const targets = snapshot?.targets ?? [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return targets
      .filter((target) => {
        if (riskFilter !== "all" && target.risk !== riskFilter) return false;
        if (!q) return true;
        const haystack = [
          target.label,
          target.path,
          target.projectName ?? "",
          target.environmentName ?? "",
          target.branch ?? "",
          target.tracking ?? "",
          target.stack.join(" "),
          target.flags.join(" "),
          target.envMissingKeys.join(" "),
          target.lastCommit?.subject ?? "",
          target.error ?? "",
        ]
          .join("\n")
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => riskRank(a.risk) - riskRank(b.risk) || a.label.localeCompare(b.label));
  }, [targets, query, riskFilter]);

  const riskCounts = useMemo(() => {
    const counts: Record<ReconRisk | "all", number> = { all: targets.length, error: 0, warn: 0, info: 0, clean: 0 };
    for (const target of targets) counts[target.risk] += 1;
    return counts;
  }, [targets]);

  const runGitAction = useCallback(
    async (target: ReconTarget, action: ReconGitAction, message?: string): Promise<boolean> => {
      setActionBusy(`${target.id}:${action}`);
      try {
        const result = await rpc.call("recon_git_action", { targetId: target.id, action, message });
        setSnapshot(result.snapshot);
        setFlash({ tone: result.ok ? "ok" : "error", text: result.message });
        if (result.ok) {
          setDiff((current) => (current?.targetId === target.id ? null : current));
        }
        return result.ok;
      } catch (err) {
        setFlash({ tone: "error", text: err instanceof Error ? err.message : String(err) });
        return false;
      } finally {
        setActionBusy(null);
      }
    },
    [rpc],
  );

  const solveTarget = useCallback(
    async (target: ReconTarget): Promise<boolean> => {
      setActionBusy(`${target.id}:solve`);
      try {
        const result = await rpc.call("recon_solve", { targetId: target.id });
        setFlash({ tone: result.ok ? "ok" : "error", text: result.message });
        return result.ok;
      } catch (err) {
        setFlash({ tone: "error", text: err instanceof Error ? err.message : String(err) });
        return false;
      } finally {
        setActionBusy(null);
      }
    },
    [rpc],
  );

  const solveAll = useCallback(async (): Promise<boolean> => {
    setActionBusy("all:solve");
    try {
      const result = await rpc.call("recon_solve_all", {});
      setFlash({ tone: result.ok ? "ok" : "error", text: result.message });
      if (result.ok) await load(true);
      return result.ok;
    } catch (err) {
      setFlash({ tone: "error", text: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      setActionBusy(null);
    }
  }, [rpc, load]);

  const showDiff = useCallback(
    async (target: ReconTarget, file: string | null) => {
      setDiff({ targetId: target.id, file, text: "", truncated: false, binary: false, loading: true, error: null });
      try {
        const result = await rpc.call("recon_diff", { targetId: target.id, file });
        setDiff((current) =>
          current && current.targetId === target.id && current.file === file
            ? { ...current, ...result, loading: false, error: null }
            : current,
        );
      } catch (err) {
        setDiff((current) =>
          current && current.targetId === target.id && current.file === file
            ? {
                ...current,
                loading: false,
                text: "",
                truncated: false,
                binary: false,
                error: err instanceof Error ? err.message : String(err),
              }
            : current,
        );
      }
    },
    [rpc],
  );

  const report = useMemo(() => (snapshot ? formatReport(snapshot) : ""), [snapshot]);
  const summary = snapshot?.summary ?? null;
  const missingEnvCount = useMemo(
    () => targets.filter((target) => !target.exists && target.kind === "environment").length,
    [targets],
  );
  const problemCount = useMemo(() => targets.filter(targetNeedsFix).length, [targets]);
  const solvingAll = actionBusy === "all:solve";

  const cleanMissing = async () => {
    if (cleaning) return;
    try {
      setCleaning(true);
      const result = await rpc.call("recon_cleanup_missing", {});
      const parts: string[] = [];
      if (result.removedEnvironments > 0) parts.push(`${result.removedEnvironments} ambienti rimossi`);
      if (result.archivedThreads > 0) parts.push(`${result.archivedThreads} thread archiviati`);
      if (result.skippedProjectSources > 0) {
        parts.push(`${result.skippedProjectSources} sorgenti progetto ignorate`);
      }
      if (result.failed.length > 0) {
        const first = result.failed[0];
        parts.push(`${result.failed.length} falliti (${first?.label}: ${first?.error})`);
      }
      setFlash({
        tone: "ok",
        text: parts.length > 0 ? `Pulizia: ${parts.join(" · ")}.` : "Nessun ambiente mancante da pulire.",
      });
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  };

  const copyReport = async () => {
    if (!report) return;
    const ok = await experimental_copyToClipboard({ text: report });
    setFlash({ tone: ok ? "ok" : "error", text: ok ? "Report Recon copiato negli appunti." : "Copia non riuscita." });
  };

  const copyError = async () => {
    if (!error) return;
    const ok = await experimental_copyToClipboard({ text: error });
    setFlash({ tone: ok ? "ok" : "error", text: ok ? "Errore copiato negli appunti." : "Copia non riuscita." });
  };

  const downloadReport = async () => {
    if (!report) return;
    const result = await experimental_saveFile({
      fileName: `recon-${formatDay(now)}-${formatClock(now).replaceAll(":", "")}.map`,
      blob: new Blob([report], { type: "text/plain;charset=utf-8" }),
    });
    setFlash({ tone: result === "started" ? "ok" : "error", text: result === "started" ? "Mappa salvata." : "Salvataggio non riuscito." });
  };

  const statusColor = error ? C.error : loading || scanning || actionBusy ? C.warn : C.ok;
  const riskFilters: { id: ReconRisk | "all"; label: string }[] = [
    { id: "all", label: "Tutti" },
    { id: "error", label: "Err" },
    { id: "warn", label: "Warn" },
    { id: "info", label: "Info" },
    { id: "clean", label: "Ok" },
  ];
  const activeFilter = query.trim().length > 0 || riskFilter !== "all";

  useHotkeys({
    onRefresh: () => {
      if (!scanning && !loading && !cleaning && !actionBusy) void load(true);
    },
    onSearch: () => searchRef.current?.focus(),
    onEscape: () => {
      setShowHelp(false);
      setQuery("");
      setRiskFilter("all");
      setSelectedId(null);
      setDiff(null);
    },
    onHelp: () => setShowHelp((value) => !value),
  });
  const riskItems = [
    { label: "Ok", value: riskCounts.clean, color: C.ok },
    { label: "Info", value: riskCounts.info, color: C.info },
    { label: "Warn", value: riskCounts.warn, color: C.warn },
    { label: "Err", value: riskCounts.error, color: C.error },
  ];
  const dirtyPct = targets.length > 0 ? ((summary?.dirty ?? 0) / targets.length) * 100 : 0;
  const cleanPct = targets.length > 0 ? ((summary?.clean ?? 0) / targets.length) * 100 : 0;
  const lockedTarget = filtered.find((target) => target.id === selectedId) ?? filtered[0] ?? null;
  const isLocked = Boolean(lockedTarget && selectedId === lockedTarget.id);

  return (
    <div className="hx-root h-full min-h-0 flex-1 overflow-y-auto font-mono" style={{ background: C.bg, color: C.ink }}>
      <style>{UI_CSS}</style>
      <div className={`${boot ? "hx-boot " : ""}mx-auto w-full max-w-6xl px-4 pb-12 pt-4 md:px-6`}>
        <PluginHeader
          eyebrow="// cloudroom recon · scansione locale read-only"
          title="Recon"
          subtitle="Mappa dei workspace. Branch, sporcizia, env e marker; decisioni git e pulizia su richiesta."
          clock={formatClock(now)}
          statusColor={statusColor}
          statusPulse={Boolean(loading || scanning || error || actionBusy)}
          statusLabel={error ? "degradato" : actionBusy ? "azione" : loading || scanning ? "scan" : "mappa"}
          statusMeta={
            snapshot
              ? `${snapshot.scanMs}ms${snapshot.cached ? " cache" : ""} · ${formatRelative(snapshot.at, now)}`
              : "mai scansionato"
          }
          actions={
            <>
              <TermButton onClick={() => void load(true)} disabled={scanning || loading || cleaning}>
                {scanning ? "Scansiono…" : "Scansiona"}
              </TermButton>
              <TermButton onClick={() => void copyReport()} disabled={!snapshot}>
                Copia report
              </TermButton>
              <TermButton onClick={() => void downloadReport()} disabled={!snapshot}>
                Scarica .map
              </TermButton>
              <TermButton
                onClick={() => void cleanMissing()}
                disabled={!snapshot || cleaning || scanning || loading || missingEnvCount === 0}
                title="Archivia i thread e rimuove gli ambienti dei workspace mancanti"
              >
                {cleaning ? "Pulisco…" : `Pulisci${missingEnvCount > 0 ? ` (${missingEnvCount})` : ""}`}
              </TermButton>
            </>
          }
        />

        <StatusStrip
          items={[
            `ultima scansione ${snapshot ? formatStamp(snapshot.at) : "—"}`,
            `fonte ${snapshot?.cached ? "cache" : "live"}`,
            `scan ${snapshot ? `${snapshot.scanMs}ms` : "—"}`,
            "scan read-only",
          ]}
          warnings={snapshot?.warnings.length ?? 0}
          warningDetail={snapshot?.warnings.join(" · ")}
          busy={
            actionBusy
              ? actionBusy.includes(":solve")
                ? "Cloudroom al lavoro…"
                : "azione git…"
              : scanning
                ? "scansione…"
                : cleaning
                  ? "pulizia…"
                  : loading
                    ? "carico…"
                    : null
          }
        />
        <ShortcutHelp
          open={showHelp}
          items={["r scansiona", "/ cerca", "esc azzera filtri", "? chiudi"]}
        />

        {error ? (
          <ErrorBox
            className="mt-4"
            title="Scansione Recon fallita"
            detail={error}
            actions={
              <>
                <TermButton onClick={() => void load(true)}>Riprova</TermButton>
                <TermButton onClick={() => void copyError()}>Copia errore</TermButton>
              </>
            }
          />
        ) : null}

        {flash ? (
          <Banner tone={flash.tone} className="mt-4">
            {flash.text}
          </Banner>
        ) : null}

        {loading && !snapshot ? (
          <div className="mt-4">
            <LoadLine label="scansione workspace locali…" />
          </div>
        ) : null}

        <section className="hx-hero-grid" aria-label="Panoramica">
          <HeroMetric
            kicker="workspace mappati · scansione locale"
            value={String(summary?.targets ?? 0)}
            unit="workspace"
            tone={(summary?.error ?? 0) > 0 ? C.error : C.ink}
            tag={
              summary
                ? summary.error > 0
                  ? `${summary.error} errori`
                  : summary.warn > 0
                    ? `${summary.warn} warn`
                    : "tutto pulito"
                : "mai scansionato"
            }
            tagColor={summary && summary.error > 0 ? C.error : summary && summary.warn > 0 ? C.warn : C.ok}
            sub={
              <>
                {summary?.gitRepos ?? 0} git · {summary?.nonGit ?? 0} non-git · {summary?.clean ?? 0} puliti ·{" "}
                {summary?.missing ?? 0} path mancanti · {summary?.detached ?? 0} detached ·{" "}
                <span style={{ color: C.warn }}>{summary?.envMissing ?? 0} env da completare</span>
              </>
            }
          >
            <div className="mb-2 flex items-baseline justify-between gap-2 text-[9px] uppercase tracking-[0.14em]" style={{ color: C.dim }}>
              <span>distribuzione rischio · {targets.length} target</span>
              <span style={{ color: cleanPct >= 80 ? C.ok : cleanPct >= 50 ? C.warn : C.error }}>
                {Math.round(cleanPct)}% puliti
              </span>
            </div>
            <MiniBars items={riskItems} height={92} ariaLabel="Distribuzione target per rischio" />
            <div className="hx-spark-foot">
              <span>scan {snapshot ? `${snapshot.scanMs}ms${snapshot.cached ? " cache" : ""}` : "—"}</span>
              <span>sporchi {summary?.dirty ?? 0}</span>
              <span>avanti {summary?.ahead ?? 0}</span>
              <span>dietro {summary?.behind ?? 0}</span>
            </div>
          </HeroMetric>

          <aside className="hx-aside" aria-label="Stato rapido">
            <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2.5 border-b px-0 py-2" style={{ borderColor: C.lineSoft }}>
              <div className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.dim }}>sporchi</div>
              <div className="min-w-0">
                <div key={summary?.dirty ?? 0} className="hx-change text-[14px] font-bold tabular-nums" style={{ color: (summary?.dirty ?? 0) > 0 ? C.warn : C.ok }}>
                  {summary?.dirty ?? 0}
                </div>
                <SegmentedBar
                  className="mt-1"
                  percent={dirtyPct}
                  color={(summary?.dirty ?? 0) > 0 ? C.warn : C.ok}
                  threshold={null}
                  height={5}
                  segments={20}
                />
              </div>
              <div className="text-right text-[9px] uppercase tracking-[0.08em]" style={{ color: C.faint }}>
                {summary?.dirtyFiles ?? 0} file
              </div>
            </div>
            <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2.5 border-b px-0 py-2" style={{ borderColor: C.lineSoft }}>
              <div className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.dim }}>avanti</div>
              <div key={summary?.ahead ?? 0} className="hx-change text-[14px] font-bold tabular-nums" style={{ color: (summary?.ahead ?? 0) > 0 ? C.warn : C.ok }}>
                {summary?.ahead ?? 0}
              </div>
              <div className="text-right text-[9px] uppercase tracking-[0.08em]" style={{ color: C.faint }}>
                da pushare
              </div>
            </div>
            <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2.5 border-b px-0 py-2" style={{ borderColor: C.lineSoft }}>
              <div className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.dim }}>dietro</div>
              <div key={summary?.behind ?? 0} className="hx-change text-[14px] font-bold tabular-nums" style={{ color: (summary?.behind ?? 0) > 0 ? C.info : C.ok }}>
                {summary?.behind ?? 0}
              </div>
              <div className="text-right text-[9px] uppercase tracking-[0.08em]" style={{ color: C.faint }}>
                da pullare
              </div>
            </div>
            <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2.5 border-b px-0 py-2" style={{ borderColor: C.lineSoft }}>
              <div className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.dim }}>env</div>
              <div key={summary?.envMissing ?? 0} className="hx-change text-[14px] font-bold tabular-nums" style={{ color: (summary?.envMissing ?? 0) > 0 ? C.warn : C.ok }}>
                {summary?.envMissing ?? 0}
              </div>
              <div className="text-right text-[9px] uppercase tracking-[0.08em]" style={{ color: C.faint }}>
                {summary?.missing ?? 0} path · {summary?.detached ?? 0} det
              </div>
            </div>
            <div className="grid grid-cols-[78px_1fr_auto] items-center gap-2.5 border-b px-0 py-2" style={{ borderColor: C.lineSoft }}>
              <div className="text-[9px] uppercase tracking-[0.16em]" style={{ color: C.dim }}>marker</div>
              <div key={summary?.todos ?? 0} className="hx-change text-[14px] font-bold tabular-nums" style={{ color: C.ink }}>
                {summary?.todos ?? 0}
              </div>
              <div className="text-right text-[9px] uppercase tracking-[0.08em]" style={{ color: C.faint }}>
                {summary?.fixmes ?? 0} fixme
              </div>
            </div>
          </aside>
        </section>

        <section className="hx-section mt-4">
          <PanelHeader
            title="filtro mappa"
            count={`${filtered.length}/${targets.length}`}
            action={
              activeFilter ? (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setRiskFilter("all");
                  }}
                  className="text-[9px] uppercase tracking-[0.14em] underline-offset-2 hover:underline"
                  style={{ color: C.dim }}
                >
                  azzera filtri
                </button>
              ) : null
            }
          />
          <div className="space-y-3 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[9px] uppercase tracking-[0.18em]" style={{ color: C.faint }}>
                cerca
              </span>
              <input
                ref={searchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="workspace, path, branch, stack, flag…"
                className="hx-input min-w-[220px] flex-1 px-2.5 py-1.5 text-[11px]"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {riskFilters.map((entry) => {
                const selected = riskFilter === entry.id;
                const tone = entry.id === "all" ? C.ink : riskColor(entry.id);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => setRiskFilter(entry.id)}
                    className="hx-btn px-2.5 py-1 text-[9px] uppercase tracking-[0.14em]"
                    style={
                      selected
                        ? { borderColor: tone, color: tone, background: "rgba(255,189,69,.1)" }
                        : undefined
                    }
                  >
                    {entry.label} {riskCounts[entry.id]}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className="hx-section mt-4">
          <PanelHeader
            title="mappa workspace"
            count={activeFilter ? `${filtered.length} filtrati` : `${targets.length} siti`}
            action={
              <span className="text-[9px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>
                {summary ? `warn ${summary.warn} · err ${summary.error} · info ${summary.info} · ok ${summary.clean}` : ""}
              </span>
            }
          />

          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b px-0 py-2"
            style={{ borderColor: C.lineSoft }}
          >
            <div className="min-w-0 text-[10px] uppercase tracking-[0.12em]" style={{ color: problemCount > 0 ? C.warn : C.ok }}>
              {problemCount > 0 ? `${problemCount} problemi rilevati` : "nessun problema rilevato"}
              <span className="ml-2 normal-case tracking-normal" style={{ color: C.faint }}>
                un tasto: Cloudroom sistema tutto
              </span>
            </div>
            <TermButton
              onClick={() => void solveAll()}
              disabled={solvingAll || scanning || loading || cleaning || problemCount === 0}
              title="Pulisce i workspace mancanti e apre un thread Cloudroom che risolve tutti i problemi"
            >
              {solvingAll ? "Risolvo tutti…" : problemCount > 0 ? `Risolvi tutti (${problemCount})` : "Risolvi tutti"}
            </TermButton>
          </div>

          <div
            className="relative flex h-[150px] items-center gap-4 overflow-hidden border-b px-0"
            style={{ borderColor: C.lineSoft }}
          >
            <div className="hx-grid-bg absolute inset-0 opacity-60" aria-hidden="true" />
            {scanning || loading ? (
              <div
                className="hx-scanline"
                data-active="true"
                style={{ animationDuration: "1.1s" }}
                aria-hidden="true"
              />
            ) : (
              <div className="hx-scanline" data-active="false" aria-hidden="true" />
            )}
            <div className="relative z-10 shrink-0" aria-hidden="true">
              <div className={`hx-reticle ${isLocked ? "locked" : ""}`} style={{ width: 112, height: 112 }}>
                <div className="ring" />
                <div className="center" />
                <span className="mark a" />
                <span className="mark b" />
                <span className="mark c" />
                <span className="mark d" />
              </div>
            </div>
            <div className="relative z-10 min-w-0 flex-1">
              <div className="text-[9px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>
                <span style={{ color: lockedTarget ? C.accent : C.faint }}>◇</span>{" "}
                {scanning || loading ? "target lock · scansione" : lockedTarget ? (isLocked ? "target lock · manuale" : "target lock · auto") : "in attesa"}
              </div>
              <div className="mt-1 truncate text-[14px] font-bold uppercase tracking-[0.08em]" style={{ color: C.ink }}>
                {lockedTarget ? lockedTarget.label : "nessun target"}
              </div>
              <div className="mt-1 text-[9px]" style={{ color: C.dim }}>
                {filtered.length} visibili · {summary?.targets ?? 0} totali · scan {snapshot ? `${snapshot.scanMs}ms` : "—"}
                {snapshot?.cached ? " · cache" : ""}
              </div>
              <div className="mt-1 text-[9px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>
                sweep 1.1s · read-only · {scanning ? "scan in corso" : isLocked ? "lock attivo" : "idle"}
              </div>
            </div>
            {lockedTarget ? (
              <div className="relative z-10 hidden shrink-0 text-right text-[9px] uppercase tracking-[0.12em] sm:block" style={{ color: riskColor(lockedTarget.risk) }}>
                {riskLabel(lockedTarget.risk)}
                <br />
                <span style={{ color: C.faint }}>{lockedTarget.filesScanned} file</span>
              </div>
            ) : null}
          </div>

          {loading ? (
            <div className="py-3">
              <LoadLine label="scansiono i workspace locali…" />
            </div>
          ) : targets.length === 0 ? (
            <EmptyState
              title="NESSUN SEGNALE"
              message="Nessun repository o workspace configurato in Cloudroom."
              command="room-cli recon scan"
              action={
                <TermButton onClick={() => void load(true)} disabled={scanning || loading || cleaning}>
                  Scansiona
                </TermButton>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              title="NESSUN MATCH"
              message="Nessun workspace corrisponde ai filtri attivi."
              action={
                <TermButton
                  onClick={() => {
                    setQuery("");
                    setRiskFilter("all");
                  }}
                >
                  Azzera filtri
                </TermButton>
              }
            />
          ) : (
            <div>
              {filtered.map((target) => (
                <TargetRow
                  key={target.id}
                  target={target}
                  selected={target.id === selectedId}
                  onSelect={() => {
                    setSelectedId((current) => (current === target.id ? null : target.id));
                    setDiff(null);
                  }}
                  actionBusy={actionBusy}
                  onAction={runGitAction}
                  onSolve={solveTarget}
                  onShowDiff={(item, file) => void showDiff(item, file)}
                  onCloseDiff={() => setDiff(null)}
                  diff={diff}
                />
              ))}
            </div>
          )}
        </section>

        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 text-[9px] uppercase tracking-[0.16em]" style={{ color: C.faint }}>
          <span>scan read-only · decisioni git esplicite · cache 60s</span>
          <span>
            {snapshot
              ? `ultima scansione ${formatStamp(snapshot.at)}${snapshot.cached ? " · da cache" : ""}`
              : "nessuna scansione"}
            {" · "}r scan · / cerca · esc · ? help
          </span>
        </footer>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "recon",
    title: "Recon",
    icon: "Target",
    path: "recon",
    component: ReconPage,
  });
});
