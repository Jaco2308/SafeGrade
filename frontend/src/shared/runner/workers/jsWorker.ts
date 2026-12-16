import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import QuickJSRaw from "../../../../runner-vendor/quickjs-emscripten-module.mjs";
import { QuickJSFFI } from "../../../../runner-vendor/quickjs-ffi.mjs";
import { readLineFromSab } from "../interactiveStdin";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  truncateOutput,
  type ConsoleLogEntry,
  type RunResult,
} from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

lockdownWorkerNetwork(false);

let quickjsMod: QuickJSWASMModule | null = null;

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function formatDumpValue(val: unknown): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
    return String(val);
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

async function initQuickJs(files: Record<string, ArrayBuffer>): Promise<void> {
  const wasmBuf = files["emscripten-module.wasm"];
  if (!wasmBuf) {
    throw new Error("File emscripten-module.wasm mancante.");
  }
  const wasmBytes = new Uint8Array(wasmBuf);
  const variant = {
    type: "sync" as const,
    importFFI: async () => QuickJSFFI as never,
    importModuleLoader: async () => (opts: Record<string, unknown>) =>
      QuickJSRaw({ ...opts, wasmBinary: wasmBytes }) as never,
  };
  quickjsMod = await newQuickJSWASMModuleFromVariant(variant as never);
}

function executeJs(
  runId: number,
  code: string,
  stdin: string,
  timeoutMs: number,
  interactive: boolean,
  stdinClosed: boolean,
  stdinBuffer?: SharedArrayBuffer
): RunResult {
  if (!quickjsMod) {
    return {
      ok: false,
      stdout: "",
      stderr: "Motore JavaScript non inizializzato.",
      exitCode: 1,
      durationMs: 0,
    };
  }

  const startedAt = performance.now();
  let deadline = Date.now() + timeoutMs;
  let timedOut = false;
  let needsInput = false;

  const stdoutParts: string[] = [];
  const stderrParts: string[] = [];
  const consoleLogs: ConsoleLogEntry[] = [];
  const normalizedStdin = stdin.replace(/\r\n/g, "\n");
  const stdinLines =
    normalizedStdin.length > 0
      ? (normalizedStdin.endsWith("\n") ? normalizedStdin.slice(0, -1) : normalizedStdin).split(
          "\n"
        )
      : [];
  let stdinCursor = 0;
  let stdinEof = false;

  const runtime = quickjsMod.newRuntime();
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => {
    if (needsInput) {
      return true;
    }
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const ctx = runtime.newContext();
  try {
    const consoleObj = ctx.newObject();
    const bindLog = (level: ConsoleLogEntry["level"], isErr: boolean) => {
      const fn = ctx.newFunction(level, (...args) => {
        const text = args.map((h) => formatDumpValue(ctx.dump(h))).join(" ");
        consoleLogs.push({ level, text });
        if (isErr) {
          stderrParts.push(text + "\n");
          post({ type: "stderr-chunk", runId, text: text + "\n" });
        } else {
          stdoutParts.push(text + "\n");
          post({ type: "stdout-chunk", runId, text: text + "\n" });
        }
      });
      ctx.setProp(consoleObj, level, fn);
      fn.dispose();
    };

    bindLog("log", false);
    bindLog("info", false);
    bindLog("warn", false);
    bindLog("error", true);
    ctx.setProp(ctx.global, "console", consoleObj);
    consoleObj.dispose();

    const printFn = ctx.newFunction("print", (...args) => {
      const text = args.map((h) => formatDumpValue(ctx.dump(h))).join(" ");
      consoleLogs.push({ level: "log", text });
      stdoutParts.push(text + "\n");
      post({ type: "stdout-chunk", runId, text: text + "\n" });
    });
    ctx.setProp(ctx.global, "print", printFn);
    printFn.dispose();

    const readInteractiveLine = (...args: Parameters<Parameters<typeof ctx.newFunction>[1]>) => {
      if (args.length > 0) {
        const promptMsg = formatDumpValue(ctx.dump(args[0]));
        if (promptMsg) {
          stdoutParts.push(`${promptMsg} `);
          post({ type: "stdout-chunk", runId, text: `${promptMsg} ` });
        }
      }
      if (stdinCursor < stdinLines.length) {
        const line = stdinLines[stdinCursor];
        stdinCursor += 1;
        if (!stdinBuffer && interactive) {
          post({ type: "stdin-echo", runId, text: `${line}\n` });
        }
        return ctx.newString(line);
      }
      if (stdinBuffer && !stdinEof) {
        const res = readLineFromSab(stdinBuffer, () => {
          post({ type: "stdin-request", runId });
        });
        deadline += res.waitedMs;
        if (res.status === "line") {
          const clean = res.text.replace(/\r?\n$/, "");
          return ctx.newString(clean);
        }
        stdinEof = true;
      } else if (interactive && !stdinBuffer && !stdinClosed) {
        needsInput = true;
        throw new Error("__SG_NEEDS_INPUT__");
      }
      return ctx.null;
    };

    const promptFn = ctx.newFunction("prompt", readInteractiveLine);
    ctx.setProp(ctx.global, "prompt", promptFn);
    promptFn.dispose();

    const readlineFn = ctx.newFunction("readline", readInteractiveLine);
    ctx.setProp(ctx.global, "readline", readlineFn);
    readlineFn.dispose();

    const evalRes = ctx.evalCode(code, "esercizio.js");
    if (needsInput) {
      if (evalRes.error) {
        evalRes.error.dispose();
      } else {
        evalRes.value.dispose();
      }
      const outT = truncateOutput(stdoutParts.join(""));
      const errT = truncateOutput(stderrParts.join(""));
      return {
        ok: true,
        needsInput: true,
        stdout: outT.text,
        stderr: errT.text,
        exitCode: 0,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }

    let ok = true;
    let exitCode = 0;

    if (evalRes.error) {
      ok = false;
      exitCode = 1;
      const dumped = ctx.dump(evalRes.error);
      evalRes.error.dispose();
      if (timedOut) {
        stderrParts.push(`Esecuzione interrotta per timeout (${Math.round(timeoutMs / 1000)}s).\n`);
      } else if (dumped && typeof dumped === "object" && "message" in dumped) {
        const errObj = dumped as { name?: string; message?: string; stack?: string };
        const header = `${errObj.name || "Error"}: ${errObj.message || ""}`;
        stderrParts.push(header + "\n");
        if (errObj.stack) {
          stderrParts.push(String(errObj.stack) + "\n");
        }
      } else {
        stderrParts.push(formatDumpValue(dumped) + "\n");
      }
    } else {
      evalRes.value.dispose();
      // Drain bounded microtasks (Promises)
      const jobs = runtime.executePendingJobs(500);
      if (jobs.error) {
        ok = false;
        exitCode = 1;
        const dumped = ctx.dump(jobs.error);
        jobs.error.dispose();
        stderrParts.push(`UnhandledPromiseRejection: ${formatDumpValue(dumped)}\n`);
      }
    }

    const outT = truncateOutput(stdoutParts.join(""));
    const errT = truncateOutput(stderrParts.join(""));
    return {
      ok: ok && !timedOut,
      stdout: outT.text,
      stderr: errT.text,
      exitCode: timedOut ? 124 : exitCode,
      durationMs: Math.round(performance.now() - startedAt),
      timedOut,
      truncated: outT.truncated || errT.truncated,
      consoleLogs: consoleLogs.slice(0, 500),
    };
  } finally {
    ctx.dispose();
    runtime.dispose();
  }
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      await initQuickJs(msg.files);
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
    const result = executeJs(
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
