# SafeGrade

Applicazione desktop open-source (**GNU GPL v3.0**) cross-platform (**macOS Universal Apple Silicon + Intel**, **Windows x64** e **Linux x64**) per creare, somministrare in laboratorio con **Safe Exam Browser 3.x**, monitorare, correggere (con AI opzionale e revisione docente) ed esportare verifiche scolastiche.

> **Stai aprendo questo repository in una nuova chat AI (Antigravity, Claude Code, Cursor, Codex, ecc.)?**
> Parti da **[AGENTS.md](./AGENTS.md)** (contesto operativo completo, mappa file, vincoli e comandi) e consulta **[ARCHITECTURE.md](./ARCHITECTURE.md)** e **[THREAT-MODEL.md](./THREAT-MODEL.md)**.

---

## Documentazione del progetto

| Documento | A cosa serve |
|---|---|
| **[AGENTS.md](./AGENTS.md)** | Guida operativa completa per agenti AI e sviluppatori: stato attuale, mappa di ogni file, vincoli di design/sicurezza/DB, comandi rapidi e decisioni già prese. |
| **[CLAUDE.md](./CLAUDE.md)** | Entrypoint rapido per Claude Code (punta ad `AGENTS.md` con gli 8 guardrail critici). |
| **[ARCHITECTURE.md](./ARCHITECTURE.md)** | Architettura tecnica reale: diagramma componenti, schema SQLite, flussi end-to-end (Authoring AI, Live SEB/Tunnel/Offline `.consegna` v2, Grading, strato cross-platform `platform.rs`). |
| **[THREAT-MODEL.md](./THREAT-MODEL.md)** | Modello di minaccia e invarianti di sicurezza (`I1–I34`, `G1–G3`) applicati e verificati. |
| **[ai/README.md](./ai/README.md)** | Guida completa motori AI: API Cloud (Portachiavi OS), Ollama 1-clic (`gemma4:e4b` / `gemma4:12b`), Colibrì/LM Studio, CLI sandboxed e pipeline LoRA MLX opzionale. |
| **[SECURITY.md](./SECURITY.md)** | Politica di sicurezza, segnalazione privata vulnerabilità e garanzie di integrità/supply-chain. |
| **[CONTRIBUTING.md](./CONTRIBUTING.md)** | Guida per contribuire, prerequisiti di sviluppo macOS/Windows/Linux e gate di verifica. |
| **[CHANGELOG.md](./CHANGELOG.md)** | Storico delle modifiche per ogni versione rilasciata. |

---

## Funzionalità principali (`v0.4.2`)

- **Classi, PIN & Stampa:** importazione studenti CSV/testo, ricerca rapida e modifica nominativi (con PIN invariato), PIN personali a 4 cifre **mascherati di default alla LIM** (`••••` con auto-hide a 30s) e modale **Stampa PIN** con 3 modalità (*Tutti in elenco*, *Tutti singolarmente* a biglietti ritagliabili o 1 per pagina, *Solo alcuni selezionati*), foglio A4 stampabile nel browser ed export Word `.docx`.
- **Editor Verifiche Hybrid B+A, Immagini & Varianti:**
  - Domande **Chiuse** (tutto-o-niente), **Aperte** e **Codice** (**9 linguaggi** con CodeMirror 6: HTML/CSS, JavaScript, Python, SQL, PHP, **C**, C++, Java e **C POSIX (Processi)**), `NumericStepper`, griglia di valutazione, schema SQL / `stdin` di esempio e anteprima studente eseguibile.
  - **Immagini nelle tracce & Codice-Immagine Canvas:** carica, incolla o trascina immagini **PNG / JPEG / WebP** (max 2 MB, zero SVG) nelle tracce, esportate automaticamente anche in `.docx` e `Schede_Feedback.html`; opzione **Mostra codice nei testi come immagine** per disegnare gli snippet teorici su `<canvas>` HiDPI non selezionabile.
  - **Varianti equivalenti (A/B/C…):** barra varianti sempre visibile nell’editor (`Variante A` di default con aggiunta/rimozione fisse a destra) e generazione multi-variante (`1–5` varianti per domanda con criteri e soluzioni dedicate) anche da **Genera con AI**, con assegnazione casuale bilanciata per studente, badge varianti in *Sessione Live* e punteggio massimo equo in aula, correzione ed export.
  - **Sezioni sequenziali opzionali** (spente di default): consenti di completare e sigillare la parte di teoria prima di sbloccare gli esercizi di codice.
- **Compilatore 100% client-side, Micro-VM C POSIX, Terminale CLI Real-Time & Mini-Inspector (zero codice studente sul PC docente):**
  - Esecuzione isolata nel browser dello studente (SEB 3.x) e nella vista **Correzione** (con anteprima HTML/PHP a JS spento di default).
  - **Terminale CLI interattivo in tempo reale (universale):** su Python, C, C++, Java, JavaScript e **C POSIX (Processi)** clicchi **Esegui** e interagisci direttamente nella Console con `stdout`/`stderr` live (anche su prompt senza `\n`, `stdout` unbuffered in C/C++, `Scanner`/`BufferedReader` streaming in Java e seriale diretta per `c_posix`) e risposta a `input()` / `prompt()` / `scanf` / `cin` / `Scanner` (senza alcun campo input pre-esecuzione), sia in SEB lato studente (`SharedArrayBuffer` con `COOP/COEP/CORP`) sia nell’app desktop docente e su HTTP LAN.
  - **5 linguaggi inclusi offline** nel pacchetto (~11.5 MB Brotli): HTML/CSS+JS (`iframe sandbox` su host preview opaco), JavaScript (QuickJS), Python 3.13 + `sqlite3` (Pyodide), SQL (MySQL-compat) e PHP 8.3 + `mysqli`/`PDO("mysql:...")` + form GET/POST interattivi.
  - **3 pacchetti opzionali** scaricabili in 1 clic da *Impostazioni* o *Sessione Live* con verifica **SHA-256**: **C / C++** (Clang + WASI), **Java** (`javac` + TeaVM WasmGC senza `eval`) e **C POSIX (Processi)** (micro-VM Linux 6.6 i386 offline `v86` + musl + TinyCC per `fork()`, `wait()`, `pipe()`, `getpid()`, `pthread`, segnali, con protezioni anti-fork-bomb `RLIMIT_NPROC=32`/`RLIMIT_AS=64MB`, zero rete e 3 UART isolati `I33`).
  - Controllo per-linguaggio in griglia simmetrica 3×3 pre-selezionato automaticamente sui linguaggi della verifica e modificabile anche live durante la prova, con coda automatica anti-saturazione su Tunnel HTTPS.
  - **Espansione risultati & Viewport responsive:** pulsante **Espandi** (`Esc` per uscire) per portare a schermo intero anteprima HTML/PHP, tabelle SQL o console; selettore split **50/50 ↔ 35/65** nell’editor a schermo intero e preset **100% · Tablet (768px) · Mobile (390px)** sull’anteprima.
  - **Mini-Inspector stile Chrome DevTools** automaticamente disponibile per HTML/CSS e PHP: picker **Ispeziona** con overlay Box Model colorato e HUD dimensioni, **Bordi blocchi** tratteggiati e pannello **Ispettore** (`Elements` con albero DOM espandibile e breadcrumb, `Styles` con regole CSS e Box Model concentrico, `Computed` filtrabile), 100% confinato nella sandbox dell’iframe senza aprire i DevTools di SEB.
- **Esperienza Studente, Anti-Copia & Accessibilità (`ExamApp`):**
  - **Anti-copia totale:** blocco copia/taglia/incolla (`Ctrl+C/V/X`), selezione testo e menu contestuale sia in SEB (`clipboardPolicy=1`) sia nella UI e nell’editor CodeMirror 6.
  - Selettore tema (**Sistema / Scuro / Chiaro**) e zoom caratteri globale (**`A-` · `100%` · `A+`**, da `90%` a `150%`, persistito) su tutte le schermate della verifica, incluso l’editor di codice scalato in `rem`.
  - Cursore ad alto contrasto in CodeMirror 6 (sia in modalità scura sia chiara) con barra stato live **`Riga X, Col Y`**.
- **Importazione, Generazione & Correzione AI Multi-Provider (100% opzionale):**
  - Import nativo `.docx`, `.md`, `.pdf` (deterministico o assistito da AI) e generazione verifiche da prompt o materiale del libro con impostazioni complete (sufficienza, arrotondamento, mescolamento, sezioni sequenziali, codice come immagine) e **ricerca web in sola lettura per fonti citate** su tutti i motori cloud/CLI (sempre disabilitata in correzione compiti e import file).
  - **API Cloud con Portachiavi OS:** Google Gemini API (AI Studio), OpenAI API, Anthropic Claude API — chiavi salvate nel Keychain macOS / Windows Credential Manager, mai in SQLite; nessun nome o PIN studente viene mai inviato al cloud.
  - **Locale & Open-Source (100% offline):** **Ollama on-demand** (0 MB RAM in standby, configurazione guidata 1-clic per `gemma4:e4b` / `gemma4:12b` → `safegrade-docente:latest`) e endpoint **OpenAI-compatibile** con preset per **Colibrì (`coli`)**, **LM Studio**, **`llama.cpp`**, **OpenRouter**, **Groq**, **Mistral**, **DeepSeek**.
  - **CLI locali sandboxed (zero tool):** supporto opzionale per **Antigravity (`agy`)**, **Claude Code (`claude`)**, **OpenAI Codex (`codex`)** e **Gemini CLI (`gemini`)**, oltre al flusso offline *Pacchetto AI esterno (cartella)*.
  - Guida iniziale al primo avvio (saltabile) per configurare in pochi secondi l’AI desiderata o lavorare completamente senza AI.
- **Sessione Live in aula (SEB 3.x + Tunnel Multi-Provider + Heartbeat + Scadenza Automatica):**
  - Server HTTP Axum integrato, modalità **Tunnel HTTPS gratuito con failover automatico** tra **Cloudflare** (`cloudflared` integrato nell’installer, porta 443), **Tunnelmole** (client nativo Rust WSS integrato, porta 8083, zero Node.js) e **`localhost.run`** (OpenSSH di sistema con chiavi host pinnate, porta 22) con verifica end-to-end `/health` prima dell’avvio, oltre a **Rete LAN locale** e **Localhost**.
  - **Password uscita SEB visibile solo durante la sessione live (zero persistenza):** salvata solo come hash SHA-256 nel DB (`I6`), consultabile e copiabile dal docente esclusivamente in memoria RAM finché la sessione è attiva (`I32`), mascherata di default per la LIM con auto-nascondimento a 30s e chiusura immediata all’apertura del QR; azzerata automaticamente a chiusura, scadenza o uscita dall’app e mai mostrata sulle sessioni precedenti.
  - **Avvio rapido senza file residui:** pagina `/exam/<token>/join` con solo link diretto **`sebs://`** (senza download locale del file `.seb`) e **QR Code SVG offline** proiettabile alla LIM, oltre al download `.seb` opzionale dal pannello docente (con `ConfigKeyHash` e modalità kiosk Windows configurabile).
  - **Scadenza automatica** (+60s di tolleranza rispetto al tempo massimo, inclusi minuti extra DSA/BES): consegna forzata automatica, chiusura server/tunnel e risposta `410 Gone` sui link scaduti.
  - **Heartbeat live ogni 8s:** badge `Online / In pausa / Disconnesso` sul PC docente, Screen Wake Lock API e rilevamento sospensione PC (`sleep_resume`).
  - **Paracadute offline `.consegna` v2 sigillato HMAC-SHA256:** dopo il salvataggio locale il client resta bloccato (`offline_locked`) e l’import docente revoca subito il token studente (riapribile solo con *Riapri prova*).
- **Correzioni & Export:** menu a tendina per sessione/studente, vista **Lettura / Correzione**, correzione AI assistita, export **`.docx`**, **`.md`**, **`.xlsx`** (anti-formula-injection) e **`Schede_Feedback.html`**.
- **Aggiornamenti automatici sicuri (Ed25519):** pop-up automatico all’apertura dell’app solo quando è disponibile una nuova versione (oltre al controllo manuale in *Impostazioni → Aggiornamenti automatici*), con verifica crittografica obbligatoria della firma Ed25519 (`I34`) e blocco automatico durante le sessioni live in aula.
- **Design Hallmark `Console`:** tema scuro (`graphite`) e chiaro (`paper`) con marchio SVG adattivo.

---

## Installazione (macOS, Windows e Linux)

Scarica l’ultima versione dalla scheda **Releases** su GitHub (`Jaco2308/SafeGrade`):

- **macOS (Universal — Apple Silicon & Intel):** scarica `SafeGrade_<versione>_universal.dmg` e trascina `SafeGrade.app` in *Applicazioni*.
  - *Primo avvio (app open-source non notarizzata Apple):* se macOS blocca l’apertura, vai in **Impostazioni di Sistema → Privacy e sicurezza → Apri comunque** (oppure `xattr -dr com.apple.quarantine /Applications/SafeGrade.app`).
- **Windows (x64):** scarica `SafeGrade_<versione>_x64-setup.exe` ed esegui l’installer (lingua italiana, installazione `currentUser` **senza diritti di amministratore**).
  - *SmartScreen al primo avvio:* clicca **Ulteriori informazioni → Esegui comunque**.
  - *Firewall (solo modalità LAN):* consenti l’accesso su rete privata alla prima sessione LAN.
- **Linux (x64):** scarica `SafeGrade_<versione>_amd64.AppImage` (`chmod +x` ed esegui) oppure `SafeGrade_<versione>_amd64.deb` (`sudo apt install ./SafeGrade_*.deb`). Le chiavi API AI sono salvate nel portachiavi di sistema (GNOME Keyring / KWallet via Secret Service).

### Verifica integrità degli installer
Ogni release include `SHA256SUMS.txt` e **GitHub Build Provenance Attestations (SLSA)** generati direttamente da GitHub Actions:
```bash
shasum -a 256 -c SHA256SUMS.txt
# Oppure con GitHub CLI:
gh attestation verify SafeGrade_* --repo Jaco2308/SafeGrade
```

### Strumenti esterni opzionali
- **Tunnel HTTPS gratuiti (Cloudflare + 2 riserve automatiche):** **Cloudflare (`cloudflared`)** e **Tunnelmole (client nativo Rust)** sono **già integrati nell’installer** (macOS Universal, Windows x64 e Linux x64 — nessuna installazione richiesta); **`localhost.run`** usa il client OpenSSH integrato di sistema.
- **Motore AI (100% opzionale):** scegli in **Impostazioni → Motori AI** (o nella guida al primo avvio) tra:
  - **Chiave API Cloud** (Gemini AI Studio, OpenAI, Anthropic) custodita nel Portachiavi di sistema.
  - **Ollama locale offline** (0 MB RAM in standby, setup 1-clic di `gemma4:e4b` o `gemma4:12b` direttamente dall’app — su macOS `brew install ollama`, su Windows `winget install Ollama.Ollama`; vedi [ai/README.md](./ai/README.md)).
  - **Server OpenAI-compatibile** locale (**Colibrì `coli`**, **LM Studio**, **`llama.cpp`**) o remoto HTTPS (**OpenRouter**, **Groq**, **Mistral**, **DeepSeek**).
  - **CLI già installate** (`agy`, `claude`, `codex`, `gemini`) eseguite automaticamente in sandbox senza accesso ai tool locali.

---

## Sviluppo, verifica e release sincronizzata

```bash
# Verifica completa (Runtime WASM, Sidecar cloudflared, TypeScript, Vite, Hallmark lint, Rust tests)
npm run fetch:deps
npm run typecheck
npm run build:all
npm run lint:hallmark
(cd src-tauri && CARGO_HTTP_CAINFO="${SSL_CERT_FILE:-}" cargo test)

# Build locale macOS rapida (~20s)
CARGO_HTTP_CAINFO="$SSL_CERT_FILE" npm run tauri build -- --bundles app
```

Per pubblicare un aggiornamento contemporaneamente per **macOS Universal (`.dmg`)**, **Windows (`-setup.exe`)** e **Linux (`.AppImage` + `.deb`)** su GitHub Releases:

```bash
./scripts/release.sh 0.4.2
```

In alternativa, da **GitHub → Actions → Release SafeGrade → Run workflow** puoi lanciare una build mirata (`all`, `macos`, `windows` o `linux`).

---

## Privacy, dati locali e licenza

Il database SQLite (`safegrade.db`), i file `.seb` e le consegne `.consegna` restano **esclusivamente locali** sul computer del docente (mai su GitHub):
- **macOS:** `~/Library/Application Support/com.safegrade.app/safegrade.db`
- **Windows:** `%APPDATA%\com.safegrade.app\safegrade.db`
- **Linux:** `~/.local/share/com.safegrade.app/safegrade.db`

SafeGrade è rilasciato sotto licenza **GNU General Public License v3.0** ([LICENSE](./LICENSE)).
