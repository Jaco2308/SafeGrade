import type { CodeLanguage } from "../types";
import { loadRuntimePackBuffers } from "./assetLoader";
import {
  INTERACTIVE_MAX_WAIT_MS,
  abortStdin,
  createInteractiveStdinBuffer,
  pushStdinLine,
  signalStdinEof,
  supportsInteractiveStdin,
} from "./interactiveStdin";
import {
  COMPILE_RUN_TIMEOUT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  type RunRequest,
  type RunResult,
  type RunnerProgressCallback,
  type RunnerSurface,
  type RuntimePackId,
} from "./types";
import type { WorkerInboundMessage, WorkerOutboundMessage } from "./workers/workerProtocol";

export interface TranscriptChunk {
  kind: "stdout" | "stderr" | "stdin";
  text: string;
}

export interface RunnerStreamCallbacks {
  onProgress?: RunnerProgressCallback;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  onStdinRequest?: () => void;
  onReplaceTranscript?: (chunks: TranscriptChunk[]) => void;
}

type WorkerSlot = "js" | "sqlphp" | "python" | "clang" | "java" | "linuxposix";

interface ActiveRunState {
  runId: number;
  cpuTimer: ReturnType<typeof setTimeout> | null;
  overallTimer: ReturnType<typeof setTimeout> | null;
  stdinBuffer: SharedArrayBuffer | null;
  resolve: (res: RunResult) => void;
  callbacks: RunnerStreamCallbacks;
  onStdinEcho?: (text: string) => void;
}

interface SlotState {
  worker: Worker;
  readyPromise: Promise<void>;
  lastContextKey: string | null;
  activeRun: ActiveRunState | null;
}

const slots = new Map<WorkerSlot, SlotState>();
let nextRunId = 1;

export function requiredPackForLanguage(lang: CodeLanguage): RuntimePackId | null {
  switch (lang) {
    case "html_css":
      return null;
    case "javascript":
      return "quickjs";
    case "sql":
    case "php":
      return "php";
    case "python":
      return "python";
    case "c":
    case "cpp":
      return "clang";
    case "c_posix":
      return "c_posix";
    case "java":
      return "java";
  }
}

function slotForLanguage(lang: CodeLanguage): WorkerSlot | null {
  switch (lang) {
    case "html_css":
      return null;
    case "javascript":
      return "js";
    case "sql":
    case "php":
      return "sqlphp";
    case "python":
      return "python";
    case "c":
    case "cpp":
      return "clang";
    case "c_posix":
      return "linuxposix";
    case "java":
      return "java";
  }
}

function createWorkerForSlot(slot: WorkerSlot): Worker {
  switch (slot) {
    case "js":
      return new Worker(new URL("./workers/jsWorker.ts", import.meta.url), {
        type: "module",
      });
    case "sqlphp":
      return new Worker(new URL("./workers/sqlPhpWorker.ts", import.meta.url), {
        type: "module",
      });
    case "python":
      return new Worker(new URL("./workers/pythonWorker.ts", import.meta.url), {
        type: "module",
      });
    case "clang":
      return new Worker(new URL("./workers/clangWorker.ts", import.meta.url), {
        type: "module",
      });
    case "linuxposix":
      return new Worker(new URL("./workers/linuxPosixWorker.ts", import.meta.url), {
        type: "module",
      });
    case "java":
      return new Worker(new URL("./workers/javaWorker.ts", import.meta.url), {
        type: "module",
      });
  }
}

function clearActiveTimers(active: ActiveRunState): void {
  if (active.cpuTimer !== null) {
    clearTimeout(active.cpuTimer);
    active.cpuTimer = null;
  }
  if (active.overallTimer !== null) {
    clearTimeout(active.overallTimer);
    active.overallTimer = null;
  }
}

function terminateSlot(slot: WorkerSlot, reason?: string): void {
  const existing = slots.get(slot);
  if (!existing) return;
  slots.delete(slot);

  if (existing.activeRun) {
    clearActiveTimers(existing.activeRun);
    if (existing.activeRun.stdinBuffer) {
      abortStdin(existing.activeRun.stdinBuffer);
    }
    const active = existing.activeRun;
    existing.activeRun = null;
    active.resolve({
      ok: false,
      stdout: "",
      stderr: reason ?? "Esecuzione interrotta.",
      exitCode: 130,
      durationMs: 0,
      timedOut: Boolean(reason && reason.toLowerCase().includes("timeout")),
    });
  }

  try {
    existing.worker.terminate();
  } catch {
    // ignore
  }
}

async function ensureSlotReady(
  slot: WorkerSlot,
  packId: RuntimePackId,
  surface: RunnerSurface,
  onProgress?: RunnerProgressCallback
): Promise<SlotState> {
  const existing = slots.get(slot);
  if (existing) {
    await existing.readyPromise;
    return existing;
  }

  const { files, transferables } = await loadRuntimePackBuffers(surface, packId, onProgress);

  const worker = createWorkerForSlot(slot);
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const state: SlotState = {
    worker,
    readyPromise,
    lastContextKey: null,
    activeRun: null,
  };
  slots.set(slot, state);

  let readySettled = false;

  worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
    const msg = ev.data;
    if (msg.type === "ready") {
      if (!readySettled) {
        readySettled = true;
        resolveReady();
      }
      return;
    }
    if (msg.type === "init-error") {
      if (!readySettled) {
        readySettled = true;
        slots.delete(slot);
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        rejectReady(new Error(msg.error || "Errore avvio compilatore."));
      }
      return;
    }
    if (msg.type === "progress") {
      if (state.activeRun) {
        state.activeRun.callbacks.onProgress?.(msg.progress);
      } else {
        onProgress?.(msg.progress);
      }
      return;
    }
    if (msg.type === "stdout-chunk") {
      if (state.activeRun && state.activeRun.runId === msg.runId) {
        state.activeRun.callbacks.onStdoutChunk?.(msg.text);
      }
      return;
    }
    if (msg.type === "stderr-chunk") {
      if (state.activeRun && state.activeRun.runId === msg.runId) {
        state.activeRun.callbacks.onStderrChunk?.(msg.text);
      }
      return;
    }
    if (msg.type === "stdin-echo") {
      if (state.activeRun && state.activeRun.runId === msg.runId) {
        state.activeRun.onStdinEcho?.(msg.text);
      }
      return;
    }
    if (msg.type === "stdin-request") {
      if (state.activeRun && state.activeRun.runId === msg.runId) {
        // Pause active CPU deadline while waiting for live keyboard input (`#1`)
        if (state.activeRun.cpuTimer !== null) {
          clearTimeout(state.activeRun.cpuTimer);
          state.activeRun.cpuTimer = null;
        }
        state.activeRun.callbacks.onStdinRequest?.();
      }
      return;
    }
    if (msg.type === "result") {
      if (state.activeRun && state.activeRun.runId === msg.runId) {
        clearActiveTimers(state.activeRun);
        const active = state.activeRun;
        state.activeRun = null;
        active.resolve(msg.result);
      }
    }
  };

  worker.onerror = (ev: ErrorEvent) => {
    const errMsg = ev.message || "Errore imprevisto nel worker di esecuzione.";
    if (!readySettled) {
      readySettled = true;
      slots.delete(slot);
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      rejectReady(new Error(errMsg));
    } else {
      terminateSlot(slot, errMsg);
    }
  };

  const initMsg: WorkerInboundMessage = { type: "init", files };
  worker.postMessage(initMsg, transferables);

  await readyPromise;
  return state;
}

export interface ActiveRunHandle {
  promise: Promise<RunResult>;
  cancel: () => void;
  sendInput: (line: string) => void;
  sendEof: () => void;
  interactive: boolean;
}

function isCliLanguage(lang: CodeLanguage): boolean {
  return (
    lang === "python" ||
    lang === "c" ||
    lang === "c_posix" ||
    lang === "cpp" ||
    lang === "java" ||
    lang === "javascript"
  );
}

export function startCodeRun(
  surface: RunnerSurface,
  request: RunRequest,
  callbacksOrProgress?: RunnerProgressCallback | RunnerStreamCallbacks
): ActiveRunHandle {
  const callbacks: RunnerStreamCallbacks =
    typeof callbacksOrProgress === "function"
      ? { onProgress: callbacksOrProgress }
      : callbacksOrProgress ?? {};

  if (request.language === "html_css") {
    return {
      promise: Promise.resolve({
        ok: true,
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: 0,
        htmlPreview: request.code,
      }),
      cancel: () => {},
      sendInput: () => {},
      sendEof: () => {},
      interactive: false,
    };
  }

  const slot = slotForLanguage(request.language);
  const packId = requiredPackForLanguage(request.language);
  if (!slot || !packId) {
    return {
      promise: Promise.resolve({
        ok: false,
        stdout: "",
        stderr: "Linguaggio non supportato per l’esecuzione.",
        exitCode: 1,
        durationMs: 0,
      }),
      cancel: () => {},
      sendInput: () => {},
      sendEof: () => {},
      interactive: false,
    };
  }

  let cancelled = false;
  const isCompiled =
    request.language === "c" ||
    request.language === "c_posix" ||
    request.language === "cpp" ||
    request.language === "java";
  const timeoutMs =
    request.timeoutMs ?? (isCompiled ? COMPILE_RUN_TIMEOUT_MS : DEFAULT_RUN_TIMEOUT_MS);
  const cliInteractive = Boolean(request.interactive && isCliLanguage(request.language));
  const useAsyncSerial = Boolean(cliInteractive && request.language === "c_posix");
  const useSab = Boolean(cliInteractive && !useAsyncSerial && supportsInteractiveStdin());
  const useReplay = Boolean(cliInteractive && !useAsyncSerial && !useSab);
  const stdinBuffer = useSab ? createInteractiveStdinBuffer() : null;

  let currentRunId = nextRunId++;
  let collectedStdin = request.stdin ?? "";
  let stdinClosed = false;
  let pendingReplayWait: ((action: "input" | "eof" | "cancel") => void) | null = null;
  let replayOverallTimer: ReturnType<typeof setTimeout> | null = null;

  const clearReplayOverallTimer = () => {
    if (replayOverallTimer !== null) {
      clearTimeout(replayOverallTimer);
      replayOverallTimer = null;
    }
  };

  const armCpuTimer = (active: ActiveRunState, ms: number) => {
    if (active.cpuTimer !== null) {
      clearTimeout(active.cpuTimer);
    }
    active.cpuTimer = setTimeout(() => {
      terminateSlot(
        slot,
        `Tempo massimo superato (${Math.round(ms / 1000)}s): possibile ciclo infinito.`
      );
    }, ms);
  };

  const sendInput = (line: string) => {
    if (useAsyncSerial) {
      const current = slots.get(slot);
      if (current?.activeRun?.runId === currentRunId) {
        armCpuTimer(current.activeRun, COMPILE_RUN_TIMEOUT_MS);
        const msg: WorkerInboundMessage = {
          type: "stdin-line",
          runId: currentRunId,
          text: line,
        };
        current.worker.postMessage(msg);
      }
      return;
    }
    if (useSab && stdinBuffer) {
      const current = slots.get(slot);
      if (current?.activeRun?.runId === currentRunId) {
        armCpuTimer(current.activeRun, DEFAULT_RUN_TIMEOUT_MS);
      }
      pushStdinLine(stdinBuffer, line);
      return;
    }
    if (useReplay && pendingReplayWait) {
      const clean = line.replace(/\r?\n$/, "");
      collectedStdin += `${clean}\n`;
      const wake = pendingReplayWait;
      pendingReplayWait = null;
      wake("input");
    }
  };

  const sendEof = () => {
    if (useAsyncSerial) {
      const current = slots.get(slot);
      if (current?.activeRun?.runId === currentRunId) {
        armCpuTimer(current.activeRun, COMPILE_RUN_TIMEOUT_MS);
        const msg: WorkerInboundMessage = {
          type: "stdin-eof",
          runId: currentRunId,
        };
        current.worker.postMessage(msg);
      }
      return;
    }
    if (useSab && stdinBuffer) {
      const current = slots.get(slot);
      if (current?.activeRun?.runId === currentRunId) {
        armCpuTimer(current.activeRun, DEFAULT_RUN_TIMEOUT_MS);
      }
      signalStdinEof(stdinBuffer);
      return;
    }
    if (useReplay && pendingReplayWait) {
      stdinClosed = true;
      const wake = pendingReplayWait;
      pendingReplayWait = null;
      wake("eof");
    }
  };

  const cancel = () => {
    cancelled = true;
    clearReplayOverallTimer();
    if (stdinBuffer) {
      abortStdin(stdinBuffer);
    }
    if (pendingReplayWait) {
      const wake = pendingReplayWait;
      pendingReplayWait = null;
      wake("cancel");
    }
    const current = slots.get(slot);
    if (current?.activeRun?.runId === currentRunId) {
      terminateSlot(slot, "Esecuzione interrotta dall’utente.");
    }
  };

  const appendChunk = (
    list: TranscriptChunk[],
    kind: TranscriptChunk["kind"],
    text: string
  ) => {
    if (!text) return;
    if (list.length > 0 && list[list.length - 1].kind === kind) {
      list[list.length - 1] = { kind, text: list[list.length - 1].text + text };
    } else if (list.length < 400) {
      list.push({ kind, text });
    }
  };

  const runSinglePass = (
    state: SlotState,
    passRunId: number,
    passStdin: string,
    passClosed: boolean,
    passResetDb: boolean,
    passCallbacks: RunnerStreamCallbacks,
    onStdinEcho?: (text: string) => void
  ): Promise<RunResult> => {
    return new Promise<RunResult>((resolve) => {
      const active: ActiveRunState = {
        runId: passRunId,
        cpuTimer: null,
        overallTimer: null,
        stdinBuffer,
        resolve,
        callbacks: passCallbacks,
        onStdinEcho,
      };
      armCpuTimer(active, timeoutMs);
      if (useSab || useAsyncSerial) {
        active.overallTimer = setTimeout(() => {
          terminateSlot(
            slot,
            `Timeout interattivo superato (${Math.round(INTERACTIVE_MAX_WAIT_MS / 1000)}s).`
          );
        }, INTERACTIVE_MAX_WAIT_MS);
      }

      state.activeRun = active;

      const msg: WorkerInboundMessage = {
        type: "run",
        runId: passRunId,
        language: request.language,
        code: request.code,
        stdin: passStdin,
        stdinBuffer: stdinBuffer ?? undefined,
        stdinClosed: passClosed,
        interactive: cliInteractive,
        setupSql: request.setupSql ?? "",
        resetDb: passResetDb,
        phpRequest: request.phpRequest,
        timeoutMs,
      };
      state.worker.postMessage(msg);
    });
  };

  const promise = (async (): Promise<RunResult> => {
    try {
      const state = await ensureSlotReady(slot, packId, surface, callbacks.onProgress);
      if (cancelled) {
        return {
          ok: false,
          stdout: "",
          stderr: "Esecuzione annullata.",
          exitCode: 130,
          durationMs: 0,
        };
      }

      // If another run is somehow still active on the same slot, terminate cleanly and recreate.
      if (state.activeRun) {
        terminateSlot(slot, "Esecuzione sostituita da una nuova richiesta.");
        return startCodeRun(surface, request, callbacks).promise;
      }

      const contextChanged =
        request.contextKey !== undefined &&
        state.lastContextKey !== null &&
        state.lastContextKey !== request.contextKey;
      if (request.contextKey !== undefined) {
        state.lastContextKey = request.contextKey;
      }
      const effectiveResetDb = Boolean(request.resetDb || contextChanged);

      callbacks.onProgress?.({
        stage: isCompiled ? "compiling" : "running",
        message: isCompiled ? "Compilazione in corso…" : "Esecuzione in corso…",
      });

      if (!useReplay) {
        return await runSinglePass(
          state,
          currentRunId,
          request.stdin ?? "",
          true,
          effectiveResetDb,
          callbacks
        );
      }

      // Universal interactive terminal mode (works without SharedArrayBuffer on Tauri WKWebView & HTTP LAN)
      replayOverallTimer = setTimeout(() => {
        cancelled = true;
        if (pendingReplayWait) {
          const wake = pendingReplayWait;
          pendingReplayWait = null;
          wake("cancel");
        }
        terminateSlot(
          slot,
          `Timeout interattivo superato (${Math.round(INTERACTIVE_MAX_WAIT_MS / 1000)}s).`
        );
      }, INTERACTIVE_MAX_WAIT_MS);

      let passIndex = 0;
      try {
        while (!cancelled) {
          const passRunId = passIndex === 0 ? currentRunId : nextRunId++;
          currentRunId = passRunId;
          const isReplayPass = passIndex > 0;
          const passChunks: TranscriptChunk[] = [];

          const passCallbacks: RunnerStreamCallbacks = {
            onProgress: isReplayPass ? undefined : callbacks.onProgress,
            onStdoutChunk: (chunk) => {
              appendChunk(passChunks, "stdout", chunk);
              if (!isReplayPass) {
                callbacks.onStdoutChunk?.(chunk);
              }
            },
            onStderrChunk: (chunk) => {
              appendChunk(passChunks, "stderr", chunk);
              if (!isReplayPass) {
                callbacks.onStderrChunk?.(chunk);
              }
            },
          };

          const res = await runSinglePass(
            state,
            passRunId,
            collectedStdin,
            stdinClosed,
            passIndex === 0 ? effectiveResetDb : Boolean(request.setupSql?.trim()),
            passCallbacks,
            (echoText) => appendChunk(passChunks, "stdin", echoText)
          );

          if (isReplayPass) {
            callbacks.onReplaceTranscript?.(passChunks);
          }

          if (!res.needsInput || cancelled) {
            return res;
          }

          callbacks.onStdinRequest?.();
          const action = await new Promise<"input" | "eof" | "cancel">((resolve) => {
            pendingReplayWait = resolve;
          });
          if (action === "cancel" || cancelled) {
            return {
              ok: false,
              stdout: res.stdout,
              stderr: "Esecuzione interrotta dall’utente.",
              exitCode: 130,
              durationMs: res.durationMs,
            };
          }
          passIndex += 1;
        }

        return {
          ok: false,
          stdout: "",
          stderr: "Esecuzione interrotta.",
          exitCode: 130,
          durationMs: 0,
        };
      } finally {
        clearReplayOverallTimer();
      }
    } catch (err) {
      clearReplayOverallTimer();
      return {
        ok: false,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        durationMs: 0,
      };
    }
  })();

  return { promise, cancel, sendInput, sendEof, interactive: cliInteractive };
}

export function disposeRunnerLanguage(lang: CodeLanguage): void {
  const slot = slotForLanguage(lang);
  if (slot) {
    terminateSlot(slot, "Compilatore disabilitato dal docente.");
  }
}

export function disposeAllRunners(): void {
  for (const slot of Array.from(slots.keys())) {
    terminateSlot(slot, "Sessione chiusa.");
  }
}
