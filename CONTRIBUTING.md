# Contributing to SafeGrade

Thank you for your interest in contributing to **SafeGrade** (licensed under **GNU GPL v3.0**).

## Prerequisites

- **Node.js** 22+ and `npm`
- **Rust** stable toolchain (`rustup`)
- Platform-specific Tauri v2 dependencies:
  - **macOS:** Xcode Command Line Tools
  - **Windows:** Visual Studio C++ Build Tools + WebView2
  - **Linux (Debian/Ubuntu):** `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libsecret-1-dev`, `libssl-dev`, `pkg-config`

## Local Setup & Verification

```bash
npm ci
npm run fetch:deps       # Downloads & SHA-256 verifies bundled WASM runtimes + cloudflared sidecar
npm run typecheck
npm run build:all
find dist -name "*.map"  # Must output 0 files
(cd src-tauri && cargo test)
```

Before opening a pull request:
1. Read [AGENTS.md](./AGENTS.md), [ARCHITECTURE.md](./ARCHITECTURE.md), and [THREAT-MODEL.md](./THREAT-MODEL.md).
2. **Never** change `"identifier": "com.safegrade.app"` in `src-tauri/tauri.conf.json`.
3. **Never** introduce literal colors outside `frontend/src/styles/tokens.css` or raw `<input type="number">` (use `NumericStepper`).
4. **Never** commit databases (`*.db*`), `.seb` configs, `.consegna` submissions, `.env*`, API keys, or personal paths.
5. Keep all changes cross-platform (**macOS**, **Windows**, **Linux**) by isolating OS-specific logic in `src-tauri/src/platform.rs`.
6. Ensure all security invariants (`I1–I34`, `G1–G3`) remain enforced and covered by unit/integration tests.

## Pull Request Process

- Keep PRs focused and well-scoped.
- Describe the motivation, affected surfaces, and verification steps in the PR template.
- CI automatically runs typecheck, frontend build, zero-sourcemap verification, and `cargo test` across macOS, Windows, and Linux.

## License

By contributing to SafeGrade, you agree that your contributions will be licensed under the **GNU General Public License v3.0** ([LICENSE](./LICENSE)).
