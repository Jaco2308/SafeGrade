#!/usr/bin/env node
/**
 * Scarica e verifica (SHA-256 pinnato) il binario ufficiale `cloudflared`
 * come sidecar Tauri (`src-tauri/binaries/cloudflared-<target-triple>`).
 *
 * Sicurezza (`THREAT-MODEL.md` I22 / I26):
 * - Solo HTTPS su host GitHub ufficiali in allowlist
 * - Limite dimensione streaming (80 MB)
 * - Verifica SHA-256 esatta prima dell'estrazione/scrittura
 * - Estrazione tar.gz in puro JS (zero shell o dipendenze esterne)
 * - Idempotente via stamp con hash del binario finale
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN_DIR = path.join(ROOT, "src-tauri", "binaries");
const STAMP_FILE = path.join(BIN_DIR, ".cloudflared-stamp.json");

const CLOUDFLARED_VERSION = "2026.12.0";
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;

const ALLOWED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const TARGETS = {
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    outName: "cloudflared-aarch64-apple-darwin",
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-arm64.tgz`,
    sha256: "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60",
    archiveKind: "tgz",
    tarEntry: "cloudflared",
    executable: true,
  },
  "darwin-x64": {
    triple: "x86_64-apple-darwin",
    outName: "cloudflared-x86_64-apple-darwin",
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-amd64.tgz`,
    sha256: "09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7",
    archiveKind: "tgz",
    tarEntry: "cloudflared",
    executable: true,
  },
  "win32-x64": {
    triple: "x86_64-pc-windows-msvc",
    outName: "cloudflared-x86_64-pc-windows-msvc.exe",
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-windows-amd64.exe`,
    sha256: "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
    archiveKind: "raw",
    tarEntry: null,
    executable: false,
  },
  "linux-x64": {
    triple: "x86_64-unknown-linux-gnu",
    outName: "cloudflared-x86_64-unknown-linux-gnu",
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
    sha256: "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef",
    archiveKind: "raw",
    tarEntry: null,
    executable: true,
  },
};

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function loadExtraCa() {
  const certPath = process.env.NODE_EXTRA_CA_CERTS || process.env.SSL_CERT_FILE;
  if (!certPath || !fs.existsSync(certPath)) return undefined;
  return [...tls.rootCertificates, fs.readFileSync(certPath, "utf8")];
}

const CUSTOM_CA = loadExtraCa();

function httpsGetOnce(urlStr, maxBytes) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      {
        ca: CUSTOM_CA,
        headers: { "User-Agent": "SafeGrade-Sidecar-Fetcher/1.0" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ redirect: res.headers.location || null });
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} scaricando cloudflared (${urlStr})`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(
              new Error(`Archivio cloudflared supera il limite di ${maxBytes} byte`)
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ buffer: Buffer.concat(chunks, total) }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
  });
}

async function fetchVerifiedBytes(spec) {
  let currentUrl = spec.url;
  for (let hop = 0; hop <= 5; hop += 1) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`Host non consentito per cloudflared: ${parsed.hostname}`);
    }
    const result = await httpsGetOnce(currentUrl, MAX_DOWNLOAD_BYTES);
    if ("redirect" in result) {
      if (!result.redirect) {
        throw new Error("Redirect senza header Location scaricando cloudflared");
      }
      currentUrl = new URL(result.redirect, currentUrl).toString();
      continue;
    }
    const buf = result.buffer;
    const actual = sha256Hex(buf);
    if (actual !== spec.sha256) {
      throw new Error(
        `SHA-256 cloudflared non corrispondente: atteso ${spec.sha256}, ricevuto ${actual}`
      );
    }
    return buf;
  }
  throw new Error("Troppi redirect scaricando cloudflared");
}

/**
 * Pure-JS POSIX USTAR tar extractor for a single allowlisted member.
 */
function extractSingleTarEntry(tarBuf, wantedName) {
  let offset = 0;
  let pendingLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const typeFlag = String.fromCharCode(header[156]);
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedNext = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      pendingLongName = tarBuf.subarray(dataStart, dataEnd).toString("utf8").replace(/\0.*$/, "");
      offset = paddedNext;
      continue;
    }

    const fullName = (
      pendingLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)
    ).replace(/^\.\//, "");
    pendingLongName = null;

    if ((typeFlag === "0" || typeFlag === "\0") && fullName === wantedName) {
      return Buffer.from(tarBuf.subarray(dataStart, dataEnd));
    }
    offset = paddedNext;
  }

  throw new Error(`Voce '${wantedName}' non trovata nell’archivio tar di cloudflared.`);
}

function resolveTargetKey() {
  const argIdx = process.argv.indexOf("--target");
  if (argIdx >= 0 && process.argv[argIdx + 1]) {
    return process.argv[argIdx + 1];
  }
  return `${process.platform}-${process.arch}`;
}

function isUpToDate(targetKey, spec, outPath) {
  if (!fs.existsSync(STAMP_FILE) || !fs.existsSync(outPath)) return false;
  try {
    const stamp = JSON.parse(fs.readFileSync(STAMP_FILE, "utf8"));
    const rec = stamp?.[targetKey];
    if (!rec || rec.version !== CLOUDFLARED_VERSION || rec.source_sha256 !== spec.sha256) {
      return false;
    }
    const existing = fs.readFileSync(outPath);
    return sha256Hex(existing) === rec.binary_sha256;
  } catch {
    return false;
  }
}

async function fetchSingleTarget(targetKey, force) {
  const spec = TARGETS[targetKey];
  if (!spec) {
    throw new Error(
      `Target non supportato per il sidecar cloudflared: ${targetKey}. Supportati: ${Object.keys(TARGETS).join(", ")}, darwin-universal`
    );
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const outPath = path.join(BIN_DIR, spec.outName);

  if (!force && isUpToDate(targetKey, spec, outPath)) {
    console.log(`SafeGrade cloudflared (${CLOUDFLARED_VERSION}, ${spec.triple}): già aggiornato e verificato.`);
    return outPath;
  }

  console.log(
    `SafeGrade cloudflared: download e verifica SHA-256 (${CLOUDFLARED_VERSION}, ${spec.triple})...`
  );
  const rawDownload = await fetchVerifiedBytes(spec);

  let binaryBuf;
  if (spec.archiveKind === "tgz") {
    const tarBuf = zlib.gunzipSync(rawDownload);
    binaryBuf = extractSingleTarEntry(tarBuf, spec.tarEntry);
  } else {
    binaryBuf = rawDownload;
  }

  const tmpPath = `${outPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, binaryBuf);
  if (spec.executable && process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
  }
  fs.renameSync(tmpPath, outPath);

  let stamp = {};
  try {
    if (fs.existsSync(STAMP_FILE)) {
      stamp = JSON.parse(fs.readFileSync(STAMP_FILE, "utf8"));
    }
  } catch {
    stamp = {};
  }

  const binarySha = sha256Hex(binaryBuf);
  stamp[targetKey] = {
    version: CLOUDFLARED_VERSION,
    triple: spec.triple,
    out_name: spec.outName,
    source_sha256: spec.sha256,
    binary_sha256: binarySha,
    bytes: binaryBuf.length,
    generated_at: new Date().toISOString(),
  };
  fs.writeFileSync(STAMP_FILE, JSON.stringify(stamp, null, 2) + "\n");

  console.log(
    `  ✓ ${spec.outName}: ${(binaryBuf.length / 1024 / 1024).toFixed(2)} MB (SHA-256 ${binarySha.slice(0, 12)}…)`
  );
  return outPath;
}

async function main() {
  const targetKey = resolveTargetKey();
  const force = process.argv.includes("--force");

  if (targetKey === "darwin-universal") {
    const armPath = await fetchSingleTarget("darwin-arm64", force);
    const x64Path = await fetchSingleTarget("darwin-x64", force);
    const univPath = path.join(BIN_DIR, "cloudflared-universal-apple-darwin");
    execFileSync("lipo", ["-create", armPath, x64Path, "-output", univPath], { stdio: "inherit" });
    fs.chmodSync(univPath, 0o755);
    const univSha = sha256Hex(fs.readFileSync(univPath));
    console.log(
      `  ✓ cloudflared-universal-apple-darwin (lipo arm64+x86_64, SHA-256 ${univSha.slice(0, 12)}…)`
    );
    return;
  }

  await fetchSingleTarget(targetKey, force);
}

main().catch((err) => {
  console.error("Errore fetch-cloudflared:", err);
  process.exit(1);
});
