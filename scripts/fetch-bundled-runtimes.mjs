#!/usr/bin/env node
/**
 * Scarica, verifica (SHA-256 pinnato) e pre-comprime (.br + .gz) i runtime WASM
 * integrati in SafeGrade (Opzione 2: quickjs, sqlite, php+mysql-on-sqlite, python+sqlite3)
 * dentro src-tauri/resources/runtimes/.
 *
 * Idempotente: se i file con hash atteso sono già presenti non riscarica nulla.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_ROOT = path.join(ROOT, "src-tauri", "resources", "runtimes");
const VENDOR_ROOT = path.join(ROOT, "frontend", "runner-vendor");
const STAMP_FILE = path.join(OUT_ROOT, ".manifest-stamp.json");

const ALLOWED_HOSTS = new Set([
  "registry.npmjs.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "cdn.jsdelivr.net",
]);

const SOURCES = {
  quickjs: {
    url: "https://registry.npmjs.org/@jitl/quickjs-wasmfile-release-sync/-/quickjs-wasmfile-release-sync-0.32.0.tgz",
    sha256: "8459053841d6b053207b70287b5a6d762fd5608a3908b40956c5aa3178dcf9c8",
    maxBytes: 2 * 1024 * 1024,
  },
  sqlite: {
    url: "https://registry.npmjs.org/@sqlite.org/sqlite-wasm/-/sqlite-wasm-3.55.0-build1.tgz",
    sha256: "cb8a26df81c9f9673922d58c09af23454ca6c38a4f0910db09ce38d5f3c1cacb",
    maxBytes: 5 * 1024 * 1024,
  },
  php83: {
    url: "https://registry.npmjs.org/@php-wasm/web-8-3/-/web-8-3-3.1.68.tgz",
    sha256: "87c649208c8951a45378d4357f687cbc8c325bd491f58a7df85849351c15e165",
    maxBytes: 30 * 1024 * 1024,
  },
  wpSqlite: {
    url: "https://github.com/WordPress/sqlite-database-integration/releases/download/v3.2.1/plugin-sqlite-database-integration.zip",
    sha256: "945a66a5cab91a45c85941ed217e3b6780a00f3a64f513394f125dabaa4b1868",
    maxBytes: 2 * 1024 * 1024,
  },
  pyodide: {
    url: "https://registry.npmjs.org/pyodide/-/pyodide-0.29.5.tgz",
    sha256: "6749b10ee515a1458ecea36d860c8ce2a48366e85b3f92d749ad1840e4aff181",
    maxBytes: 15 * 1024 * 1024,
  },
  pySqliteWhl: {
    url: "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/sqlite3-1.0.0-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
    sha256: "3d64fee45743c2d9662110709086b342a226389253b0ea7f531a92845b008fea",
    maxBytes: 3 * 1024 * 1024,
  },
  clangBundleJs: {
    url: "https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/gen/bundle.js",
    sha256: "d0af4569bff0c5b50fa51916ebec3d8ec1f7e8721adadbcbb43207434e4305eb",
    maxBytes: 1 * 1024 * 1024,
  },
  v86: {
    url: "https://registry.npmjs.org/v86/-/v86-0.5.494.tgz",
    sha256: "dca62ce13eed80cb3733251103c3770d3ef6e778bdff73cde429b885efef95d4",
    maxBytes: 25 * 1024 * 1024,
  },
};

const EXPECTED_FILES = [
  "quickjs/emscripten-module.wasm",
  "sqlite/sqlite3.wasm",
  "php/php_8_3.wasm",
  "php/mysql-on-sqlite.json",
  "python/pyodide.asm.wasm",
  "python/python_stdlib.zip",
  "python/pyodide-lock.json",
  "python/sqlite3-1.0.0-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
];

const EXPECTED_VENDOR_FILES = [
  "quickjs-emscripten-module.mjs",
  "quickjs-ffi.mjs",
  "php_8_3.js",
  "pyodide.mjs",
  "pyodide.asm.js",
  "clang/clang-bundle.js",
  "v86/libv86.mjs",
];

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function manifestStamp() {
  return sha256Hex(
    Buffer.from(JSON.stringify({ SOURCES, EXPECTED_FILES, EXPECTED_VENDOR_FILES }))
  );
}

function isAlreadyUpToDate() {
  if (!fs.existsSync(STAMP_FILE)) return false;
  try {
    const stamp = JSON.parse(fs.readFileSync(STAMP_FILE, "utf8"));
    if (stamp.hash !== manifestStamp()) return false;
    for (const rel of EXPECTED_FILES) {
      if (!fs.existsSync(path.join(OUT_ROOT, `${rel}.br`))) {
        return false;
      }
    }
    for (const v of EXPECTED_VENDOR_FILES) {
      if (!fs.existsSync(path.join(VENDOR_ROOT, v))) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function loadExtraCa() {
  const certPath = process.env.NODE_EXTRA_CA_CERTS || process.env.SSL_CERT_FILE;
  if (!certPath || !fs.existsSync(certPath)) return undefined;
  return [...tls.rootCertificates, fs.readFileSync(certPath, "utf8")];
}

const CUSTOM_CA = loadExtraCa();

function httpsGetOnce(urlStr, maxBytes, name) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      {
        ca: CUSTOM_CA,
        headers: { "User-Agent": "SafeGrade-Runtime-Fetcher/1.0" },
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
          reject(new Error(`HTTP ${status} scaricando ${name} (${urlStr})`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(
              new Error(`Archivio ${name} supera il limite di ${maxBytes} byte`)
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

async function fetchVerifiedBytes(name, spec) {
  let currentUrl = spec.url;
  for (let hop = 0; hop <= 5; hop += 1) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`Host non consentito per ${name}: ${parsed.hostname}`);
    }
    const result = await httpsGetOnce(currentUrl, spec.maxBytes, name);
    if ("redirect" in result) {
      if (!result.redirect) throw new Error(`Redirect senza Location per ${name}`);
      currentUrl = new URL(result.redirect, currentUrl).toString();
      continue;
    }
    const buf = result.buffer;
    const actual = sha256Hex(buf);
    if (actual !== spec.sha256) {
      throw new Error(
        `SHA-256 non corrispondente per ${name}: atteso ${spec.sha256}, ricevuto ${actual}`
      );
    }
    return buf;
  }
  throw new Error(`Troppi redirect scaricando ${name}`);
}

/**
 * Pure-JS minimal POSIX USTAR tar extractor (works identically on macOS and Windows without external tools).
 */
function extractTarEntries(tarBuf, wantedPaths) {
  const wanted = new Set(wantedPaths);
  const found = new Map();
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

    if ((typeFlag === "0" || typeFlag === "\0") && wanted.has(fullName)) {
      found.set(fullName, Buffer.from(tarBuf.subarray(dataStart, dataEnd)));
    }
    offset = paddedNext;
  }

  for (const w of wantedPaths) {
    if (!found.has(w)) {
      throw new Error(`Voce attesa mancante nell’archivio tar: ${w}`);
    }
  }
  return found;
}

/**
 * Pure-JS minimal ZIP central-directory extractor (handles STORE & DEFLATE, zero external tools on Windows/macOS).
 */
function extractZipPrefixEntries(zipBuf, prefix) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("ZIP non valido (EOCD mancante)");

  const cdCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const files = {};
  let pos = cdOffset;
  for (let idx = 0; idx < cdCount; idx += 1) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("ZIP non valido (firma central directory)");
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name.startsWith(prefix) || name.endsWith("/")) continue;
    const rel = name.slice(prefix.length);
    if (rel.includes("..") || rel.startsWith("/") || !rel.endsWith(".php")) continue;

    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Local header ZIP non valido per ${name}`);
    }
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compBytes = zipBuf.subarray(dataStart, dataStart + compSize);
    let plain;
    if (method === 0) {
      plain = Buffer.from(compBytes);
    } else if (method === 8) {
      plain = zlib.inflateRawSync(compBytes);
    } else {
      throw new Error(`Metodo compressione ZIP non supportato (${method}) per ${name}`);
    }
    files[rel] = plain.toString("utf8");
  }
  return files;
}

function writePrecompressed(relPath, rawBytes) {
  const fullBase = path.join(OUT_ROOT, relPath);
  fs.mkdirSync(path.dirname(fullBase), { recursive: true });

  const br = zlib.brotliCompressSync(rawBytes, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
    },
  });

  fs.writeFileSync(`${fullBase}.br`, br);
  if (fs.existsSync(`${fullBase}.gz`)) {
    fs.unlinkSync(`${fullBase}.gz`);
  }
  return {
    relPath,
    rawBytes: rawBytes.length,
    brBytes: br.length,
    sha256: sha256Hex(rawBytes),
  };
}

async function main() {
  if (!process.argv.includes("--force") && isAlreadyUpToDate()) {
    console.log("SafeGrade runtimes: già aggiornati e verificati.");
    return;
  }

  console.log("SafeGrade runtimes: download e verifica SHA-256 dei pacchetti integrati...");
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  fs.mkdirSync(VENDOR_ROOT, { recursive: true });

  const [
    quickjsTgz,
    sqliteTgz,
    php83Tgz,
    wpSqliteZip,
    pyodideTgz,
    pySqliteWhl,
    clangBundleJs,
    v86Tgz,
  ] = await Promise.all([
    fetchVerifiedBytes("quickjs", SOURCES.quickjs),
    fetchVerifiedBytes("sqlite", SOURCES.sqlite),
    fetchVerifiedBytes("php83", SOURCES.php83),
    fetchVerifiedBytes("wpSqlite", SOURCES.wpSqlite),
    fetchVerifiedBytes("pyodide", SOURCES.pyodide),
    fetchVerifiedBytes("pySqliteWhl", SOURCES.pySqliteWhl),
    fetchVerifiedBytes("clangBundleJs", SOURCES.clangBundleJs),
    fetchVerifiedBytes("v86", SOURCES.v86),
  ]);

  const stats = [];

  // 1. QuickJS WASM + JS glue
  const qjsEntries = extractTarEntries(zlib.gunzipSync(quickjsTgz), [
    "package/dist/emscripten-module.wasm",
    "package/dist/emscripten-module.browser.mjs",
    "package/dist/ffi.mjs",
  ]);
  stats.push(
    writePrecompressed("quickjs/emscripten-module.wasm", qjsEntries.get("package/dist/emscripten-module.wasm"))
  );
  fs.writeFileSync(
    path.join(VENDOR_ROOT, "quickjs-emscripten-module.mjs"),
    qjsEntries.get("package/dist/emscripten-module.browser.mjs")
  );
  fs.writeFileSync(
    path.join(VENDOR_ROOT, "quickjs-ffi.mjs"),
    qjsEntries.get("package/dist/ffi.mjs")
  );

  // 2. SQLite WASM
  const sqEntries = extractTarEntries(zlib.gunzipSync(sqliteTgz), [
    "package/dist/sqlite3.wasm",
  ]);
  stats.push(
    writePrecompressed("sqlite/sqlite3.wasm", sqEntries.get("package/dist/sqlite3.wasm"))
  );

  // 3. PHP 8.3 Asyncify WASM + JS loader + WordPress mysql-on-sqlite pure-PHP AST engine
  const phpEntries = extractTarEntries(zlib.gunzipSync(php83Tgz), [
    "package/asyncify/8_3_37/php_8_3.wasm",
    "package/asyncify/php_8_3.js",
  ]);
  stats.push(
    writePrecompressed("php/php_8_3.wasm", phpEntries.get("package/asyncify/8_3_37/php_8_3.wasm"))
  );
  fs.writeFileSync(
    path.join(VENDOR_ROOT, "php_8_3.js"),
    phpEntries.get("package/asyncify/php_8_3.js")
  );

  const wpDbFiles = extractZipPrefixEntries(
    wpSqliteZip,
    "plugin-sqlite-database-integration/wp-includes/database/"
  );
  if (!wpDbFiles["load.php"] || !wpDbFiles["sqlite/class-wp-mysql-on-sqlite.php"]) {
    throw new Error("Struttura WordPress mysql-on-sqlite non valida.");
  }
  stats.push(
    writePrecompressed(
      "php/mysql-on-sqlite.json",
      Buffer.from(JSON.stringify(wpDbFiles), "utf8")
    )
  );

  // 4. Pyodide 0.29.5 + JS loader + sqlite3 wheel
  const pyEntries = extractTarEntries(zlib.gunzipSync(pyodideTgz), [
    "package/pyodide.asm.wasm",
    "package/python_stdlib.zip",
    "package/pyodide-lock.json",
    "package/pyodide.mjs",
    "package/pyodide.asm.js",
  ]);
  stats.push(
    writePrecompressed("python/pyodide.asm.wasm", pyEntries.get("package/pyodide.asm.wasm"))
  );
  stats.push(
    writePrecompressed("python/python_stdlib.zip", pyEntries.get("package/python_stdlib.zip"))
  );
  stats.push(
    writePrecompressed("python/pyodide-lock.json", pyEntries.get("package/pyodide-lock.json"))
  );
  stats.push(
    writePrecompressed(
      "python/sqlite3-1.0.0-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
      pySqliteWhl
    )
  );
  fs.writeFileSync(path.join(VENDOR_ROOT, "pyodide.mjs"), pyEntries.get("package/pyodide.mjs"));
  fs.writeFileSync(path.join(VENDOR_ROOT, "pyodide.asm.js"), pyEntries.get("package/pyodide.asm.js"));

  // 5. Optional pack JS glue for Clang C/C++ and v86 C POSIX in isolated subdirs
  fs.mkdirSync(path.join(VENDOR_ROOT, "clang"), { recursive: true });
  fs.writeFileSync(path.join(VENDOR_ROOT, "clang/clang-bundle.js"), clangBundleJs);
  const v86Entries = extractTarEntries(zlib.gunzipSync(v86Tgz), [
    "package/build/libv86.mjs",
  ]);
  fs.mkdirSync(path.join(VENDOR_ROOT, "v86"), { recursive: true });
  fs.writeFileSync(path.join(VENDOR_ROOT, "v86/libv86.mjs"), v86Entries.get("package/build/libv86.mjs"));
  for (const stale of ["clang-bundle.js", "teavm-runtime.js"]) {
    const stalePath = path.join(VENDOR_ROOT, stale);
    if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
  }

  fs.writeFileSync(
    STAMP_FILE,
    JSON.stringify({ hash: manifestStamp(), generated_at: new Date().toISOString(), stats }, null, 2) + "\n"
  );

  let totalBr = 0;
  for (const s of stats) {
    totalBr += s.brBytes;
    console.log(
      `  ✓ ${s.relPath}: raw=${(s.rawBytes / 1024).toFixed(0)} KB, br=${(s.brBytes / 1024).toFixed(0)} KB`
    );
  }
  console.log(
    `Totale runtime integrati (Brotli): ${(totalBr / 1024 / 1024).toFixed(2)} MB`
  );
}

main().catch((err) => {
  console.error("Errore fetch-bundled-runtimes:", err);
  process.exit(1);
});
