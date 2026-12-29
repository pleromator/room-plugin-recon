# Recon — panoramica

Recon è la mappa di ricognizione locale: legge repository e workspace configurati in Cloudroom e produce un audit leggibile senza toccare nulla.

## Architettura

- `shared/format.ts`: tipi, parsing `git status --porcelain`, parsing `.env`, rilevamento stack, scoring del rischio, riepilogo e report.
- `shared/scan.ts`: scansione filesystem/git read-only per target, conteggio marker limitato, invocazione `git` con timeout e concorrenza controllata.
- `shared/cleanup.ts`: pulizia esplicita dei target mancanti — archivia i thread collegati all'ambiente e rimuove l'ambiente, con retry su `409 live threads`.
- `server.ts`: raccolta progetti/ambienti, deduplicazione per path, cache TTL, RPC e CLI.
- `app.tsx`: pannello terminale Ambra CRT con metriche, filtri, righe workspace e tasto Pulisci mancanti.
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

## RPC

- `recon_get({ force? })` → snapshot (cache 60s)
- `recon_scan` → forza una nuova scansione
- `recon_cleanup_missing({})` → pulizia ambienti mancanti

## Dati

Nessuno storage persistente: ogni snapshot resta in memoria con cache breve. La scansione non fa chiamate di rete né consuma Cloud Credits; la pulizia usa solo l'SDK locale di Cloudroom.
