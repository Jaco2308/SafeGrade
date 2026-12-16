#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Uso: ./scripts/release.sh <versione>   (es. ./scripts/release.sh 0.2.0)" >&2
  exit 1
fi

VERSION="$1"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Errore: la versione deve avere formato SemVer X.Y.Z (es. 0.2.0)." >&2
  exit 1
fi

TAG="v${VERSION}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Errore: la working tree Git ha modifiche non committate. Fai prima git commit." >&2
  exit 1
fi

if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "Errore: il tag $TAG esiste già." >&2
  exit 1
fi

echo "==> Aggiornamento versione a $VERSION..."
node -e '
  const fs = require("fs");
  const ver = process.argv[1];

  for (const file of ["package.json", "src-tauri/tauri.conf.json"]) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.version = ver;
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  }

  const cargoPath = "src-tauri/Cargo.toml";
  const cargo = fs.readFileSync(cargoPath, "utf8");
  const updated = cargo.replace(/^version = "[^"]+"$/m, `version = "${ver}"`);
  if (cargo === updated && !cargo.includes(`version = "${ver}"`)) {
    throw new Error("Impossibile aggiornare version in src-tauri/Cargo.toml");
  }
  fs.writeFileSync(cargoPath, updated);
' "$VERSION"

echo "==> Aggiornamento lockfile e verifiche locali..."
npm install --package-lock-only --silent
npm run fetch:runtimes
npm run fetch:cloudflared
npm run typecheck
npm run build:all
if find dist -name "*.map" | grep -q .; then
  echo "Errore: trovati file .map in dist/" >&2
  exit 1
fi
if [[ -f "${HALLMARK_SLOPLINT:-$HOME/.gemini/config/skills/hallmark/scripts/sloplint.mjs}" ]]; then
  npm run lint:hallmark
fi

(cd src-tauri && if [[ -n "${SSL_CERT_FILE:-}" ]]; then CARGO_HTTP_CAINFO="$SSL_CERT_FILE" cargo test; else cargo test; fi)

echo "==> Commit, tag $TAG e push su GitHub..."
git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json
git commit -m "release: ${TAG}"
git tag -a "$TAG" -m "SafeGrade ${TAG}"
git push origin HEAD
git push origin "$TAG"
if git remote get-url private >/dev/null 2>&1; then
  echo "==> Sincronizzazione repo privata (backup)..."
  git push private HEAD
  git push private "$TAG"
fi

echo ""
if command -v gh >/dev/null 2>&1; then
  echo "==> Avvio workflow Release su main (cache Rust condivisa tra release)..."
  gh workflow run release.yml --ref main -f target=all -f release_tag="$TAG"
  echo "Fatto! Tag ${TAG} inviato e build macOS Universal + Windows + Linux avviata su GitHub Actions."
  echo "Monitora lo stato con: gh run watch"
else
  echo "Fatto! Tag ${TAG} inviato su GitHub."
  echo "Avvia ora 'Release SafeGrade (macOS Universal + Windows + Linux)' da GitHub Actions su main con release_tag=${TAG}."
fi
