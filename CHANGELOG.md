# Changelog

All notable changes to **SafeGrade** are documented in this file.

## [0.4.1] - 2026-12-17

### Added
- **Multi-variant AI Exam Generation:** added a `Varianti / domanda` stepper (`1–5`) in *Genera con AI* generating distinct equivalent variants (`A/B/C…`) per question slot with aligned `max_points`, per-variant grading criteria (`rubric_criteria`), and per-variant reference solutions, grouped by slot in the preview table.
- **Dedicated Class PIN Print & Word Export (`pin_export.rs`):** replaced broken WebView `window.print()` with a dedicated *Stampa PIN* modal supporting 3 selection modes (*Tutti in elenco*, *Tutti singolarmente* as cuttable A4 cards or 1-per-page slips, *Solo alcuni* with live search and checklist), opening a zero-script CSP-strict A4 light-paper HTML sheet in the default OS browser and exporting directly to `.docx`.
- **Class Roster Search & Inline Student Edit (`update_student`):** added real-time search filtering in *Classi* and a student edit modal preserving the student’s personal 4-digit PIN.
- **Unsaved Changes Protection & Live Variant Visibility:** added dirty-state tracking with confirmation dialogs when leaving `ExamEditor`, switching tabs, or closing the window (`beforeunload`), plus per-student variant badges (`D1:A · D2:B`) in the *Sessione Live* table.

### Changed & Fixed
- **Generate Exam Modal & Editor Layout:** fixed `NumericStepper` width overflow (`width: fit-content`) in *Genera con AI*, aligned *Durata e livello* cleanly, and moved `Espandi tutte / Comprimi tutte` into the right-aligned top toolbar cleanly separated from `[Domande | Griglia]`.
- **Always-Visible Variant Bar & Sealed Sticky Question Ribbon:** removed the inline `+ Variante` button beside the points stepper, showing `Variante A` by default inside a 2-column `.variant-tabs-bar` (wrapped pills left, fixed stacked `Aggiungi variante` / `Rimuovi variante` actions right) and sealing `.exam-ribbon-dock` flush below `.topbar` with centered `D1, D2, …` jump pills and opaque `--color-paper` background.
- **Network Mode Picker Consistency:** styled active *Modalità rete* options (`Tunnel HTTPS`, `Rete LAN locale`, `Locale`) with primary accent fill (`--color-accent` / `--color-accent-ink`) and pill radius matching primary buttons.
- **Cross-Platform Path Display & Draft Feedback:** replaced Unix-only `/` path splitting with cross-platform `pathBasename` (`/` and `\`) in import/generation modals, and surfaced explicit feedback when uploading an image auto-creates a draft on an unsaved exam.

### Security
- **Tunnel IP Header Hardening:** `extract_client_ip` now trusts `CF-Connecting-IP` exclusively when the active session uses `cloudflare`; `tunnelmole` strips client-injected `cf-connecting-ip` headers during WSS forwarding (`I4`, `I31`).
- **Classroom NAT-Aware Rate Limiting & Progressive PIN Backoff:** raised tunnel NAT burst/IP-auth ceilings for shared school routers (30+ concurrent students) while introducing progressive per-student PIN lockout backoff (`60s` → `300s` → `1800s`), automatically cleared on teacher reauth approval (`I4`).
- **LIM-Safe Default PIN Masking & Student Delete Confirmation:** student PINs in *Classi* are masked by default (`••••`) with a 30s auto-hide *Mostra PIN* toggle and per-row reveal buttons; removing a student now requires confirmation.
- **Local Private Backup Directory (`backup_to_documents` Opt-In):** automatic JSON submission backups now save strictly to local `0700`/`0600` `app_data_dir/backups/consegne/` by default (avoiding cloud-synced `~/Documents` folders such as iCloud/OneDrive unless explicitly enabled in *Impostazioni*).
- **Orphan Exam Asset Pruning & LAN Security Guidance:** saving an exam automatically prunes unreferenced `exam_assets` blobs (`I28`); selecting *Rete LAN locale* displays an inline warning noting unencrypted HTTP LAN traffic and recommending Tunnel HTTPS on shared networks.
- **Release & CI Hygiene:** added macOS universal `codesign --force --deep --sign -` after sidecar copy in `release.yml`, startup cleanup of stale temporary PIN print HTML files, and Dependabot `ignore` rules for breaking major bumps.

## [0.4.0] - 2026-12-16

### Added
- Public open-source release infrastructure (`SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, grouped Dependabot, multi-OS CI workflow).
- Linux x64 builds (`.AppImage` and `.deb`) and macOS Universal builds (`arm64` + `x86_64`).
- Optional 1-click **C POSIX (Processi)** 9th language pack (`fork`/`wait`/`pipe`/`getpid`/`pthread` in offline client-side WebAssembly i386 Linux 6.6 micro-VM with zero network, 3-UART isolation, and anti-fork-bomb limits `I33`) + symmetric 3×3 compiler grid in Live Session.
- Free Ed25519-signed in-app auto-updater (`tauri-plugin-updater` + `tauri-plugin-process`, blocked during active live sessions `I34`) and GitHub SLSA Build Provenance Attestations.

### Security
- Upgraded `zip` (`2.x` → `9.x`) and `rust_xlsxwriter` (`0.80` → `0.106`) to remediate Dependabot `zip` advisories.

## [0.3.5] - 2026-12-16

### Fixed
- Unbuffered C/C++ WASI `stdout` (`setvbuf(stdout, NULL, _IONBF, 0)` constructor unit) so prompts without `\n` appear immediately before `scanf`/`cin`/`fgets`/`getchar`, plus `-fno-exceptions` on C++ for `std::string`/`std::getline`.
- Streaming line-by-line Java `Scanner` and canonical `System.in` wrapper (`javaStreamingIo.ts`) fixing TeaVM `Scanner.nextInt()` infinite input loop and `BufferedReader.readLine()` stalls, plus named `package` compilation support.

## [0.3.4] - 2026-12-16

### Fixed
- Python interactive `input()` handling for Pyodide `JsNull` values across Tier-1 (`SharedArrayBuffer`) and Tier-2 (Tauri WebView / HTTP LAN) execution modes.

## [0.3.3] - 2026-12-16

### Changed & Fixed
- Kept SEB quit password strictly RAM-only during active live sessions (zero persistence in SQLite or OS Keychain, removed from past sessions, automatic cleanup of legacy slots `I32`).
- Removed pre-run `Input` tab in favor of universal real-time interactive Console across all CLI languages.

## [0.3.2] - 2026-12-16

### Fixed
- Removed `.seb` file download from student `/exam/{token}/join` page (direct `sebs://` launch only).
- Fixed React hook ordering in `ExamApp` and added `ExamErrorBoundary`.

## [0.3.1] - 2026-12-16

### Added
- Multi-provider free HTTPS tunnel failover (`Cloudflare` → `Tunnelmole` pure-Rust WSS → `localhost.run` hardened SSH) with end-to-end `/health` JSON validation (`I31`).
- Protected live SEB quit password display/copy with 30s auto-hide and immediate hide on QR modal open (`I32`).

## [0.3.0] - 2026-12-16

### Added
- GNU GPL v3.0 license and bundled SHA-256-verified `cloudflared` sidecar (`I7`).
- Secure multi-provider AI hub: Cloud APIs (Gemini, OpenAI, Anthropic) with OS Keychain storage (`I24`), 1-click Ollama (`gemma4:e4b`/`12b`), OpenAI-compatible presets (Colibrì, LM Studio, `llama.cpp`, OpenRouter, Groq, Mistral, DeepSeek), sandboxed CLIs (`agy`, `claude`, `codex`, `gemini` — `I25`), anti-SSRF (`I26`), PII-free prompts (`I27`), and optional first-run onboarding wizard.
- Live classroom reliability: 8s heartbeat + sleep detection, Wake Lock, automatic session/tunnel expiry (+60s grace), direct `sebs://` join link + offline SVG QR code, sealed `.consegna` v2 lock & token revocation (`I30`), full anti-copy lockdown, optional one-way sequential sections (`I29`), real-time interactive CLI console, raster prompt images (`I28`) + Canvas non-selectable code blocks, and balanced per-student question variants (`A/B/C`).
