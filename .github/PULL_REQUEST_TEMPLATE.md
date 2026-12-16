## Riepilogo

Descrivi chiaramente cosa cambia e perché.

## Checklist di Verifica & Sicurezza

- [ ] `npm run typecheck` e `npm run build:all` passano senza errori (`0` file `.map` in `dist/`)
- [ ] `cargo test` passa integralmente
- [ ] Nessun segreto, API key, file `.db*`, `.seb`, `.consegna`, `.env*` o percorso locale personale committato
- [ ] Nessuna modifica a `"identifier": "com.safegrade.app"` in `src-tauri/tauri.conf.json`
- [ ] Compatibilità verificata su macOS, Windows e Linux (`src-tauri/src/platform.rs`)
- [ ] Invarianti di sicurezza in `THREAT-MODEL.md` preservati (e aggiornati se applicabile)
