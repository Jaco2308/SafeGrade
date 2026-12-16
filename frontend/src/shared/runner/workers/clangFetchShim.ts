/**
 * ESM prelude module imported BEFORE `clang-bundle.js` inside `clangWorker.ts`.
 *
 * `@yowasp/clang` captures `globalThis.fetch` at top-level module evaluation time
 * (`fetch2 = globalThis.fetch`). Installing this shim in an earlier ES import
 * guarantees every LLVM `.wasm` and `llvm-resources.tar` read is served strictly
 * from transferred in-memory ArrayBuffers with zero network access.
 */

const memoryFiles = new Map<string, Uint8Array>();

export function registerClangMemoryFiles(files: Record<string, ArrayBuffer>): void {
  memoryFiles.clear();
  for (const [name, buf] of Object.entries(files)) {
    memoryFiles.set(name, new Uint8Array(buf));
  }
}

function resolveMemoryFile(input: RequestInfo | URL): { name: string; bytes: Uint8Array } | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const clean = raw.split("?")[0].split("#")[0];
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const bytes = memoryFiles.get(base);
  if (!bytes) return null;
  return { name: base, bytes };
}

globalThis.fetch = async function safeGradeClangMemoryFetch(
  input: RequestInfo | URL
): Promise<Response> {
  const hit = resolveMemoryFile(input);
  if (!hit) {
    throw new TypeError("Accesso alla rete disabilitato nella sandbox C/C++.");
  }
  const contentType = hit.name.endsWith(".wasm")
    ? "application/wasm"
    : "application/octet-stream";
  const copy = new Uint8Array(hit.bytes.byteLength);
  copy.set(hit.bytes);
  return new Response(copy, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-length": String(copy.byteLength),
    },
  });
};
