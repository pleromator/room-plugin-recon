# Recon

Ricognizione locale di repository e workspace Cloudroom. Mostra la mappa operativa: branch, modifiche non committate, commit da pushare/pullare, ultimo commit, stack, chiavi `.env` mancanti e marker TODO/FIXME.

La scansione è read-only. Dal pannello puoi prendere decisioni sul workspace selezionato: vedere l'elenco dei file sporchi e il loro diff, poi **commit**, **stash**, **scarta**, **push** o **pull** direttamente dall'interfaccia. Il comando/azione **Pulisci mancanti** archivia i thread e rimuove gli ambienti dei workspace mancanti.

- **Icona:** `Target`
- **Pannello:** `recon`
- **CLI:** `room-cli recon`
- **Tema:** terminale Ambra CRT, scanline CRT · UI kit condiviso (`shared/ui.tsx`)
- **Decisioni git:** pannello azioni per workspace (dettagli sotto)

## Cosa scansiona

- Sorgenti dei progetti Cloudroom (`projects.list`)
- Ambienti/workspace locali (`environments.list`), deduplicati per path
- Solo directory esistenti sul computer dove gira il server Cloudroom
- Nessuna modifica ai file durante la scansione; `git status` e `git log` in sola lettura

Per ogni workspace: branch/upstream/ahead/behind, file sporchi e untracked (con elenco e stato), ultimo commit, stack e package manager rilevati, confronto chiavi `.env` vs `.env.example` (solo nomi chiave), conteggio TODO/FIXME con scansione mirata e limitata.

- Cache: **60s**
- Cap workspace: **60**
- Scansione marker: massimo 220 file, profondità 4, skip `node_modules`, `.git`, `dist`, build e ambienti virtuali

## Pannello

- Contatori: workspace, sporchi, avanti, dietro, env mancanti/path mancanti, marker
- Ricerca e filtro per rischio (`error`, `warn`, `info`, `clean`)
- Riga workspace con branch, sync, commit, stack, chip segnali e chiavi env mancanti
- Clic sulla riga: si espande il pannello **decisioni git**
- Copia report e download `.map`
- **Pulisci mancanti**: archivia i thread collegati e rimuove gli ambienti dei workspace con path mancante; si abilita solo se ci sono ambienti mancanti

## Decisioni git

Cliccando un workspace git si apre il pannello decisioni:

- **Risolvi tu**: apre un thread Cloudroom sul progetto del workspace, passando path, branch, ahead/behind, file sporchi e flag; l'agente diagnostica e sistema il workspace (utile anche per falsi positivi come `core.filemode` su Windows)
- **Risolvi tutti**: tasto globale nella mappa workspace; pulisce automaticamente i workspace mancanti e apre un solo thread Cloudroom con tutti i problemi rilevati (path mancanti, git, env) da risolvere
- **Elenco modifiche**: stato (`M`, `A`, `D`, `R`, `??`), path e pulsante `diff` per file; `diff completo` per l'intero workspace
- **Commit tutto**: campo messaggio (Invio o pulsante) → `git add -A && git commit -m ...`
- **Stash**: `git stash push --include-untracked` (recuperabile con `git stash pop`)
- **Scarta…**: chiede conferma, poi `git restore --staged --worktree -- .` e `git clean -fd`; irreversibile, elimina anche gli untracked (non gli ignored)
- **Push** (se ci sono commit avanti o upstream sparito) e **Pull** (se ci sono commit dietro, solo `--ff-only`)

Dopo ogni azione la cache viene invalidata, la mappa si aggiorna e l'esito compare nel banner in alto.

## Pulizia mancanti

Il tasto **Pulisci mancanti** (o `room-cli recon clean`) elimina i riferimenti orfani:

1. per ogni workspace mancante di tipo ambiente, archivia i thread ancora collegati;
2. rimuove l'ambiente Cloudroom;
3. riesegue la scansione e aggiorna la mappa.

Le sorgenti progetto mancanti vengono ignorate e segnalate. I thread vengono archiviati, non cancellati: la cronologia resta recuperabile. Se un ambiente ha ancora thread live dopo l'archiviazione, il pulsante riprova e poi segnala l'errore.

## CLI

```bash
room-cli recon status [--json]   # usa cache 60s
room-cli recon scan [--json]     # forza nuova scansione
room-cli recon clean [--json]    # archivia thread e rimuove ambienti mancanti
```

## Sviluppo

```bash
npx tsc --noEmit
npm test
```

Installazione sul PC da `~/room-plugin-recon` con `~/.local/bin/room-cli plugin install . --yes`; reload con `~/.local/bin/room-cli plugin reload recon`. Dopo modifiche UI/icona, ricaricare la finestra di Cloudroom.
