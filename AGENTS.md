# SafeGrade — Guida Operativa per Agenti AI e Sviluppatori (`AGENTS.md`)

> **Leggi questo file per primo in ogni nuova sessione.** Contiene l’intero contesto operativo, l’architettura reale, i vincoli inderogabili e i comandi verificati di **SafeGrade** (`v0.4.2`). Per i dettagli interni vedi [ARCHITECTURE.md](./ARCHITECTURE.md) e [THREAT-MODEL.md](./THREAT-MODEL.md).

---

## 1. Cos’è SafeGrade (stato reale implementato)

**SafeGrade** è un’applicazione desktop open-source (**GNU GPL v3.0**) cross-platform (**macOS Universal arm64+x86_64** + **Windows x64** + **Linux x64**) costruita con **Rust + Tauri v2 + React 19 / TypeScript + SQLite + Axum + CodeMirror 6**, usata da un docente di scuola secondaria per gestire l’intero ciclo delle verifiche in laboratorio:

1. **Classi e Studenti:** gestione classi, ricerca studenti, modifica nominativi (mantenendo invariato il PIN), conferma rimozione, import rapido elenco studenti (CSV / copia-incolla), generazione/rigenerazione **PIN personale a 4 cifre** (mascherati di default `••••` per protezione LIM con auto-hide 30s) e modale **Stampa PIN** (tutti in elenco, tutti singolarmente a bigliettini ritagliabili o 1/pagina, o selezione mirata) con foglio A4 nel browser (CSP zero-script) ed export Word `.docx`.
2. **Verifiche & Griglia di Valutazione:**
   - 3 tipi di domanda: **Chiusa** (`closed`, valutazione rigorosamente *tutto-o-niente*, mai punteggi parziali), **Aperta** (`open`, criteri parziali), **Codice** (`code`, **9 linguaggi** con editor **CodeMirror 6** e compilatore 100% client-side in sandbox WebAssembly/iframe: `html_css`, `javascript`, `python`, `sql`, `php`, `c`, `cpp`, `java`, `c_posix`).
   - **Compilatore 100% client-side + Terminale CLI real-time universale + Micro-VM C POSIX (zero codice studente sul PC docente):** HTML/CSS+JS (`iframe sandbox` su host preview opaco con CSP dedicata), QuickJS, Python 3.13 + `sqlite3` (Pyodide), PHP 8.3 + MySQL-compat (`mysqli`/`PDO("mysql:...")` via `WP_MySQL_On_SQLite` + form GET/POST), C/C++ (Clang + WASI con `stdout` unbuffered `_IONBF` e `-fno-exceptions` su C++ per `std::string`/`std::getline`), Java (`javac` + TeaVM WasmGC senza `eval`, con `Scanner` e `System.in` streaming line-by-line via `javaStreamingIo.ts`) e **C POSIX (Processi)** (`c_posix` — `fork()`, `wait()`, `pipe()`, `getpid()`, `pthread`, segnali in micro-VM Linux i386 offline `v86` + musl + TinyCC senza rete, protocollo 3-UART con controllo root-only + `nobody` + `RLIMIT_NPROC=32`/`RLIMIT_AS=64MB`, `I33`). Terminale CLI interattivo in tempo reale sia lato studente SEB (`SharedArrayBuffer` + `Atomics.wait` con header `COOP/COEP/CORP`) sia lato docente in Tauri WebView e su HTTP LAN (replay interattivo universale con cache binari WASM C/C++/Java, streaming seriale diretto per `c_posix`, streaming live `stdout`/`stderr` anche senza `\n`, prompt inline `>` con pausa timer CPU, nessun tab `Input` pre-esecuzione). 5 linguaggi inclusi offline in `src-tauri/resources/runtimes/` (~11.5 MB Brotli via `npm run fetch:runtimes`), 3 pacchetti opzionali (`clang`, `java`, `c_posix`) scaricabili in 1 clic con verifica SHA-256. Abilitazione per-linguaggio in griglia simmetrica 3×3 (pre-selezionata automaticamente sui linguaggi della verifica, modificabile anche live durante la prova) e pulsante **Esegui** anche in Correzione (con anteprima HTML/PHP a JS spento di default).
   - **Immagini nelle tracce, Codice-Immagine Canvas e Varianti Equivalenti:** upload/incolla/drag&drop immagini raster (**PNG, JPEG, WebP** max 2 MB, max 30/verifica, validazione magic bytes `I28`, zero SVG) con snapshot `session_assets` e rendering in `.docx` e `Schede_Feedback.html`; opzione **Mostra codice nei testi come immagine** (`CodeBlockCanvas` HiDPI non selezionabile per tracce chiuse/aperte); supporto **varianti equivalenti (A/B/C…)** per ogni domanda con assegnazione casuale bilanciata per studente e calcolo equo di `max_points`, correzione ed export.
   - **Espansione risultati & Mini-Inspector stile Chrome DevTools:** pulsante **Espandi** (`Esc` per chiudere) per visualizzare risultati HTML/CSS, PHP, SQL e console a schermo intero, split editor **50/50 ↔ 35/65**, preset viewport **100% · Tablet (768px) · Mobile (390px)** e **Mini-Inspector** automaticamente disponibile per HTML/CSS e PHP (picker **Ispeziona** con overlay Box Model multi-livello + HUD dimensioni, **Bordi blocchi**, pannello **Ispettore** con `Elements` + breadcrumb, `Styles` regole CSS + Box Model concentrico, `Computed` filtrabile) 100% confinato nell’iframe sandbox opaco senza sbloccare i DevTools reali di SEB.
   - Editor **Hybrid B+A** con `NumericStepper` custom (zero `<input type="number">`), anteprima studente inline, opzione facoltativa **sezioni sequenziali one-way** (`lock_sections`, spenta di default), griglia di valutazione (`GradingGridPanel`) con soglia sufficienza, arrotondamento e fasce di voto.
   - **Import / Export nativi:** `.docx` (ZIP + `quick-xml` / `docx-rs`), `.md`, `.pdf` (`pdf-extract`), più parsing AI assistito con profilo di stile personalizzabile.
   - **Generazione AI nativa** da prompt, testo incollato o file di testo/libro (`.pdf`/`.docx`/`.md`/`.txt`) con conteggio esatto per tipo domanda (chiuse/aperte/codice), supporto **multi-variante (`1–5` varianti equivalenti per domanda)** con punteggio allineato, criteri e soluzioni di riferimento per singola variante, configurazione completa verifica (*Sufficienza %*, *Arrotondamento*, 4 checkbox) e opzione **ricerca web in sola lettura per fonti citate** su tutti i provider cloud/CLI (zero accesso a file/shell; sempre disabilitata in correzione e import `I13`, `I25`).
3. **Motori AI (architettura multi-provider sicura):**
   - **API Cloud HTTPS con Portachiavi OS (`secrets.rs`, `ai/http_providers.rs`, `ai/net_guard.rs`):** Google Gemini API (AI Studio), OpenAI API, Anthropic Claude API — chiavi salvate esclusivamente nel Keychain macOS / Windows Credential Manager (`keyring` v3, mai in SQLite), protezione anti-SSRF / no-redirect / cap 8 MB, zero PII studente nei prompt.
   - **Locale & Open-Source (`ai/ollama_setup.rs`, `ai_author.rs`):** **Ollama on-demand** (`0 MB RAM` in standby, setup 1-clic `gemma4:e4b` o `gemma4:12b` → `safegrade-docente:latest` via Modelfile embedded) + **OpenAI-Compatibile** con preset per **Colibrì (`coli`)**, **LM Studio**, **`llama.cpp`**, **OpenRouter**, **Groq**, **Mistral**, **DeepSeek**.
   - **CLI locali sandboxed (`agy.rs`, `ai/cli_providers.rs`):** **`agy`** (Antigravity), **`claude`** (Claude Code `--bare --disallowedTools "*"`), **`codex`** (OpenAI Codex `--sandbox read-only -c permissions.network.enabled=false`) e **`gemini`** (Gemini CLI `--policy deny_all.toml`), sempre in temp dir `0700` con `env_clear()`. **Hermes CLI è escluso per scelta di progetto.**
   - **Guida iniziale (`OnboardingModal.tsx`):** wizard opzionale saltabile al primo avvio su DB vuoti (`onboarding_completed = '0'`, auto-marcato `'1'` su DB esistenti).
4. **Sessione Live in aula (SEB 3.x + Paracadute Offline):**
   - Server HTTP studente Axum integrato (asset web `dist/exam` incorporati via `rust-embed`, zero file esterni/CDN).
   - 3 modalità rete: **Tunnel HTTPS multi-provider gratuito con failover automatico (`I31`)** — **Cloudflare Quick Tunnel** (`cloudflared` sidecar integrato nell’installer via `externalBin` SHA-256, porta 443) → **Tunnelmole** (`*.tunnelmole.net`, client nativo pure-Rust WSS porta 8083, zero Node.js) → **`localhost.run`** (`*.lhr.life`, OpenSSH di sistema hardened con chiavi host pinnate, porta 22) con verifica end-to-end `/health` JSON + selettore provider manuale; **Rete LAN locale** (IPv4 rilevato via `if-addrs`); **Localhost** (`127.0.0.1` per test).
   - Generazione file **`.seb`** firmato con `seb_config_key` (SHA-256 JSON canonico), `clipboardPolicy=1`, `disableSessionChangeLockScreen=true`, modalità kiosk Windows selezionabile (`create_new_desktop` / `kill_explorer`), link rapido **`/exam/{token}/join`** (solo avvio diretto `sebs://` / `seb://`, senza download `.seb`) con **QR Code SVG offline** e scadenza automatica `410 Gone` (+60s rispetto al tempo massimo inclusi minuti extra DSA/BES), verifica header `X-SafeExamBrowser-ConfigKeyHash`, password uscita SEB generabile CSPRNG (`XXXX-XXXX-XXXX`) salvata solo come hash `"sha256:<hex>"` in SQLite (`I6`) e consultabile/copiabile dal docente **solo finché la sessione è live** tramite RAM (`ActiveServerHandle`, mai salvata su disco/DB/Portachiavi OS, azzerata subito a chiusura/scadenza/uscita, `I32`, mascherata di default per la LIM con auto-hide 30s e chiusura immediata all’apertura del QR).
   - **Esperienza studente, anti-copia & accessibilità (`ExamApp`):** anti-copia totale (blocco Ctrl+C/V/X, selezione e drag&drop + telemetria `copy_blocked`), selettore tema (`Sistema / Scuro / Chiaro`) e zoom testo globale (`A- / 100% / A+`, `90%–150%` persistito in `localStorage`) su tutte le schermate (incluso l’editor codice in `rem` e Canvas codice), più cursore CodeMirror 6 ad alto contrasto con indicatore live `Riga X, Col Y` nel footer dell’editor.
   - Monitoraggio live studenti con **heartbeat ogni 8s** (stati `Online / In pausa / Disconnesso`, rilevamento sospensione PC `sleep_resume`, Screen Wake Lock API), riammissione controllata su riavvio PC, tempo extra globale/singolo, consegna forzata, riapertura consegna.
   - **Paracadute offline `.consegna` v2 sigillato (`I10`, `I30`)**: se cade la rete in aula, lo studente scarica il compito firmato **HMAC-SHA256** e il client blocca la prova in `offline_locked`; l’import docente verifica crittograficamente l’HMAC e revoca subito `auth_token` (sbloccabile solo tramite *Riapri prova*).
5. **Correzioni, Revisione & Export:**
   - Selezione sessione e studente da menu a tendina con vista **Lettura** e vista **Correzione** (chiuso auto bloccato, aperto/codice editabile per criterio).
   - Correzione AI automatica tramite **Antigravity (`agy`)** o **Ollama locale**, più export/import pacchetto **Antigravity offline** (`ISTRUZIONI_CORREZIONE.md` + `valutazioni.json`).
   - Export **`.docx`** (singolo e batch classe), **`.md`** (singolo e batch), **`.xlsx`** (anti-formula-injection) e **`Schede_Feedback.html`** (auto-contenuto con CSP rigida).
6. **Cross-Platform, Auto-Updater Ed25519 & CI/CD GitHub:**
   - Repository GitHub **pubblico** (`Jaco2308/SafeGrade`, GNU GPL v3.0) con mirror privato di backup (`Jaco2308/SafeGrade-private`).
   - **Auto-Updater gratuito firmato Ed25519 (`I34`):** `tauri-plugin-updater` + `tauri-plugin-process` verificano `latest.json` su GitHub Releases con chiave pubblica Ed25519 in `tauri.conf.json`, mostrando automaticamente un pop-up all’avvio solo quando è disponibile un aggiornamento (installazione sempre bloccata durante Sessione Live).
   - Workflow `.github/workflows/ci.yml` (verifica automatica `macos-latest`, `windows-latest`, `ubuntu-22.04`), `.github/workflows/build-posix-runtime.yml` (build riproducibile + test live `v86` + SLSA per `safegrade-c-posix-v1.tgz`) e `.github/workflows/release.yml` (compila e pubblica macOS Universal `.dmg`, Windows x64 `-setup.exe` NSIS, Linux x64 `.AppImage`/`.deb`, `latest.json` firmato Ed25519, `SHA256SUMS.txt` e attestazioni SLSA Build Provenance).

---

## 2. Regole Inderogabili (NON violare mai)

1. **Database live intatto:**
   - **NON cambiare MAI** `"identifier": "com.safegrade.app"` in `src-tauri/tauri.conf.json` (anche se Tauri emette un warning sul suffisso `.app`). Cambiarlo disconnetterebbe il docente dal suo DB live esistente:
     - macOS: `~/Library/Application Support/com.safegrade.app/safegrade.db`
     - Windows: `%APPDATA%\com.safegrade.app\safegrade.db`
     - Linux: `~/.local/share/com.safegrade.app/safegrade.db`
   - **NON cancellare o sovrascrivere** il DB live durante test o build (i test usano `Database::open_in_memory()` o `tempfile::tempdir()`).
   - **NON committare MAI** `*.db*`, `*.seb`, `*.consegna`, `.env*`, dati studenti o path personali nel repository Git.
2. **Design System Hallmark (`Console`, dual-mode dark `graphite` + light `paper`):**
   - Segui lo stamp in testa a `frontend/src/styles/app.css`.
   - **Zero colori letterali** fuori da `frontend/src/styles/tokens.css` (usa solo variabili CSS semantiche `--color-*`, `--space-*`, `--radius-*`).
   - **Usa sempre `NumericStepper`** (`frontend/src/shared/NumericStepper.tsx`) al posto di `<input type="number">` (per evitare il bug dello zero persistente e le freccette bianche su dark mode).
   - Etichette pulsanti concise (`<= 24` caratteri), apostrofi/virgolette tipografici (`’`, `“ ”`), massimo un `·` per stringa metadata.
   - Mantieni la topbar con `padding-inline-start: 5.5rem` su macOS (semafori finestra) e `var(--space-lg)` su Windows/Linux (`html[data-platform="windows"]`, `html[data-platform="linux"]`).
   - Prima di ogni commit/release verifica **`npm run lint:hallmark`** → deve risultare **`0 FAIL, 0 REFLEX, 0 WARN`**.
3. **Sicurezza (`THREAT-MODEL.md` — invarianti `I1–I34`, `G1–G3`):**
   - Nessuna route admin o segreto sul server Axum studenti (`src-tauri/src/server/`).
   - Nessuna password SEB in chiaro in SQLite (solo `"sha256:<64-hex>"`).
   - Tutti i subprocess (`cloudflared`, `ollama`, `agy`) devono passare da `platform::apply_sanitized_env` (`env_clear()` + allowlist non-segreta + `CREATE_NO_WINDOW` su Windows) senza invocazione shell.
   - Nessun file `.map` in `dist/admin` o `dist/exam` (`sourcemap: false`), zero CDN o font esterni (font locali `@fontsource-variable/host-grotesk` e `@fontsource/atkinson-hyperlegible-mono`).
   - Risposte HTTP 500 generiche lato studente (mai leak di errori interni SQLite/OS).
   - Le domande chiuse (`closed`) sono **sempre** tutto-o-niente e **non** editabili manualmente in correzione.
4. **Ollama on-demand (0 MB a riposo):**
   - **NON attivare** `brew services start ollama` né demoni permanenti di Ollama: l’utente vuole `0` processi Ollama attivi quando SafeGrade è chiusa o quando usa Antigravity.
5. **Cross-platform obbligatorio (macOS + Windows + Linux):**
   - Ogni nuovo codice su percorsi, processi, permessi o UI finestra deve compilare e passare `cargo test` su macOS, Windows e Linux.
   - Centralizza tutta la logica OS-specifica in `src-tauri/src/platform.rs` e usa `#[cfg(unix)]` / `#[cfg(target_os = "windows")]` / `#[cfg(target_os = "macos")]` / `#[cfg(target_os = "linux")]`.
6. **Build su macOS locale:**
   - Passa `CARGO_HTTP_CAINFO="$SSL_CERT_FILE"` **solo se `SSL_CERT_FILE` è valorizzata** (passarla vuota provoca errore curl SSL 77 in Cargo).
   - Per build locali rapide su Mac usa `-- --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'` (evita `--bundles dmg` in locale/headless perché `bundle_dmg.sh` usa AppleScript/Finder, ed evita la richiesta della chiave privata Ed25519 che resta solo nei GitHub Actions Secrets; su CI il `.dmg` e il pacchetto updater firmato sono generati automaticamente).

---

## 3. Mappa del Codice ("Dove mettere le mani")

### Backend Rust (`src-tauri/src/`)
| File | Responsabilità |
|---|---|
| `lib.rs` | Bootstrap Tauri v2, protocollo custom `sgpreview://` per l’host anteprima sandbox docente, registrazione di tutti i comandi IPC, gestione `RunEvent::Exit` (`stop_active_runtime()` → stop server Axum + `cloudflared` + `ollama serve` gestito). |
| `commands.rs` | Tutti i `#[tauri::command]` esposti alla UI docente + struct `AppState`. |
| `models.rs` | Tipi di dominio serializzati (`Exam`, `Question`, `SessionRecord`, `SubmissionRecord`, `AppSettings`, `EnvironmentStatus`, `GradingGrid`, ecc.) + `sanitize_filename_segment`. |
| `platform.rs` | **Helper cross-platform macOS/Windows**: `user_home_dir`, `apply_no_window` (`CREATE_NO_WINDOW`), `executable_candidates` (`.exe`/`.cmd`/`.bat`), `join_path_entries`, `apply_sanitized_env` (`env_clear()`). |
| `error.rs` | Tipo `AppError` (`Validation`, `NotFound`, `Conflict`, `Unauthorized`, `Internal`). |
| `db/schema.sql` | Schema SQLite completo (`classes`, `students`, `exams`, `questions`, `exam_assets`, `sessions`, `session_assets`, `submissions`, `question_grades`, `settings`) e default impostazioni. |
| `db/mod.rs` | Apertura DB (`WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, permessi `0700`/`0600` su Unix), migrazioni automatiche all’avvio (es. hashing password SEB legacy, colonne `v0.3.0`). |
| `db/queries.rs` | Tutte le query SQLite transazionali (classi, verifiche, varianti bilanciate per slot, snapshot sessioni immutabili, heartbeat, scadenza automatica, enforcement `lock_sections`, consegne, voti, impostazioni). |
| `assets.rs` | Validazione immagini raster per magic bytes (`PNG/JPEG/WebP`, max 2 MB, max 30/verifica, zero SVG `I28`), CRUD `exam_assets`, pruning automatico degli allegati orfani al salvataggio verifica e snapshot `session_assets`. |
| `server/mod.rs` | Avvio/stop server HTTP studente Axum (`127.0.0.1` o `0.0.0.0`), watcher 10s heartbeat + scadenza automatica (`+60s`), headers sicurezza (`CSP`, `COOP/COEP/CORP`, `HSTS` in tunnel mode), asset statici `rust-embed` da `dist/exam`. |
| `server/routes.rs` | Endpoint studente (`/exam/{token}/join`, `/start.seb`, `/assets/{id}`, `/runtimes/...`, `/api/exam/{token}/{health,info,auth,resume,heartbeat,lock-theory,autosave,submit}`, `/exam-assets/preview-host.html` con `PREVIEW_HOST_CSP`), verifica `X-SafeExamBrowser-ConfigKeyHash`, `CF-Connecting-IP` fidato solo con provider `cloudflare`, cookie `sg_student_tok` `HttpOnly`, errori 500 generici. |
| `server/rate_limit.rs` | Rate limiter IP burst NAT-aware per tunnel scolastici + lockout PIN progressivo per studente (`60s → 300s → 1800s`, azzerato alla riammissione docente) con eviction a 10.000 chiavi. |
| `seb.rs` | Generazione XML `.seb` plist, calcolo `seb_config_key` (SHA-256 JSON canonico), hashing `"sha256:<hex>"` password uscita SEB. |
| `tunnel.rs` | Orchestratore tunnel HTTPS multi-provider con failover automatico (`Cloudflare → Tunnelmole pure-Rust WSS → localhost.run SSH hardened`), rimozione header `cf-connecting-ip` iniettati su Tunnelmole, verifica `/health` JSON con UA SEB (`I31`), rilevamento `cloudflared`/`ssh` e interfacce LAN (`if-addrs`). |
| `backup.rs` | Firma/verifica HMAC-SHA256 `.consegna` v2, import consegne offline, backup JSON locale in `app_data_dir/backups/consegne/` (`0700`/`0600`) con copia in `Documents/SafeGrade/consegne` solo opt-in (`backup_to_documents`). |
| `pin_export.rs` | Generazione foglio stampa A4 HTML zero-script CSP (aperto nel browser OS tramite `tauri-plugin-opener`, pulizia automatica file temporanei all’avvio) ed export Word `.docx` dei PIN classe (`roster`, `cards`, `cards_page`, filtro studenti selezionati). |
| `runtimes.rs` | Gestione pacchetti WebAssembly client-side (5 integrati + `clang`/`java`/`c_posix` opzionali), download HTTPS verificati SHA-256, anti-TOCTOU/symlink e decompressione Brotli. |
| `importer.rs` | Parser nativi `.docx` (ZIP bomb cap 10 MB, anti-XXE), `.pdf` (`pdf-extract` + `catch_unwind`), `.md`/`.txt`, import griglie e studenti. |
| `secrets.rs` | Gestione sicura chiavi API AI (`I24`) nel Portachiavi OS (`keyring` v3: macOS Keychain / Windows Credential Manager, mai in SQLite) con masking `••••1234` e redazione errori, più pulizia all’avvio di eventuali slot legacy `seb_quit:active` (`I32`). |
| `ai/` | Router multi-AI (`mod.rs`), guardie anti-SSRF/no-redirect (`net_guard.rs`), adapter HTTP (`http_providers.rs`: Gemini/OpenAI/Anthropic/OpenAI-compat), CLI sandboxed (`cli_providers.rs`: `claude`/`codex`/`gemini` — no Hermes), setup 1-clic Ollama (`ollama_setup.rs`: `gemma4:e4b`/`12b`). |
| `ai_author.rs` | Generazione/import AI verifiche, JSON Schema vincolato, normalizzazione/mescolamento opzioni, gestione **Ollama on-demand** (`ensure_ollama_running`, `stop_managed_ollama`, `list_installed_ollama_models_from_disk`), `SleepInhibitor` (`caffeinate` su macOS). |
| `agy.rs` | Integrazione diretta **Antigravity CLI (`agy`)**: risoluzione binario macOS/Windows, `validate_agy_model_name`, lockdown sandbox (`permissions.deny`), streaming NDJSON, login OAuth. |
| `grading.rs` | Motore di correzione automatica chiuse (tutto-o-niente), correzione AI aperte/codice (Antigravity `agy` + Ollama), clamping punteggi/criteri, calcolo voto `1–10`. |
| `antigravity.rs` | Export/import pacchetti cartella offline per correzione esterna (`ISTRUZIONI_CORREZIONE.md`, `valutazioni.json`). |
| `docx_export.rs` | Generazione `.docx` (verifiche e compiti svolti singoli/batch) e `.md` con fence dinamici sicuri. |
| `excel.rs` | Export `.xlsx` (anti-formula-injection) e `Schede_Feedback.html` auto-contenuto. |

### Frontend React / TypeScript (`frontend/src/`)
| File | Responsabilità |
|---|---|
| `admin/App.tsx` | Shell desktop docente (5 tab, topbar draggabile, pop-up aggiornamento automatico all’avvio solo se disponibile `I34`, guardia modifiche non salvate su cambio tab/`beforeunload`, logo SVG adattivo al tema, rilevamento `data-platform`, switcher tema `system`/`dark`/`light`). |
| `admin/api.ts` | Wrapper tipizzato di tutti i comandi Tauri `invoke`. |
| `admin/views/ClassesView.tsx` | Gestione classi, ricerca studenti, modifica nominativi (PIN preservato), conferma rimozione, import elenco, PIN 4 cifre mascherati di default alla LIM (auto-hide 30s) e modale **Stampa PIN** (HTML A4 browser + Word `.docx`). |
| `admin/views/ExamsView.tsx` | Lista verifiche, creazione, duplicazione, eliminazione, accesso a `ExamEditor`, `ImportModal` e `GenerateExamModal`. |
| `admin/views/ExamEditor.tsx` | Editor verifiche compatto con toolbar allineata a destra (senza bottone Elimina duplicato), barra varianti sempre visibile (`Variante A` + azioni fisse a destra), ribbon domande sticky sigillato e centrato, guardia modifiche non salvate, CodeMirror 6, `NumericStepper` simmetrico, `GradingGridPanel`, anteprima studente. |
| `admin/components/GradingGridPanel.tsx` | Editor griglia di valutazione, soglia sufficienza, arrotondamento e fasce voto. |
| `admin/views/ImportModal.tsx` | Import `.docx`/`.md`/`.pdf` (parser deterministico o assistito da Antigravity/Ollama) + anteprima editabile con sincronizzazione punti tra varianti. |
| `admin/views/GenerateExamModal.tsx` | Generatore AI verifiche da prompt/libro (conteggio esatto chiuse/aperte/codice + `1–5` varianti equivalenti per domanda con criteri e soluzioni per variante, sufficienza/arrotondamento, 4 opzioni verifica, ricerca web in sola lettura per fonti citate, streaming progress live + annullamento). |
| `admin/views/LiveSessionView.tsx` | Avvio sessione (Tunnel HTTPS multi-provider `Auto/Cloudflare/Tunnelmole/localhost.run`, LAN con nota sicurezza HTTP, Localhost), selettore compilatori 3×3 (9 linguaggi incluso `C POSIX`) con stato ON/OFF, modalità kiosk SEB Windows, link `/join` + QR Code SVG offline (`QrCodeSvg.tsx`) con modale proiettore, visualizzazione/copia protetta password uscita SEB **solo durante la sessione live** (`Mostra`/`Copia`, auto-hide 30s, mai salvata né mostrata nelle sessioni precedenti), download `.seb`, monitoraggio live (`Online / In pausa / Disconnesso`, `Fase codice`, varianti assegnate per studente), import `.consegna`, storico sessioni. |
| `admin/views/GradingView.tsx` | Revisione compiti con menu a tendina (sessione + studente), switch **Lettura / Correzione**, chip variante, visualizzazione immagini `session_assets`, correzione AI multi-provider, export `.docx`/`.md`/`.xlsx`/`HTML`. |
| `admin/components/AiProviderPicker.tsx` | Selettore unificato multi-AI (`auto` + API Cloud + Locale/Open-Source + CLI) con chip privacy `Locale` / `Cloud`. |
| `admin/components/OnboardingModal.tsx` | Guida opzionale al primo avvio (chiave API nel Portachiavi, Ollama 1-clic, o salto immediato). |
| `admin/views/SettingsView.tsx` | Impostazioni generali (incluso provider tunnel predefinito), **Aggiornamenti automatici Ed25519** (`tauri-plugin-updater`, bloccati durante Sessione Live), hub **Motori AI** (3 tab: API Cloud/Keychain, Locale/Ollama 1-clic/Colibrì, CLI rilevate), compilatori WASM (incluso `c_posix`) e diagnostica dei 3 provider tunnel (`Cloudflare`, `Tunnelmole`, `localhost.run`). |
| `exam/ExamApp.tsx` | Web app studente servita in SEB 3.x (anti-copia totale, sezioni sequenziali opzionali, heartbeat 8s + Wake Lock + `sleep_resume`, tema `Sistema/Scuro/Chiaro`, zoom `90%–150%`, login PIN, autosalvataggio, CodeMirror 6, timer, consegna online + stato `offline_locked` `.consegna` v2). |
| `exam/offlineFallback.ts` & `cryptoFallback.ts` | Generazione file `.consegna` v2 firmato HMAC-SHA256 (`sessionStorage` per token, persistenza `offline_locked`, fallback puro TS per HTTP LAN). |
| `shared/CodeEditor.tsx` | Wrapper CodeMirror 6 per i 9 linguaggi (inclusi C e C POSIX, `disableClipboard`, dark+light, cursore ad alto contrasto + footer `Riga/Col`, zoom in `rem`, split-screen fullscreen `50/50 · 35/65`). |
| `shared/RunnableCodeEditor.tsx` & `shared/runner/` | Wrapper compilatore/runner client-side per i 9 linguaggi (terminale CLI real-time universale `interactiveStdin.ts` via `SharedArrayBuffer` + Tier-2 replay interattivo senza tab `Input` pre-esecuzione, `stdout` unbuffered C/C++ e streaming `Scanner`/`System.in` Java in `javaStreamingIo.ts`, micro-VM `linuxPosixWorker.ts` 3-UART per `c_posix`, cache binari WASM C/C++/Java, host anteprima iframe opaco `htmlCssRunner.ts`, Mini-Inspector Chrome-like `DomInspectorPanel.tsx`, espansione fullscreen + viewport `100%/768px/390px`, 6 Web Worker ermetici, bridge MySQL PHP/SQL, TeaVM & `libv86.mjs` CSP-safe). |
| `shared/MarkdownView.tsx` & `shared/CodeBlockCanvas.tsx` | Rendering Markdown sanitizzato via `DOMPurify` (supporta `inline`, risoluzione sicura `sg-asset://` e rendering opzionale blocchi codice su `<canvas>` HiDPI non selezionabile). |
| `shared/NumericStepper.tsx` | Input numerico custom cross-browser senza bug dello zero iniziale né spinner nativi invisibili. |
| `shared/types.ts` | Interfacce TypeScript speculari a `src-tauri/src/models.rs`. |
| `styles/tokens.css`, `base.css`, `app.css` | Design system Hallmark `Console` (`graphite` dark + `paper` light). |

### Configurazione, AI, CI/CD
- `src-tauri/tauri.conf.json` — configurazione Tauri v2, CSP, icone, `bundle.windows.nsis` (`Italian`, `currentUser`).
- `src-tauri/capabilities/default.json` — permessi minimi Tauri IPC.
- `ai/Modelfile.safegrade-docente` — definizione modello locale Ollama (`FROM gemma4:12b`).
- `ai/train_lora_mlx.py` & `ai/README.md` — pipeline opzionale fine-tuning LoRA su Apple Silicon.
- `.github/workflows/ci.yml` — verifica automatica `macos-latest`, `windows-latest`, `ubuntu-22.04`.
- `.github/workflows/build-posix-runtime.yml` — build riproducibile + test live su `v86` + SLSA provenance per il pacchetto opzionale `safegrade-c-posix-v1.tgz`.
- `.github/workflows/release.yml` — build & test `macos-latest` (Universal) + `windows-latest` (NSIS) + `ubuntu-22.04` (`.AppImage`/`.deb`) + pubblicazione GitHub Release con `latest.json` firmato Ed25519, `SHA256SUMS.txt` e attestazioni SLSA Build Provenance.
- `scripts/release.sh` — rilascio sincronizzato macOS Universal + Windows + Linux (con push su `origin` e `private`) in un solo comando.

---

## 4. Comandi Rapidi Verificati

### Verifica completa prima di qualsiasi commit/build
```bash
npm run fetch:deps
npm audit --omit=dev
npm run typecheck
npm run build:all
npm run lint:hallmark
(cd src-tauri && if [[ -n "${SSL_CERT_FILE:-}" ]]; then CARGO_HTTP_CAINFO="$SSL_CERT_FILE" cargo test; else cargo test; fi)
# Controllo zero sourcemaps:
find dist -name "*.map"
```

### Build locale rapida su macOS (~20s)
```bash
if [[ -n "${SSL_CERT_FILE:-}" ]]; then
  CARGO_HTTP_CAINFO="$SSL_CERT_FILE" npm run tauri build -- --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
else
  npm run tauri build -- --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
fi
touch src-tauri/target/release/bundle/macos/SafeGrade.app
```
Output: `src-tauri/target/release/bundle/macos/SafeGrade.app`.

### Pubblicare un aggiornamento sincronizzato macOS Universal + Windows + Linux su GitHub
```bash
# Assicurati prima di aver committato tutte le modifiche su main:
./scripts/release.sh 0.4.2
```
Lo script aggiorna le versioni, esegue il gate completo, fa push su `origin` (`Jaco2308/SafeGrade`, pubblica) e `private` (`Jaco2308/SafeGrade-private`, backup) e avvia `release.yml` su `main` (`target=all`, con firma Ed25519 `latest.json`, `SHA256SUMS.txt` e attestazioni SLSA). Per specchiare anche gli asset binari della Release su `SafeGrade-private` senza consumare minuti CI privati, scaricali con `gh release download vX.Y.Z --repo Jaco2308/SafeGrade` e caricali con `gh release create vX.Y.Z ... --repo Jaco2308/SafeGrade-private`.

Oppure build mirata manuale da GitHub Actions (es. solo Windows):
```bash
gh workflow run release.yml --ref main -f target=windows -f release_tag=v0.4.2
gh run watch
```

---

## 5. Decisioni Già Chiuse (contesto storico utile)

- **Respondus LockDown Browser:** analizzato e **scartato** (client proprietario legato a licenza istituzionale/OEM, non esportabile liberamente come `.seb`). SafeGrade usa **Safe Exam Browser 3.x**.
- **Architettura Multi-AI opzionale:** scelta libera tra **API Cloud** (Gemini, OpenAI, Anthropic nel Portachiavi OS), **Ollama locale on-demand** (`gemma4:e4b` / `gemma4:12b` → `safegrade-docente:latest`, `0 MB` RAM in standby), server **OpenAI-compatibili** (Colibrì, LM Studio, `llama.cpp`, OpenRouter, Groq, Mistral, DeepSeek) e **CLI sandboxed** (`agy`, `claude`, `codex`, `gemini` — **Hermes CLI** escluso).
- **Icona e Topbar:** icona macOS/Windows/Linux custom scudo bordo oro su grafite scura con `>_` oro e spunta bianca interna (`src-tauri/icons/`); topbar in-app con marchio SVG pulito che si adatta dinamicamente ai temi chiaro e scuro.
- **Sincronizzazione dati tra PC:** il **codice/installer** si sincronizza via GitHub Releases (`Jaco2308/SafeGrade`, pubblico GPL-3.0; mirror backup su `private`) e auto-updater Ed25519; il **database studenti** resta locale su ciascun PC per privacy/GDPR (le verifiche si scambiano via Export/Import `.docx`/`.md`).
