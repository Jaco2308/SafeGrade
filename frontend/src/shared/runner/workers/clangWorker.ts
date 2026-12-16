// CRITICAL: clangFetchShim MUST be imported BEFORE clang-bundle.js so
// @yowasp/runtime captures our hermetic in-memory fetch at module evaluation time.
import { registerClangMemoryFiles } from "./clangFetchShim";
import { commands, Exit, type YowaspTree } from "../../../../runner-vendor/clang/clang-bundle.js";
import { readLineFromSab } from "../interactiveStdin";
import { MAX_OUTPUT_BYTES, truncateOutput, type RunResult } from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

lockdownWorkerNetwork(true);

const SG_STDIO_INIT_C = `#include <stdio.h>
__attribute__((constructor))
static void __safegrade_unbuffer_stdio(void) {
  setvbuf(stdout, (char *)0, _IONBF, 0);
}
`;

const SG_STDIO_INIT_CPP = `#include <cstdio>
__attribute__((constructor))
static void __safegrade_unbuffer_stdio(void) {
  std::setvbuf(stdout, nullptr, _IONBF, 0);
}
`;

let clangReady = false;
let cachedCompileKey: string | null = null;
let cachedWasmBinary: Uint8Array | null = null;
let cachedWarnings = "";

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

class WasiExit extends Error {
  code: number;
  constructor(code: number) {
    super(`WASI exit ${code}`);
    this.code = code;
  }
}

class WasiNeedsInput extends Error {
  constructor() {
    super("WASI needs interactive stdin");
  }
}

function splitStdinLines(raw: string): string[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "\n") {
      lines.push(normalized.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < normalized.length) {
    lines.push(normalized.slice(start));
  }
  return lines;
}

/**
 * Minimal, self-contained in-memory WASI Preview 1 host for running compiled student C/C++ binaries.
 * Zero filesystem, zero network, hard output byte cap.
 */
async function runCompiledWasiBinary(
  runId: number,
  wasmBytes: Uint8Array,
  stdinText: string,
  interactive: boolean,
  stdinClosed: boolean,
  stdinBuffer?: SharedArrayBuffer
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  needsInput?: boolean;
}> {
  const encoder = new TextEncoder();
  const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
  const stderrDecoder = new TextDecoder("utf-8", { fatal: false });
  const preLines = splitStdinLines(stdinText);
  let preLineIdx = 0;
  let stdinBytes = new Uint8Array(0);
  let stdinOffset = 0;
  let stdinEof = false;

  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const argv = [encoder.encode("programma\0")];
  let memory: WebAssembly.Memory | null = null;

  const getView = (): DataView => {
    if (!memory) throw new Error("Memoria WASI non inizializzata.");
    return new DataView(memory.buffer);
  };
  const getU8 = (): Uint8Array => {
    if (!memory) throw new Error("Memoria WASI non inizializzata.");
    return new Uint8Array(memory.buffer);
  };

  const WASI_ESUCCESS = 0;
  const WASI_EBADF = 8;
  const WASI_EINVAL = 28;
  const WASI_ENOSYS = 52;
  const WASI_ESPIPE = 70;

  const wasiImports: WebAssembly.ModuleImports = {
    args_sizes_get(argcPtr: number, argvBufSizePtr: number) {
      const dv = getView();
      dv.setUint32(argcPtr, argv.length, true);
      const total = argv.reduce((acc, a) => acc + a.byteLength, 0);
      dv.setUint32(argvBufSizePtr, total, true);
      return WASI_ESUCCESS;
    },
    args_get(argvPtr: number, argvBufPtr: number) {
      const dv = getView();
      const u8 = getU8();
      let bufOff = argvBufPtr;
      for (let i = 0; i < argv.length; i += 1) {
        dv.setUint32(argvPtr + i * 4, bufOff, true);
        u8.set(argv[i], bufOff);
        bufOff += argv[i].byteLength;
      }
      return WASI_ESUCCESS;
    },
    environ_sizes_get(countPtr: number, bufSizePtr: number) {
      const dv = getView();
      dv.setUint32(countPtr, 0, true);
      dv.setUint32(bufSizePtr, 0, true);
      return WASI_ESUCCESS;
    },
    environ_get() {
      return WASI_ESUCCESS;
    },
    clock_res_get(_id: number, resPtr: number) {
      getView().setBigUint64(resPtr, 1_000_000n, true);
      return WASI_ESUCCESS;
    },
    clock_time_get(id: number, _precision: bigint, timePtr: number) {
      const ns =
        id === 0
          ? BigInt(Date.now()) * 1_000_000n
          : BigInt(Math.floor(performance.now() * 1_000_000));
      getView().setBigUint64(timePtr, ns, true);
      return WASI_ESUCCESS;
    },
    fd_fdstat_get(fd: number, statPtr: number) {
      if (fd > 2) return WASI_EBADF;
      const dv = getView();
      dv.setUint8(statPtr, 2); // CHARACTER_DEVICE
      dv.setUint16(statPtr + 2, 0, true);
      dv.setBigUint64(statPtr + 8, fd === 0 ? 2n : 64n, true);
      dv.setBigUint64(statPtr + 16, 0n, true);
      return WASI_ESUCCESS;
    },
    fd_fdstat_set_flags() {
      return WASI_ESUCCESS;
    },
    fd_prestat_get() {
      return WASI_EBADF;
    },
    fd_prestat_dir_name() {
      return WASI_EBADF;
    },
    fd_close(fd: number) {
      return fd <= 2 ? WASI_ESUCCESS : WASI_EBADF;
    },
    fd_seek() {
      return WASI_ESPIPE;
    },
    fd_read(fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number) {
      if (fd !== 0) return WASI_EBADF;
      const dv = getView();
      const u8 = getU8();
      if (stdinOffset >= stdinBytes.byteLength) {
        if (preLineIdx < preLines.length) {
          const nextLine = preLines[preLineIdx++];
          if (!stdinBuffer && interactive) {
            post({ type: "stdin-echo", runId, text: nextLine });
          }
          stdinBytes = encoder.encode(nextLine);
          stdinOffset = 0;
        } else if (stdinBuffer && !stdinEof) {
          const res = readLineFromSab(stdinBuffer, () => {
            post({ type: "stdin-request", runId });
          });
          if (res.status === "line") {
            stdinBytes = res.bytes;
            stdinOffset = 0;
          } else {
            stdinEof = true;
          }
        } else if (interactive && !stdinBuffer && !stdinClosed) {
          throw new WasiNeedsInput();
        }
      }
      let totalRead = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        const avail = stdinBytes.byteLength - stdinOffset;
        if (avail <= 0) break;
        const n = Math.min(len, avail);
        u8.set(stdinBytes.subarray(stdinOffset, stdinOffset + n), ptr);
        stdinOffset += n;
        totalRead += n;
      }
      dv.setUint32(nreadPtr, totalRead, true);
      return WASI_ESUCCESS;
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number) {
      if (fd !== 1 && fd !== 2) return WASI_EBADF;
      const dv = getView();
      const u8 = getU8();
      let totalWritten = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        const slice = u8.subarray(ptr, ptr + len);
        totalWritten += len;
        if (fd === 1) {
          if (stdoutBytes < MAX_OUTPUT_BYTES + 4096) {
            const text = stdoutDecoder.decode(slice, { stream: true });
            stdoutChunks.push(text);
            stdoutBytes += len;
            if (text) post({ type: "stdout-chunk", runId, text });
          } else {
            truncated = true;
          }
        } else {
          if (stderrBytes < MAX_OUTPUT_BYTES + 4096) {
            const text = stderrDecoder.decode(slice, { stream: true });
            stderrChunks.push(text);
            stderrBytes += len;
            if (text) post({ type: "stderr-chunk", runId, text });
          } else {
            truncated = true;
          }
        }
      }
      dv.setUint32(nwrittenPtr, totalWritten, true);
      return WASI_ESUCCESS;
    },
    random_get(bufPtr: number, bufLen: number) {
      const u8 = getU8();
      const slice = u8.subarray(bufPtr, bufPtr + bufLen);
      for (let off = 0; off < slice.byteLength; off += 65536) {
        crypto.getRandomValues(slice.subarray(off, Math.min(slice.byteLength, off + 65536)));
      }
      return WASI_ESUCCESS;
    },
    poll_oneoff() {
      return WASI_ENOSYS;
    },
    sched_yield() {
      return WASI_ESUCCESS;
    },
    path_open() {
      return WASI_ENOSYS;
    },
    fd_filestat_get() {
      return WASI_EINVAL;
    },
    proc_exit(code: number) {
      throw new WasiExit(code);
    },
  };

  const wasmCopy = new Uint8Array(wasmBytes.byteLength);
  wasmCopy.set(wasmBytes);
  const compiled = await WebAssembly.compile(wasmCopy);
  const instance = await WebAssembly.instantiate(compiled, {
    wasi_snapshot_preview1: wasiImports,
  });

  memory = instance.exports.memory as WebAssembly.Memory;
  const start = instance.exports._start;
  if (typeof start !== "function") {
    throw new Error("Il binario compilato non espone una funzione main().");
  }

  let exitCode = 0;
  let needsInput = false;
  try {
    (start as () => void)();
  } catch (err) {
    if (err instanceof WasiNeedsInput) {
      needsInput = true;
    } else if (err instanceof WasiExit) {
      exitCode = err.code;
    } else {
      exitCode = 1;
      stderrChunks.push(
        `\nErrore a tempo di esecuzione: ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }

  const outTail = stdoutDecoder.decode();
  if (outTail) {
    stdoutChunks.push(outTail);
    post({ type: "stdout-chunk", runId, text: outTail });
  }
  const errTail = stderrDecoder.decode();
  if (errTail) {
    stderrChunks.push(errTail);
    post({ type: "stderr-chunk", runId, text: errTail });
  }

  return {
    exitCode,
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
    truncated,
    needsInput,
  };
}

async function compileAndRun(
  runId: number,
  language: "c" | "cpp",
  code: string,
  stdin: string,
  interactive: boolean,
  stdinClosed: boolean,
  stdinBuffer?: SharedArrayBuffer
): Promise<RunResult> {
  if (!clangReady) {
    return {
      ok: false,
      stdout: "",
      stderr: "Compilatore C/C++ non inizializzato.",
      exitCode: 1,
      durationMs: 0,
    };
  }

  const startedAt = performance.now();
  const cacheKey = `${language}\0${code}`;
  let outBinary: Uint8Array;
  let warnings: string;

  if (cachedCompileKey === cacheKey && cachedWasmBinary) {
    outBinary = cachedWasmBinary;
    warnings = cachedWarnings;
  } else {
    const isCpp = language === "cpp";
    const srcName = isCpp ? "main.cpp" : "main.c";
    const initName = isCpp ? "__sg_stdio_init.cpp" : "__sg_stdio_init.c";
    const initSrc = isCpp ? SG_STDIO_INIT_CPP : SG_STDIO_INIT_C;
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const diagChunks: string[] = [];

    post({
      type: "progress",
      progress: {
        stage: "compiling",
        message: isCpp ? "Compilazione C++ (Clang)…" : "Compilazione C (Clang)…",
      },
    });

    const args = isCpp
      ? [
          "-std=c++17",
          "-fno-exceptions",
          "-Wall",
          "-Wextra",
          "-O0",
          srcName,
          initName,
          "-o",
          "out.wasm",
        ]
      : ["-std=c17", "-Wall", "-Wextra", "-O0", srcName, initName, "-lm", "-o", "out.wasm"];

    let filesOut: YowaspTree;
    try {
      const runner = isCpp ? commands["clang++"] : commands.clang;
      filesOut = await runner(
        args,
        { [srcName]: code, [initName]: initSrc },
        {
          stderr(bytes) {
            if (bytes) diagChunks.push(decoder.decode(bytes, { stream: true }));
          },
          stdout(bytes) {
            if (bytes) diagChunks.push(decoder.decode(bytes, { stream: true }));
          },
        }
      );
    } catch (err) {
      const diagText = diagChunks.join("");
      if (err instanceof Exit) {
        const errT = truncateOutput(diagText || `Compilazione fallita (codice ${err.code}).`);
        return {
          ok: false,
          stdout: "",
          stderr: errT.text,
          exitCode: err.code || 1,
          durationMs: Math.round(performance.now() - startedAt),
          truncated: errT.truncated,
        };
      }
      return {
        ok: false,
        stdout: "",
        stderr: diagText || (err instanceof Error ? err.message : String(err)),
        exitCode: 1,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }

    const compiled = filesOut["out.wasm"];
    if (!(compiled instanceof Uint8Array)) {
      const errT = truncateOutput(
        diagChunks.join("") || "La compilazione non ha prodotto un eseguibile."
      );
      return {
        ok: false,
        stdout: "",
        stderr: errT.text,
        exitCode: 1,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: errT.truncated,
      };
    }

    outBinary = compiled;
    warnings = diagChunks.join("").trim();
    cachedCompileKey = cacheKey;
    cachedWasmBinary = compiled;
    cachedWarnings = warnings;
  }

  post({
    type: "progress",
    progress: { stage: "running", message: "Esecuzione programma…" },
  });

  const runOut = await runCompiledWasiBinary(
    runId,
    outBinary,
    stdin,
    interactive,
    stdinClosed,
    stdinBuffer
  );
  if (runOut.needsInput) {
    const outT = truncateOutput(runOut.stdout);
    const errT = truncateOutput(runOut.stderr);
    return {
      ok: true,
      needsInput: true,
      stdout: outT.text,
      stderr: errT.text,
      exitCode: 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
  const combinedStderr = [warnings, runOut.stderr].filter(Boolean).join("\n");
  const outT = truncateOutput(runOut.stdout);
  const errT = truncateOutput(combinedStderr);

  return {
    ok: runOut.exitCode === 0,
    stdout: outT.text,
    stderr: errT.text,
    exitCode: runOut.exitCode,
    durationMs: Math.round(performance.now() - startedAt),
    truncated: runOut.truncated || outT.truncated || errT.truncated,
  };
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      registerClangMemoryFiles(msg.files);
      clangReady = true;
      cachedCompileKey = null;
      cachedWasmBinary = null;
      cachedWarnings = "";
      post({ type: "ready" });
    } catch (err) {
      post({
        type: "init-error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "run") {
    const lang = msg.language === "cpp" ? "cpp" : "c";
    const result = await compileAndRun(
      msg.runId,
      lang,
      msg.code,
      msg.stdin ?? "",
      Boolean(msg.interactive),
      Boolean(msg.stdinClosed),
      msg.interactive ? msg.stdinBuffer : undefined
    );
    post({ type: "result", runId: msg.runId, result });
  }
};
