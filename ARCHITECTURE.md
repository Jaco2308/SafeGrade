# SafeGrade — Architettura Tecnica (`v0.4.2`)

Questo documento fotografa l’architettura **effettivamente implementata** nel repository SafeGrade (architettura AI multi-provider con Portachiavi OS, **9 linguaggi di programmazione** incluso **C POSIX / Processi** con compilatore 100% client-side WebAssembly e terminale CLI interattivo real-time universale, Mini-Inspector sandboxed stile Chrome DevTools, immagini raster + codice-immagine Canvas, varianti equivalenti per studente, anti-copia totale, tunnel HTTPS multi-provider con failover automatico, heartbeat live + scadenza automatica + avvio diretto `sebs://` con QR Code, build cross-platform macOS Universal / Windows x64 / Linux x64, auto-updater firmato Ed25519 e attestazioni SLSA). Per le regole operative e i comandi quotidiani vedi [AGENTS.md](./AGENTS.md); per l’analisi di sicurezza vedi [THREAT-MODEL.md](./THREAT-MODEL.md).

---

## 1. Vista d’insieme (Due superfici rigorosamente separate)

```mermaid
flowchart TB
    subgraph TeacherPC["PC Docente (macOS Universal, Windows x64 o Linux x64) — App Tauri v2"]
        UI["UI Docente React 19 + CodeMirror 6\n(dist/admin — Tauri WebView)"]
        IPC["Tauri IPC Commands\n(src-tauri/src/commands.rs)"]
        DB[("SQLite locale WAL\nsafegrade.db")]
        Platform["Modulo Cross-Platform\n(src-tauri/src/platform.rs)"]
        AI["Router Multi-AI (src-tauri/src/ai/)\nAPI Cloud (Keychain) · Ollama on-demand · OpenAI-compat · CLI sandboxed"]
        Axum["Server HTTP Studente Axum\n(src-tauri/src/server/)\nAsset embedded: dist/exam"]
        CF["cloudflared Quick Tunnel\n(opzionale — HTTPS http2)"]

        UI <-->|"IPC tipizzato (solo locale)"| IPC
        IPC <--> DB
        IPC --> AI
        IPC --> Axum
        IPC --> CF
        Platform -.->|"env_clear + CREATE_NO_WINDOW"| AI
        Platform -.->|"env_clear + CREATE_NO_WINDOW"| CF
    end

    subgraph Classroom["PC Laboratorio Studenti (Windows + Safe Exam Browser 3.x)"]
        SEB["Safe Exam Browser 3.x\n(.seb + ConfigKeyHash)"]
        Offline["Paracadute Offline\n(.consegna v2 HMAC-SHA256)"]
    end

    CF <-->|"HTTPS (porta 443) o LAN diretta"| SEB
    Axum <--> CF
    SEB -.->|"se rete assente"| Offline
    Offline -.->|"import docente"| IPC
```

**Principio architetturale chiave (Invariante `G1`):**
Il server HTTP Axum esposto agli studenti (`src-tauri/src/server/`) **non espone alcun endpoint amministrativo** né credenziali. Tutto ciò che riguarda gestione classi, editor verifiche, configurazione sessioni, correzioni ed export passa **esclusivamente via Tauri IPC** locale.

---

## 2. Persistenza SQLite (`src-tauri/src/db/`)

- **Percorso DB live:**
  - macOS: `~/Library/Application Support/com.safegrade.app/safegrade.db`
  - Windows: `%APPDATA%\com.safegrade.app\safegrade.db`
  - Linux: `~/.local/share/com.safegrade.app/safegrade.db`
- **Concorrenza e integrità (`db/mod.rs`):**
  - `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`.
  - Connessione wrappata in `Arc<Mutex<Connection>>` eseguita dentro `tokio::task::spawn_blocking` (testato con 30 studenti concorrenti senza `SQLITE_BUSY`).
  - Permessi Unix `0700` sulla cartella dati e `0600` sul file `.db`.
  - Migrazione automatica all’avvio: eventuali `sessions.seb_quit_password` legacy in chiaro vengono convertite in `"sha256:<64-hex>"`.
- **Tabelle principali (`db/schema.sql`):**
  - `classes`, `students` (con `pin_code` 4 cifre).
  - `exams`, `questions` (`closed` / `open` / `code` su 9 linguaggi inclusi `c` e `c_posix`, `lock_sections`, `render_prompt_code_as_image`, `variant_group_id`, `variant_label`, flag `allow_code_run`, `code_setup_script`, `sample_stdin`, criteri rubrica JSON, soluzione di riferimento, `grading_grid_json`), `exam_assets` (immagini raster PNG/JPEG/WebP validate per magic bytes `I28`).
  - `sessions` (include `exam_snapshot_json` immutabile così le modifiche future a una verifica non alterano mai le sessioni già svolte, `session_token`, `hmac_secret`, `seb_quit_password` hashata, `seb_config_key`, `network_mode`, `tunnel_provider`, `allowed_run_languages_json`, `auto_close_on_expiry`, `seb_kiosk_mode`, flag sicurezza) e `session_assets` (copia snapshot delle immagini della verifica).
  - `submissions` (stati: `not_started`, `in_progress`, `submitted`, `late`, `offline_imported`, `force_submitted`; `question_order_json` con varianti assegnate in modo bilanciato per-studente, `theory_locked_at` per sezioni sequenziali opzionali `I29`, risposte JSON, log eventi client inclusi `sleep_resume`, `copy_blocked`, `section_locked`, `closed_points`, `open_code_points`, `final_points`, `final_grade_tenths`, `grading_status`).
  - `question_grades` (`points_awarded`, `criteria_breakdown_json`, `comment`, `graded_by`: `auto` | `ollama` | `antigravity` | `ai` | `teacher`, `graded_by_detail` con ID provider).
  - `settings` (chiave-valore con default: `ai_provider = 'auto'`, modelli per tutti i provider, `onboarding_completed = '0'` su DB nuovi / `'1'` automatico su DB esistenti, `tunnel_provider = 'auto'`, `cloudflared_protocol = 'http2'`, `server_port = '3847'`, `backup_to_documents = '0'` per mantenere i backup JSON automatici nella sola cartella locale `app_data_dir/backups/consegne/`, `theme = 'system'`). Le chiavi API AI **non** sono in SQLite ma nel Portachiavi OS (`secrets.rs`); la password uscita SEB in chiaro **non** viene mai salvata né in SQLite né nel Portachiavi OS (esiste solo in RAM mentre la sessione è live, `I32`).

---

## 3. Flussi Core End-to-End

### 3.1 Creazione, Importazione e Generazione AI Multi-Provider (`importer.rs`, `secrets.rs`, `ai/`, `ai_author.rs`, `agy.rs`)
1. **Import deterministico nativo:** `importer.rs` legge `.docx` (ZIP con limite 20 MB, cap 10 MB per XML interno, anti-XXE), `.pdf` (`pdf-extract` protetto da `catch_unwind`, cap 200.000 caratteri) e `.md`/`.txt`.
2. **Router AI unificato (`src-tauri/src/ai/`):** tutte le operazioni AI (generazione verifiche, parsing documenti assistito, correzione compiti) passano da `ai::call_structured_json`, che risolve `auto` sul primo provider pronto oppure usa quello scelto dal docente:
   - **API Cloud HTTPS (`ai/http_providers.rs` + `ai/net_guard.rs` + `secrets.rs`):** Google Gemini API (`x-goog-api-key`, normalizzazione schema `prepare_gemini_schema`, Google Search grounding nativo solo in authoring), OpenAI API (`prepare_openai_strict_schema` con strip `minItems`/`maxItems` + Responses API `web_search_preview` solo in authoring), Anthropic Claude API (`tool_use` `emit_safegrade_json` + `web_search_20250305` solo in authoring), e **OpenAI-Compatibile** con preset per **Colibrì (`coli`)**, **LM Studio**, **`llama.cpp`**, **OpenRouter** (plugin `web` solo in authoring), **Groq**, **Mistral**, **DeepSeek** e URL personalizzato. Chiavi custodite nel Portachiavi OS (`keyring` v3, `I24`), protezione anti-SSRF / no-redirect / cap 8 MB (`I26`).
   - **Ollama locale on-demand (`ai_author.rs` + `ai/ollama_setup.rs`):** `ensure_ollama_running` avvia `ollama serve` su `127.0.0.1` solo quando richiesto e lo spegne all’uscita (`0 MB` RAM in standby). Configurazione **1-clic** (`setup_ollama_profile`) per `gemma4:e4b` (leggero 8 GB) o `gemma4:12b` (bilanciato 16+ GB) usando il `Modelfile.safegrade-docente` incorporato nel binario.
   - **CLI locali sandboxed (`agy.rs` + `ai/cli_providers.rs`):** `agy` (Antigravity, streaming singolo turno senza `--json-schema` bloccante, deny-list completa tool 1.5.x), `claude` (`--bare`), `codex` (`--sandbox read-only`), `gemini` (`--policy`), sempre in directory temporanea `0700` effimera con `env_clear()` e prompt su `stdin` (`I13`, `I25`). In correzione compiti e import documenti tutti i tool restano sempre bloccati; nella sola generazione verifiche (`generate_exam_with_ai`, prompt docente `P5`) è supportata la ricerca web in sola lettura (`allow_web_search`) con hard-deny su shell, file, browser e MCP. Hermes CLI escluso per scelta di progetto.
3. **Ciclo di vita Ollama on-demand:**
   - All’apertura di SafeGrade o in `check_environment_status`, Ollama **non viene avviato**: se non risponde su loopback ma il binario esiste, `list_installed_ollama_models_from_disk()` legge direttamente `~/.ollama/models/manifests-v2/...` e `manifests/...` (`0 MB` RAM).
   - Alla chiusura dell’app (`RunEvent::Exit` in `lib.rs`) o su comando `unload_ollama_models`, `stop_managed_ollama()` termina il processo `ollama serve` gestito da SafeGrade.

### 3.2 Sessione Live, SEB 3.x, Tunnel Multi-Provider, Heartbeat & Paracadute `.consegna` v2 (`server/`, `seb.rs`, `tunnel.rs`, `secrets.rs`, `backup.rs`, `assets.rs`)
1. `start_session` crea lo snapshot immutabile della verifica (copiando `exam_assets` → `session_assets`), genera `session_token` e `hmac_secret` CSPRNG, salva solo `"sha256:<hex>"` in SQLite (`I6`) mantenendo la password SEB in chiaro **solo in RAM** (`ActiveServerHandle`) finché la sessione è live — mai su disco/SQLite/Portachiavi OS, azzerata subito a chiusura, scadenza o uscita (`I32`) — avvia Axum e, se `network_mode == "tunnel"`, orchestra il **failover automatico HTTPS (`I31`)** su `Cloudflare (cloudflared bundled porta 443) → Tunnelmole (client nativo Rust WSS porta 8083) → localhost.run (OpenSSH di sistema hardened porta 22 con chiavi host pinnate)`, validando ogni provider con probe pubblico `/api/exam/<token>/health` (`200 OK` + JSON `{"ok":true}`, UA SEB) prima di aprire la sessione.
2. `generate_seb_file` genera il `.seb` XML plist con `clipboardPolicy=1`, `disableSessionChangeLockScreen=true`, modalità kiosk Windows configurabile (`create_new_desktop` / `kill_explorer`) e `seb_config_key` (SHA-256 JSON canonico). In aggiunta al download `.seb` lato docente, il server espone `/exam/{token}/join` (avvio diretto **`sebs://` / `seb://`** senza download file locale, abbinato al QR Code SVG offline nel pannello docente) e `/exam/{token}/start.seb` che rispondono `410 Gone` non appena la sessione scade o viene chiusa (`I30`).
3. Gli studenti accedono in SEB → `ExamApp` (`dist/exam` embedded in Axum) offre tema (`Sistema/Scuro/Chiaro`), zoom (`90%–150%`), anti-copia totale (blocco Ctrl+C/V/X, selezione e menu contestuale + eventi `copy_blocked`), Screen Wake Lock API, `auth_token` solo in `sessionStorage` + cookie `HttpOnly; SameSite=Strict` (`sg_student_tok`) per caricare immagini autenticate su `GET /exam/{token}/assets/{id}` (`I28`), e opzionalmente **codice-immagine Canvas** (`CodeBlockCanvas`) nei testi teorici.
4. All’autenticazione (`POST /auth`), ogni slot multi-variante assegna in modo casuale bilanciato la variante meno distribuita in aula (`question_order_json`), garantendo pari `max_points` per tutti gli studenti. Se `lock_sections` è attivo (spento di default), `POST /lock-theory` sigilla la teoria lato server (`I29`).
5. **Heartbeat & scadenza automatica:** ogni 8s lo studente invia `POST /heartbeat` (rilevando anche salti orologio `>20s` da sospensione OS come `sleep_resume`); il watcher lato server ogni 10s aggiorna gli stati `Online / In pausa / Disconnesso` e, a `max(ends_at + extra_minutes) + 60s`, esegue `force_submit_all`, chiude la sessione e arresta Axum + `cloudflared` (`I30`).
6. **Offline fallback sigillato (`I10`, `I30`):** se la rete cade, lo studente scarica `.consegna` v2 firmato HMAC-SHA256 e `ExamApp` entra in schermata `offline_locked` persistita (sbloccabile solo con *Riapri prova* dal docente). L’import docente verifica l’HMAC in tempo costante e revoca atomicamente `auth_token = ''`.

### 3.3 Correzione e Export (`grading.rs`, `antigravity.rs`, `docx_export.rs`, `excel.rs`)
- **Domande chiuse (`closed`):** corrette automaticamente all’atto della consegna/import con regola rigorosa **tutto-o-niente**; i punteggi delle chiuse non sono modificabili a mano.
- **Domande aperte e codice (`open`, `code`):**
  - Valutazione manuale per singolo criterio della griglia o batch AI (`run_agy_grading` / `run_ollama_grading`) con nonce anti-prompt-injection (`<student_answer nonce="...">`) e clamping rigoroso su `[0, criterion.max_points]` e `[0, question.max_points]`.
  - Round-trip cartella offline (`export_antigravity_bundle` / `import_antigravity_grades`) che protegge le consegne già `reviewed`.
- **Calcolo voto `1–10`:** proporzionale rispetto alla soglia di sufficienza (`pass_threshold_pct`, default `60%` = `6.0`) e arrotondato al passo `grade_rounding` (default `0.25`).
- **Export & Stampa PIN (`docx_export.rs`, `excel.rs`, `pin_export.rs`):** `.docx` (compito singolo / classe / verifica / elenco o bigliettini PIN), `.md` (con fence dinamici sicuri), `.xlsx` (celle testuali sempre via `write_string`), `Schede_Feedback.html` (escape HTML completo + CSP) e foglio stampa PIN A4 in HTML zero-script CSP aperto nel browser OS via `tauri-plugin-opener` (con pulizia file temporanei all’avvio).

### 3.4 Compilatore/Runner 100% Client-Side & Mini-Inspector (`runtimes.rs`, `frontend/src/shared/runner/`)
- **Zero codice studente eseguito sul PC docente:** tutti i **9 linguaggi** (`html_css`, `javascript`, `python`, `sql`, `php`, `c`, `cpp`, `java`, `c_posix`) girano interamente nel browser dello studente (in SEB 3.x) o nella WebView docente (in `ExamEditor` / `GradingView` tramite IPC binario `read_runtime_asset`).
- **Isolamento (`I20`, `I33`):**
  - `html_css` e anteprima HTML di `php`: `<iframe sandbox="allow-scripts">` (origine opaca `"null"`, mai `allow-same-origin`) caricato da un host anteprima dedicato (`PREVIEW_HOST_HTML` servito su `/exam-assets/preview-host.html` da Axum e `sgpreview://localhost/host.html` tramite `register_uri_scheme_protocol` in Tauri) con CSP propria `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';`, così gli script inline studente e il Mini-Inspector girano senza indebolire la CSP di `exam.html` (`script-src 'self'`) né di `tauri.conf.json`. In `GradingView` parte con `sandbox=""` (JS disabilitato di default) + opt-in esplicito per singola consegna.
  - **Mini-Inspector stile Chrome DevTools (`DomInspectorPanel.tsx`, `inspectorTypes.ts`, `htmlCssRunner.ts`):** attivo automaticamente nelle anteprime HTML/CSS e PHP con script abilitati; comunica col parent esclusivamente via `postMessage` validato (`origin === "null"`, `event.source`, `runId` CSPRNG, cap 350 nodi / profondità 14, filtro anti-prototype-pollution, rendering 100% JSX e regex colori swatch). Offre picker **Ispeziona** con overlay Box Model multi-livello + HUD dimensioni, **Bordi blocchi**, pannello **Elements / Styles / Computed** con Box Model concentrico, espansione risultati fullscreen (`Esc`) e preset viewport **100% · Tablet (768px) · Mobile (390px)**.
  - `javascript` (QuickJS-WASM), `sql`/`php` (PHP 8.3 Asyncify + `WP_MySQL_On_SQLite` con `mysqli`, `PDO("mysql:...")`, prepared statements e form GET/POST interattivi), `python` (Pyodide 0.29.5 + `sqlite3`), `c`/`cpp` (Clang + LLD + WASI con `stdout` unbuffered `_IONBF` via `__attribute__((constructor))` e `-fno-exceptions` su C++), `java` (OpenJDK `javac` + TeaVM WasmGC su runtime CSP-safe senza `eval`, con `Scanner` e `System.in` streaming line-by-line via `javaStreamingIo.ts`): Web Worker ES dedicati serviti con CSP ermetica `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none';` e header Cross-Origin Isolation (`COOP: same-origin`, `COEP: credentialless`, `CORP: same-origin`), che abilitano il **terminale CLI interattivo real-time universale** (Tier 1 `SharedArrayBuffer` + `Atomics.wait` su HTTPS SEB/Localhost; Tier 2 replay interattivo con cache binari WASM C/C++/Java nella WebView Tauri docente e su HTTP LAN; streaming `stdout`/`stderr` live anche senza `\n`, prompt inline `>`, timer CPU messo in pausa durante l’attesa input e zero campi `Input` pre-esecuzione).
  - **`c_posix` — C POSIX / Processi (`linuxPosixWorker.ts`, `I33`):** 9º linguaggio esplicito per esercizi su `fork()`, `wait()`, `waitpid()`, `pipe()`, `getpid()`, `getppid()`, `kill()`/`signal()`, `pthread` e semafori. Gira in una micro-VM Linux i386 6.6 offline in WebAssembly (`v86` istanziato in memoria via `wasm_fn`, zero `eval`, `CONFIG_INET=n`/`CONFIG_PACKET=n`, nessuna scheda di rete né disco persistente) con protocollo a 3 UART hardware (`/dev/ttyS0` `chmod 600` per framing controllo con nonce CSPRNG, `/dev/ttyS1` per `stdin`/`stdout` live non-bloccante, `/dev/ttyS2` per `stderr`), compilazione TinyCC + musl, esecuzione come utente non privilegiato `nobody` tramite watchdog C `sg-exec` (`RLIMIT_NPROC=32`, `RLIMIT_AS=64MB`, `RLIMIT_FSIZE=1MB`, `RLIMIT_CPU=15s`, timeout parete `60s`) e reaper automatico processi orfani (`sg-reap`).
- **Distribuzione ibrida (`bundle.resources` + download opzionali SHA-256):**
  - 5 linguaggi integrati offline nel pacchetto (~11.5 MB Brotli pre-compressi in `src-tauri/resources/runtimes/`, scaricati in fase di build da `npm run fetch:runtimes`).
  - **3 pacchetti opzionali** (`clang` C/C++ ~20 MB, `java` ~4.5 MB, `c_posix` micro-VM Linux + musl + TinyCC ~8.3 MB costruito in modo riproducibile da `.github/workflows/build-posix-runtime.yml`) scaricabili con 1 clic da Impostazioni o da Sessione Live con verifica SHA-256 (`I22`).
  - Route Axum `GET /exam/{token}/runtimes/{pack}/{*file}` protetta da SEB ConfigKeyHash, check `allowed_run_languages` live e semaforo da 4 download pesanti concorrenti (`503 Retry-After: 3`) per evitare saturazione del tunnel Cloudflare.

### 3.5 Auto-Updater Ed25519 & Integrità Distribuzione (`I34`)
- `tauri-plugin-updater` + `tauri-plugin-process` verificano automaticamente all’avvio (e manualmente in *Impostazioni → Aggiornamenti automatici*) il manifest `latest.json` su `https://github.com/Jaco2308/SafeGrade/releases/latest/download/latest.json`; se è disponibile una versione più recente, `App.tsx` apre automaticamente un pop-up dedicato con download/verifica/riavvio diretto (restando completamente silenzioso se l’app è aggiornata o offline).
- Ogni pacchetto scaricato è verificato crittograficamente con la **chiave pubblica Ed25519** incorporata in `src-tauri/tauri.conf.json` (la chiave privata esiste solo nei GitHub Actions Secrets, mai nel repository).
- L’installazione e il riavvio sono **bloccati nella UI finché è attiva una Sessione Live**, impedendo riavvii accidentali durante una verifica in aula.

---

## 4. Strato Cross-Platform (`src-tauri/src/platform.rs`) & CI/CD

| Aspetto | macOS (`Universal arm64+x86_64`) | Windows (`x64`) | Linux (`x64`) |
|---|---|---|---|
| Home utente | `HOME` | `USERPROFILE` (fallback `HOMEDRIVE`+`HOMEPATH`) | `HOME` (`XDG_DATA_HOME`) |
| Portachiavi OS (`keyring` v3) | Apple Keychain (`apple-native`) | Windows Credential Manager (`windows-native`) | Secret Service D-Bus (`sync-secret-service` + `crypto-rust`, GNOME Keyring / KWallet) |
| Subprocess background | `env_clear()` + allowlist Unix | `env_clear()` + allowlist Windows + `CREATE_NO_WINDOW` (`0x08000000`) | `env_clear()` + allowlist Unix |
| Risoluzione binari (`cloudflared`, `ollama`, `agy`) | `cloudflared` **Universal fat sidecar** in `Contents/MacOS/cloudflared` (fallback `/opt/homebrew/bin`, `/usr/local/bin`, `PATH`) | `cloudflared.exe` **sidecar bundled** accanto a `SafeGrade.exe` (fallback `Program Files`, `WinGet\Links`, `PATH`) | `cloudflared` **sidecar bundled** accanto al binario (fallback `/usr/local/bin`, `/usr/bin`, `PATH`) |
| Separatore `PATH` | `:` (via `std::env::join_paths`) | `;` (via `std::env::join_paths`) | `:` (via `std::env::join_paths`) |
| Topbar UI | `titleBarStyle: "Overlay"`, `padding-inline-start: 5.5rem` (semafori) | Barra titolo nativa, `padding-inline-start: var(--space-lg)` (`data-platform="windows"`) | Barra titolo nativa, `padding-inline-start: var(--space-lg)` (`data-platform="linux"`) |
| Sleep inhibitor durante AI | `/usr/bin/caffeinate -i -m -w <pid>` | No-op sicuro | No-op sicuro |
| Installer prodotto da CI | `SafeGrade_<ver>_universal.dmg` (via `hdiutil`, `arm64+x86_64`) | `SafeGrade_<ver>_x64-setup.exe` (NSIS italiano, `installMode: currentUser`, no admin) | `SafeGrade_<ver>_amd64.AppImage` + `.deb` |

---

## 5. Build, Test e Pipeline Release (`.github/workflows/ci.yml`, `release.yml`)

- **Frontend:** due build Vite indipendenti (`vite.config.exam.ts` → `dist/exam`, `vite.config.admin.ts` → `dist/admin`), entrambe con `sourcemap: false` e asset font/JS 100% locali.
- **Test Rust:** `cargo test` esegue la suite completa (94 test su macOS/Linux, 93 su Windows dove `test_db_file_permissions_unix` è `#[cfg(unix)]`, più 2 smoke test live `#[ignore]`) che copre schema/migrazioni SQLite, concorrenza 30 studenti, sicurezza Axum/SEB/HMAC/runtime/asset routes, rate limiter NAT-aware e backoff progressivo PIN, tunnel multi-provider (`verify_public_health_url`, Tunnelmole forwarder/bounds e stripping `cf-connecting-ip`, `localhost.run` parser/SSH hardening, `CF-Connecting-IP`/`X-Forwarded-For` anti-spoofing `I4`/`I31`), gestione RAM-only e pulizia slot legacy password SEB (`I32`), heartbeat + auto-scadenza + `/join` `410 Gone`, revoca token su import `.consegna`, enforcement server-side sezioni sequenziali, header COOP/COEP/CORP, validazione magic bytes e pruning allegati orfani (`I28`), generazione AI multi-variante null-safe con criteri e assegnazione bilanciata varianti, normalizzazione schemi OpenAI/Gemini/Anthropic/Codex e lockdown tool CLI (`I13`, `I25`), stampa/export PIN HTML zero-script e `.docx` (`pin_export.rs`), manager pacchetti runtime incluso `c_posix` (`I33`), anti-XXE/ZIP-bomb `.docx`/`.pdf`, AI multi-provider / Portachiavi / anti-SSRF / prompt PII-free, anti-formula-injection Excel, `platform.rs`.
- **Release sincronizzata:** `./scripts/release.sh <X.Y.Z>` aggiorna versione in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, verifica localmente build + test, crea tag `v<X.Y.Z>`, fa push su `origin` (pubblica) e `private` (backup) e lancia `release.yml` su `main` (`workflow_dispatch` con `target=all`) → GitHub Actions compila e testa in parallelo su `macos-latest` (Universal), `windows-latest` e `ubuntu-22.04` e pubblica gli installer + `latest.json` firmato Ed25519 + `SHA256SUMS.txt` + **SLSA Build Provenance Attestations** nella GitHub Release.
