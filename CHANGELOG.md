# Changelog

All notable changes to **SafeGrade** are documented in this file.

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
