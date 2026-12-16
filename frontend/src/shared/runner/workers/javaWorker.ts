import { readLineFromSab } from "../interactiveStdin";
import {
  prepareJavaSourcesForStreamingIo,
  SAFEGRADE_SCANNER_FILE,
  SAFEGRADE_SCANNER_JAVA,
  SAFEGRADE_STDIN_FILE,
  SAFEGRADE_STDIN_JAVA,
  sanitizeJavaDiagnosticText,
} from "../javaStreamingIo";
import { loadTeaVmWasm, type TeaVmProgram } from "../teavmSafeRuntime";
import { DEFAULT_RUN_TIMEOUT_MS, MAX_OUTPUT_BYTES, truncateOutput, type RunResult } from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

lockdownWorkerNetwork(false);

interface TeaVmDiagnostic {
  severity?: string;
  fileName?: string;
  lineNumber?: number;
  message?: string;
}

interface TeaVmCompiler {
  setSdk(bytes: Int8Array): void;
  setTeaVMClasslib(bytes: Int8Array): void;
  onDiagnostic(cb: (diag: TeaVmDiagnostic) => void): void;
  clearSourceFiles(): void;
  addSourceFile(name: string, content: string): void;
  compile(): boolean;
  generateWebAssembly(options: {
    outputName: string;
    mainClass: string;
    optimizationLevel: string;
  }): boolean;
  getWebAssemblyOutputFile(name: string): Int8Array | Uint8Array | null;
}

let compiler: TeaVmCompiler | null = null;
let diagnostics: TeaVmDiagnostic[] = [];
let cachedJavaCode: string | null = null;
let cachedJavaWasm: Uint8Array | null = null;
let cachedJavaWarnings = "";

class JavaNeedsInput extends Error {
  constructor() {
    super("Java needs interactive stdin");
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

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function detectJavaClassTarget(code: string): { fileName: string; mainClass: string } {
  const pkgMatch = /^\s*package\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/m.exec(code);
  const pkg = pkgMatch ? pkgMatch[1] : "";

  const pubMatch = /\bpublic\s+(?:final\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code);
  const anyMatch = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code);
  const cls = pubMatch?.[1] || anyMatch?.[1] || "Main";

  // TeaVM's in-memory javac expects the flat class filename (`Cls.java`), even when a package is declared.
  const fileName = `${cls}.java`;
  const mainClass = pkg ? `${pkg}.${cls}` : cls;
  return { fileName, mainClass };
}

function formatDiagnostics(diags: TeaVmDiagnostic[]): string {
  return sanitizeJavaDiagnosticText(
    diags
      .map((d) => {
        const sev = d.severity ? `[${d.severity.toUpperCase()}] ` : "";
        const loc = d.fileName
          ? d.lineNumber
            ? `${d.fileName}:${d.lineNumber}: `
            : `${d.fileName}: `
          : "";
        return `${sev}${loc}${d.message ?? ""}`;
      })
      .join("\n")
  );
}

/**
 * Hermetic in-memory virtual filesystem for TeaVM compiled Java programs.
 * Never performs network fetches or accesses persistent storage.
 */
function installInMemoryTeaVmFile(
  imports: Record<string, Record<string, unknown>>,
  getActiveProgram: () => TeaVmProgram | null
): void {
  const vfs = new Map<string, Uint8Array>();
  const opResults = new Map<number, Int8Array>();
  let nextOpId = 0;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const toU8 = (val: unknown): Uint8Array => {
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    }
    if (val instanceof ArrayBuffer) return new Uint8Array(val);
    return new Uint8Array(0);
  };
  const toStr = (val: unknown): string =>
    typeof val === "string" ? val : dec.decode(toU8(val));

  const okRes = (data?: Uint8Array): Int8Array => {
    const bytes = data ?? new Uint8Array(0);
    const out = new Int8Array(bytes.length + 1);
    out[0] = 0;
    out.set(bytes, 1);
    return out;
  };

  const errRes = (msg: string): Int8Array => {
    const bytes = enc.encode(msg);
    const out = new Int8Array(bytes.length + 1);
    out[0] = 1;
    out.set(bytes, 1);
    return out;
  };

  const store = (res: Int8Array): number => {
    const id = ++nextOpId;
    opResults.set(id, res);
    return id;
  };

  const getOp = (id: number): Int8Array =>
    opResults.get(id | 0) ?? errRes("Operazione file non valida");

  const completeAsync = (reqId: number, resId: number) => {
    const prog = getActiveProgram();
    const fn =
      (prog?.exports.teavm_file_open_complete as ((a: number, b: number) => void) | undefined) ??
      (prog?.instance.exports.teavm_file_open_complete as
        | ((a: number, b: number) => void)
        | undefined);
    if (typeof fn === "function") {
      fn(reqId | 0, resId | 0);
    }
  };

  const fileApi: Record<string, unknown> = {
    loadFileSystem: () => "",
    saveFileSystem: () => {},
    setActiveProgram: () => {},
    errorResult: (e: unknown) => errRes(String(e)),
    storeOperationBytes: (b: unknown) => store(new Int8Array(toU8(b))),
    operationBytes: (id: unknown) => (typeof id === "number" ? getOp(id) : toU8(id)),
    operationByteLength: (id: number) => getOp(id).length | 0,
    operationByteAt: (id: number, idx: number) => getOp(id)[idx | 0] | 0,
    releaseOperationBytes: (id: number) => {
      opResults.delete(id | 0);
    },
    open(path: unknown, mode: unknown) {
      const p = toStr(path);
      const m = toStr(mode) || "read";
      const existing = vfs.get(p);
      if (existing) return okRes(existing);
      if (m === "write" || m === "append") return okRes(new Uint8Array(0));
      return errRes(`File non trovato nella sandbox: ${p}`);
    },
    openAsyncStart(reqId: number, path: unknown, mode: unknown) {
      const p = toStr(path);
      const m = toStr(mode) || "read";
      const existing = vfs.get(p);
      if (existing || m === "write" || m === "append") {
        completeAsync(reqId, store(okRes(existing ?? new Uint8Array(0))));
      } else {
        completeAsync(reqId, store(errRes(`File non trovato nella sandbox: ${p}`)));
      }
    },
    write(path: unknown, data: unknown) {
      vfs.set(toStr(path), toU8(data).slice());
      return okRes();
    },
    writeSync(path: unknown, data: unknown) {
      vfs.set(toStr(path), toU8(data).slice());
      return store(okRes());
    },
    close(path: unknown, _mode: unknown, data: unknown) {
      if (data != null) vfs.set(toStr(path), toU8(data).slice());
      return okRes();
    },
    closeSync(path: unknown, _mode: unknown, data: unknown) {
      if (data != null) vfs.set(toStr(path), toU8(data).slice());
      return store(okRes());
    },
    loadImageAsyncStart(reqId: number) {
      completeAsync(reqId, store(errRes("Risorse grafiche non supportate nella sandbox.")));
    },
    loadFontAsyncStart(reqId: number) {
      completeAsync(reqId, store(errRes("Font non supportati nella sandbox.")));
    },
  };

  imports.teavmFile = fileApi;
}

async function initJava(files: Record<string, ArrayBuffer>): Promise<void> {
  const compilerWasm = files["compiler.wasm"];
  const compileSdk = files["compile-classlib-teavm.bin"];
  const runtimeLib = files["runtime-classlib-teavm.bin"];
  if (!compilerWasm || !compileSdk || !runtimeLib) {
    throw new Error("Asset del compilatore Java incompleti.");
  }

  const prog = await loadTeaVmWasm(new Uint8Array(compilerWasm));
  const createCompiler = prog.exports.createCompiler as (() => TeaVmCompiler) | undefined;
  if (typeof createCompiler !== "function") {
    throw new Error("compiler.wasm non espone createCompiler().");
  }
  const comp = createCompiler();
  comp.setSdk(new Int8Array(compileSdk));
  comp.setTeaVMClasslib(new Int8Array(runtimeLib));
  comp.onDiagnostic((d) => {
    diagnostics.push(d);
  });
  compiler = comp;
}

async function compileAndRunJava(
  runId: number,
  code: string,
  stdin: string,
  runTimeoutMs: number,
  interactive: boolean,
  stdinClosed: boolean,
  stdinBuffer?: SharedArrayBuffer
): Promise<RunResult> {
  if (!compiler) {
    return {
      ok: false,
      stdout: "",
      stderr: "Compilatore Java non inizializzato.",
      exitCode: 1,
      durationMs: 0,
    };
  }

  const startedAt = performance.now();
  const { fileName, mainClass } = detectJavaClassTarget(code);

  let appBytes: Uint8Array;
  let warnings: string;

  if (cachedJavaCode === code && cachedJavaWasm) {
    appBytes = cachedJavaWasm;
    warnings = cachedJavaWarnings;
  } else {
    post({
      type: "progress",
      progress: { stage: "compiling", message: "Compilazione Java (javac + TeaVM)…" },
    });

    diagnostics = [];
    compiler.clearSourceFiles();
    const prepared = prepareJavaSourcesForStreamingIo(code);
    if (prepared.needsStdinHelper) {
      compiler.addSourceFile(SAFEGRADE_STDIN_FILE, SAFEGRADE_STDIN_JAVA);
    }
    if (prepared.needsScannerHelper) {
      compiler.addSourceFile(SAFEGRADE_SCANNER_FILE, SAFEGRADE_SCANNER_JAVA);
    }
    compiler.addSourceFile(fileName, prepared.studentCode);

    const compiledOk = compiler.compile();
    if (!compiledOk) {
      const errT = truncateOutput(formatDiagnostics(diagnostics) || "Errore di compilazione Java.");
      return {
        ok: false,
        stdout: "",
        stderr: errT.text,
        exitCode: 1,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: errT.truncated,
      };
    }

    const generatedOk = compiler.generateWebAssembly({
      outputName: "app",
      mainClass,
      optimizationLevel: "SIMPLE",
    });
    if (!generatedOk) {
      const errT = truncateOutput(
        formatDiagnostics(diagnostics) ||
          `Impossibile trovare il metodo main nella classe ${mainClass}.`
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

    const appWasm = compiler.getWebAssemblyOutputFile("app.wasm");
    if (!appWasm) {
      return {
        ok: false,
        stdout: "",
        stderr: formatDiagnostics(diagnostics) || "Nessun output WebAssembly generato.",
        exitCode: 1,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }

    appBytes = new Uint8Array(appWasm.buffer, appWasm.byteOffset, appWasm.byteLength).slice();
    warnings = sanitizeJavaDiagnosticText(
      diagnostics
        .filter((d) => d.severity && d.severity.toLowerCase() !== "error")
        .map((d) => `${d.fileName || ""}${d.lineNumber ? `:${d.lineNumber}` : ""}: ${d.message || ""}`)
        .join("\n")
    );
    cachedJavaCode = code;
    cachedJavaWasm = appBytes;
    cachedJavaWarnings = warnings;
  }

  post({
    type: "progress",
    progress: { stage: "running", message: "Esecuzione programma Java…" },
  });

  const encoder = new TextEncoder();
  const preLines = splitStdinLines(stdin);
  let preLineIdx = 0;
  let stdinBytes = new Uint8Array(0);
  let stdinPos = 0;
  let stdinEof = false;
  let needsInput = false;
  let stdout = "";
  let stderr = "";
  let outPending = "";
  let errPending = "";
  let outFlushScheduled = false;
  let errFlushScheduled = false;
  let truncated = false;
  let activeProg: TeaVmProgram | null = null;
  let runStart = performance.now();

  const flushPendingOut = () => {
    outFlushScheduled = false;
    if (outPending) {
      post({ type: "stdout-chunk", runId, text: outPending });
      outPending = "";
    }
  };
  const flushPendingErr = () => {
    errFlushScheduled = false;
    if (errPending) {
      post({ type: "stderr-chunk", runId, text: errPending });
      errPending = "";
    }
  };
  const scheduleFlushOut = () => {
    if (!outFlushScheduled) {
      outFlushScheduled = true;
      queueMicrotask(flushPendingOut);
    }
  };
  const scheduleFlushErr = () => {
    if (!errFlushScheduled) {
      errFlushScheduled = true;
      queueMicrotask(flushPendingErr);
    }
  };

  activeProg = await loadTeaVmWasm(appBytes, {
    installImports(imports) {
      imports.teavmConsole = {
        readStdin: () => {
          flushPendingOut();
          flushPendingErr();
          if (stdinPos >= stdinBytes.length) {
            if (preLineIdx < preLines.length) {
              const nextLine = preLines[preLineIdx++];
              if (!stdinBuffer && interactive) {
                post({ type: "stdin-echo", runId, text: nextLine });
              }
              stdinBytes = encoder.encode(nextLine);
              stdinPos = 0;
            } else if (stdinBuffer && !stdinEof) {
              const res = readLineFromSab(stdinBuffer, () => {
                post({ type: "stdin-request", runId });
              });
              runStart += res.waitedMs;
              if (res.status === "line") {
                stdinBytes = res.bytes;
                stdinPos = 0;
              } else {
                stdinEof = true;
              }
            } else if (interactive && !stdinBuffer && !stdinClosed) {
              needsInput = true;
              throw new JavaNeedsInput();
            }
          }
          return stdinPos < stdinBytes.length ? stdinBytes[stdinPos++] : -1;
        },
        putcharStdout(ch: number) {
          if (stdout.length < MAX_OUTPUT_BYTES + 2048) {
            const c = String.fromCharCode(ch & 0xffff);
            stdout += c;
            outPending += c;
            if (c === "\n" || outPending.length >= 32) {
              flushPendingOut();
            } else {
              scheduleFlushOut();
            }
          } else {
            truncated = true;
          }
        },
        putcharStderr(ch: number) {
          if (stderr.length < MAX_OUTPUT_BYTES + 2048) {
            const c = String.fromCharCode(ch & 0xffff);
            stderr += c;
            errPending += c;
            if (c === "\n" || errPending.length >= 32) {
              flushPendingErr();
            } else {
              scheduleFlushErr();
            }
          } else {
            truncated = true;
          }
        },
      };
      installInMemoryTeaVmFile(imports, () => activeProg);
    },
  });

  const mainFn = activeProg.exports.main as ((args: string[], done: () => void) => void) | undefined;
  if (typeof mainFn !== "function") {
    return {
      ok: false,
      stdout: "",
      stderr: `La classe ${mainClass} non definisce un metodo public static void main(String[] args).`,
      exitCode: 1,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  let finished = false;
  let runtimeError: string | null = null;
  let timedOut = false;
  runStart = performance.now();
  const isStopped = () => {
    const fn = activeProg?.instance.exports.teavm_stopped;
    return typeof fn === "function" ? Boolean((fn as () => unknown)()) : false;
  };

  try {
    mainFn([], () => {
      finished = true;
    });
    while (!finished && !isStopped() && !needsInput) {
      if (performance.now() - runStart > runTimeoutMs) {
        timedOut = true;
        runtimeError = `Esecuzione interrotta per timeout (${Math.round(runTimeoutMs / 1000)}s).`;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  } catch (err) {
    if (err instanceof JavaNeedsInput || needsInput) {
      needsInput = true;
    } else {
      runtimeError = err instanceof Error ? err.message : String(err);
    }
  }
  flushPendingOut();
  flushPendingErr();

  if (needsInput) {
    const outT = truncateOutput(stdout);
    const errT = truncateOutput(stderr);
    return {
      ok: true,
      needsInput: true,
      stdout: outT.text,
      stderr: errT.text,
      exitCode: 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const combinedErr = [warnings, stderr, runtimeError].filter(Boolean).join("\n");
  const outT = truncateOutput(stdout);
  const errT = truncateOutput(combinedErr);

  return {
    ok: !runtimeError && !timedOut,
    stdout: outT.text,
    stderr: errT.text,
    exitCode: timedOut ? 124 : runtimeError ? 1 : 0,
    durationMs: Math.round(performance.now() - startedAt),
    timedOut,
    truncated: truncated || outT.truncated || errT.truncated,
  };
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      cachedJavaCode = null;
      cachedJavaWasm = null;
      cachedJavaWarnings = "";
      await initJava(msg.files);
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
    const result = await compileAndRunJava(
      msg.runId,
      msg.code,
      msg.stdin ?? "",
      msg.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      Boolean(msg.interactive),
      Boolean(msg.stdinClosed),
      msg.interactive ? msg.stdinBuffer : undefined
    );
    post({ type: "result", runId: msg.runId, result });
  }
};
