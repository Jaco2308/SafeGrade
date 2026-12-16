import { invoke } from "@tauri-apps/api/core";
import type { RunnerProgressCallback, RunnerSurface, RuntimePackId } from "./types";

export const PACK_FILES: Record<RuntimePackId, readonly string[]> = {
  quickjs: ["emscripten-module.wasm"],
  sqlite: ["sqlite3.wasm"],
  php: ["php_8_3.wasm", "mysql-on-sqlite.json"],
  python: [
    "pyodide.asm.wasm",
    "python_stdlib.zip",
    "pyodide-lock.json",
    "sqlite3-1.0.0-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
  ],
  clang: [
    "llvm-resources.tar",
    "llvm.core.wasm",
    "llvm.core2.wasm",
    "llvm.core3.wasm",
    "llvm.core4.wasm",
  ],
  java: [
    "compiler.wasm",
    "compile-classlib-teavm.bin",
    "runtime-classlib-teavm.bin",
  ],
  c_posix: [
    "v86.wasm",
    "seabios.bin",
    "vgabios.bin",
    "bzImage",
    "initramfs.cpio.gz",
  ],
};

const packCache = new Map<string, Uint8Array>();

function cacheKey(surface: RunnerSurface, packId: RuntimePackId, file: string): string {
  const prefix = surface.kind === "exam" ? `exam:${surface.sessionToken}` : "admin";
  return `${prefix}:${packId}:${file}`;
}

async function fetchExamFileWithRetry(
  url: string,
  onChunk?: (loaded: number, total?: number) => void
): Promise<Uint8Array> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const resp = await fetch(url, { credentials: "same-origin" });
      if (resp.status === 503 || resp.status === 429) {
        const retryAfterSec = Number(resp.headers.get("retry-after") || "2");
        const delay = Math.min(6000, Math.max(1000, retryAfterSec * 1000));
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      if (resp.status === 403) {
        const body = await resp.json().catch(() => null);
        throw new Error(
          body?.message || "L’esecuzione per questo linguaggio è stata disabilitata dal docente."
        );
      }
      if (resp.status === 404) {
        const body = await resp.json().catch(() => null);
        throw new Error(
          body?.message || "Pacchetto compilatore non installato sul computer del docente."
        );
      }
      if (!resp.ok) {
        throw new Error(`Errore HTTP ${resp.status} durante il caricamento del compilatore.`);
      }

      const contentLength = Number(resp.headers.get("content-length") || "0") || undefined;
      if (!resp.body) {
        const buf = new Uint8Array(await resp.arrayBuffer());
        onChunk?.(buf.byteLength, buf.byteLength);
        return buf;
      }

      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.byteLength;
          onChunk?.(loaded, contentLength);
        }
      }
      const merged = new Uint8Array(loaded);
      let offset = 0;
      for (const ch of chunks) {
        merged.set(ch, offset);
        offset += ch.byteLength;
      }
      return merged;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // Do not retry explicit policy/missing errors.
      if (
        lastError.message.includes("disabilitata") ||
        lastError.message.includes("non installato")
      ) {
        throw lastError;
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }

  throw lastError ?? new Error("Impossibile caricare i file del compilatore.");
}

async function loadSingleAsset(
  surface: RunnerSurface,
  packId: RuntimePackId,
  file: string,
  onChunk?: (loaded: number, total?: number) => void
): Promise<Uint8Array> {
  const key = cacheKey(surface, packId, file);
  const cached = packCache.get(key);
  if (cached) {
    onChunk?.(cached.byteLength, cached.byteLength);
    return cached;
  }

  let data: Uint8Array;
  if (surface.kind === "exam") {
    const url = `/exam/${encodeURIComponent(surface.sessionToken)}/runtimes/${packId}/${file}`;
    data = await fetchExamFileWithRetry(url, onChunk);
  } else {
    const raw = await invoke<ArrayBuffer>("read_runtime_asset", {
      packId,
      relativePath: file,
    });
    data = new Uint8Array(raw);
    onChunk?.(data.byteLength, data.byteLength);
  }

  packCache.set(key, data);
  return data;
}

/**
 * Loads every file belonging to a runtime pack, returning fresh transferable ArrayBuffer copies
 * so cached bytes remain intact if a worker is terminated and recreated.
 */
export async function loadRuntimePackBuffers(
  surface: RunnerSurface,
  packId: RuntimePackId,
  onProgress?: RunnerProgressCallback
): Promise<{ files: Record<string, ArrayBuffer>; transferables: ArrayBuffer[] }> {
  const fileNames = PACK_FILES[packId];
  const files: Record<string, ArrayBuffer> = {};
  const transferables: ArrayBuffer[] = [];

  for (let i = 0; i < fileNames.length; i += 1) {
    const name = fileNames[i];
    const basePct = Math.round((i / fileNames.length) * 100);
    onProgress?.({
      stage: "loading",
      percent: basePct,
      message: `Caricamento compilatore (${i + 1}/${fileNames.length})…`,
    });

    const bytes = await loadSingleAsset(surface, packId, name, (loaded, total) => {
      if (total && total > 0) {
        const fileFrac = Math.min(1, loaded / total);
        const pct = Math.min(99, Math.round(((i + fileFrac) / fileNames.length) * 100));
        onProgress?.({
          stage: "loading",
          percent: pct,
          message: `Caricamento compilatore ${pct}%…`,
        });
      }
    });

    const copy = bytes.slice().buffer;
    files[name] = copy;
    transferables.push(copy);
  }

  onProgress?.({
    stage: "loading",
    percent: 100,
    message: "Avvio ambiente di esecuzione…",
  });

  return { files, transferables };
}
