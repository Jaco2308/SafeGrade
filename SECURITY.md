# Security Policy

## Supported Versions

Only the latest published release on `main` receives security fixes and updates.

| Version | Supported |
|---|---|
| Latest (`0.4.x` / `0.3.x`) | Yes |
| Older releases | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Use **GitHub Private Vulnerability Reporting** directly from the repository’s **Security → Advisories → Report a vulnerability** page.

Please include:
- A clear description of the issue and affected component (student Axum server, SEB config/validation, WebAssembly code runner, AI provider integration, offline `.consegna` verification, or updater).
- Minimal reproduction steps or proof-of-concept.
- Potential impact (e.g., student-to-teacher privilege boundary `G1`, sandbox escape `I20`/`I33`, secret disclosure `I6`/`I24`/`I32`).

We aim to acknowledge reports within 72 hours and publish a fix as soon as verified.

## Security Architecture & Invariants

SafeGrade maintains a formal threat model and enforced security invariants (`I1–I34`, `G1–G3`) documented in [THREAT-MODEL.md](./THREAT-MODEL.md):

- **Strict surface separation (`G1`):** The student HTTP server (`Axum`) never exposes admin endpoints, teacher API keys, or SEB quit passwords.
- **Zero student code on the teacher host (`I20`, `I33`):** All programming languages execute 100% client-side in sandboxed iframes (opaque origin) or network-locked Web Workers (`connect-src 'none'`, zero `eval`).
- **No plaintext secrets in SQLite (`I6`, `I24`, `I32`):** Teacher AI API keys live exclusively in the OS keychain/credential manager; SEB quit passwords are stored only as SHA-256 hashes in SQLite and kept in RAM strictly while a session is live.
- **Supply-chain & distribution verification (`I22`, `I34`):** All bundled/optional runtimes and sidecar binaries are SHA-256 verified before extraction; in-app updates require mandatory Ed25519 signature verification; release artifacts ship with `SHA256SUMS.txt` and GitHub SLSA Build Provenance Attestations.
