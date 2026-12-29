# Recon — panoramica

Recon è la mappa di ricognizione locale: legge repository e workspace configurati in Cloudroom e produce un audit leggibile senza toccare nulla.

## Architettura

- `shared/format.ts`: tipi, parsing `git status --porcelain`, parsing `.env`, rilevamento stack, scoring del rischio, riepilogo e report.
- `shared/scan.ts`: scansione filesystem/git read-only per target, conteggio marker limitato, invocazione `git` con timeout e concorrenza controllata.
- `shared/cleanup.ts`: pulizia esplicita dei target mancanti — archivia i thread collegati all'ambiente e rimuove l'ambiente, con retry su `409 live threads`.
- `shared/git-actions.ts`: decisioni git per workspace — commit, stash, scarta, push, pull e diff (testo o file untracked).
- `server.ts`: raccolta progetti/ambienti, deduplicazione per path, cache TTL, RPC e CLI.
- `app.tsx`: pannello terminale Ambra CRT con metriche, filtri, righe workspace, pannello decisioni git (elenco modifiche, diff, commit/stash/scarta/push/pull) e tasto Pulisci mancanti.
- `shared/ui.tsx`: Hacker UI Kit condiviso — palette Ambra CRT, header, bottoni, card, pannelli, chip e banner.
- `test/recon.test.ts`: test unitari, pulizia mancanti e integrazione su repository git temporaneo.

## Segnali

- `error`: path mancante o errore di scansione
- `warn`: modifiche locali, commit da pushare, HEAD staccato, upstream sparito, chiavi `.env` mancanti
- `info`: commit da pullare, TODO/FIXME, workspace non git

## Pulizia mancanti

- `recon_cleanup_missing({})` → `{ at, removedEnvironments, archivedThreads, skippedProjectSources, failed }`
- Per ogni target `environment` con `exists: false`: `environments.archiveThreads({ environmentId })`, poi `environments.delete({ environmentId })` con retry su `409 live threads`.
- I target `project-source` mancanti non vengono rimossi (solo conteggiati in `skippedProjectSources`).
- Dopo la pulizia la cache viene invalidata e la scansione rieseguita.
- CLI equivalente: `room-cli recon clean [--json]`; tasto UI: **Pulisci mancanti**.

## Decisioni git

- Clic sul workspace git selezionato → pannello decisioni con elenco `changes` (path, stato, staged/untracked), diff per file e diff completo.
- `solve`: `threads.spawn` nel progetto del workspace con prompt costruito da path, branch, ahead/behind, ultimo commit, file sporchi, chiavi env mancanti e flag; il thread Cloudroom diagnostica e risolve. UI: tasto **Risolvi tu**.
- `solve_all`: pulizia automatica dei workspace mancanti (`cleanupMissingEnvironments`) e un solo `threads.spawn` con tutti i target problematici. UI: tasto globale **Risolvi tutti (N)** nella mappa workspace.
- `commit`: `git add -A && git commit -m <messaggio>` (messaggio obbligatorio, max 400 caratteri).
- `stash`: `git stash push --include-untracked -m "recon <timestamp>"`.
- `discard`: conferma in UI, poi `git restore --staged --worktree -- .` + `git clean -fd` (gli ignored restano; irreversibile).
- `push`: `git push` o `git push -u origin <branch>` se manca l'upstream.
- `pull`: `git pull --ff-only`.
- Ogni azione invalida la cache, riscansiona e restituisce lo snapshot aggiornato con esito e messaggio.

## RPC

- `recon_get({ force? })` → snapshot (cache 60s)
- `recon_scan` → forza una nuova scansione
- `recon_cleanup_missing({})` → pulizia ambienti mancanti
- `recon_git_action({ targetId, action, message? })` → `{ ok, action, message, snapshot }`
- `recon_solve({ targetId })` → `{ ok, threadId, message }`
- `recon_solve_all({})` → `{ ok, threadId, message }`
- `recon_diff({ targetId, file? })` → `{ text, truncated, binary }`

## Dati

Nessuno storage persistente: ogni snapshot resta in memoria con cache breve. La scansione non fa chiamate di rete né consuma Cloud Credits; la pulizia usa solo l'SDK locale di Cloudroom.
