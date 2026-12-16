/**
 * Isolated client-side C POSIX / Processes runner (`I20`, `I33`).
 *
 * Boots a minimal no-network i386 Linux micro-VM (`v86` WASM + BusyBox + musl + TinyCC)
 * entirely from transferred in-memory ArrayBuffers (`wasm_fn`, zero `fetch`, zero NIC).
 *
 * Serial architecture:
 * - ttyS0 (serial 0): root-only (chmod 600) control framing with CSPRNG per-run nonces
 * - ttyS1 (serial 1): student program live stdin & stdout (canonical TTY, -echo)
 * - ttyS2 (serial 2): compiler diagnostics & student program stderr
 *
 * Inside the guest, student binaries execute as unprivileged `nobody` (uid 65534) via
 * `sg-exec` (`RLIMIT_NPROC=32`, `RLIMIT_AS=64MB`, `RLIMIT_FSIZE=1MB`, `timeout -k 1 15`)
 * followed by `sg-reap` (`kill(-1, SIGKILL)` as uid 65534) so fork bombs cannot harm the VM
 * or the browser.
 */
import { V86 } from "../../../../runner-vendor/v86/libv86.mjs";
import { MAX_OUTPUT_BYTES, truncateOutput, type RunResult } from "../types";
import {
  lockdownWorkerNetwork,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "./workerProtocol";

lockdownWorkerNetwork(false);

const BOOT_TIMEOUT_MS = 45_000;
const STDIN_PROMPT_DELAY_MS = 180;

interface PendingRun {
  runId: number;
  nonce: string;
  startedAt: number;
  stdout: string;
  stderr: string;
  stdoutPending: string;
  stderrPending: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  running: boolean;
  promptTimer: ReturnType<typeof setTimeout> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  resolve: (result: RunResult) => void;
}

const enc = new TextEncoder();
const dec0 = new TextDecoder("utf-8", { fatal: false });
const dec1 = new TextDecoder("utf-8", { fatal: false });
const dec2 = new TextDecoder("utf-8", { fatal: false });

let emulator: V86 | null = null;
let ctrlBuf = "";
let vmBooted = false;
let onBootReady: (() => void) | null = null;
let activeRun: PendingRun | null = null;

function post(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function generateNonce(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function utf8ToBase64(text: string): string {
  const bytes = enc.encode(text);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function flushRunChunks(run: PendingRun): void {
  if (run.flushTimer !== null) {
    clearTimeout(run.flushTimer);
    run.flushTimer = null;
  }
  if (run.stdoutPending) {
    post({ type: "stdout-chunk", runId: run.runId, text: run.stdoutPending });
    run.stdoutPending = "";
  }
  if (run.stderrPending) {
    post({ type: "stderr-chunk", runId: run.runId, text: run.stderrPending });
    run.stderrPending = "";
  }
}

function scheduleFlush(run: PendingRun): void {
  if (run.flushTimer === null) {
    run.flushTimer = setTimeout(() => {
      run.flushTimer = null;
      flushRunChunks(run);
    }, 12);
  }
}

function armStdinPrompt(run: PendingRun): void {
  if (run.promptTimer !== null) {
    clearTimeout(run.promptTimer);
  }
  run.promptTimer = setTimeout(() => {
    run.promptTimer = null;
    if (activeRun === run && run.running) {
      flushRunChunks(run);
      post({ type: "stdin-request", runId: run.runId });
    }
  }, STDIN_PROMPT_DELAY_MS);
}

function handleControlLine(line: string): void {
  if (line === "SG_READY") {
    vmBooted = true;
    const cb = onBootReady;
    onBootReady = null;
    cb?.();
    return;
  }

  const run = activeRun;
  if (!run) return;

  if (line === `SG_RUNNING ${run.nonce}`) {
    run.running = true;
    post({
      type: "progress",
      progress: { stage: "running", message: "Esecuzione programma C POSIX…" },
    });
    armStdinPrompt(run);
    return;
  }

  const exitPrefix = `SG_EXIT ${run.nonce} `;
  if (line.startsWith(exitPrefix)) {
    const rawCode = parseInt(line.slice(exitPrefix.length).trim(), 10);
    const exitCode = Number.isFinite(rawCode) ? rawCode : 1;
    run.running = false;
    if (run.promptTimer !== null) {
      clearTimeout(run.promptTimer);
      run.promptTimer = null;
    }

    // Drain any final UART bytes still in flight on ttyS1 / ttyS2
    setTimeout(() => {
      if (activeRun !== run) return;
      flushRunChunks(run);
      activeRun = null;

      const outT = truncateOutput(run.stdout);
      const errT = truncateOutput(run.stderr);
      const timedOut = exitCode === 124 || exitCode === 137;
      let finalStderr = errT.text;
      if (exitCode === 124 && !finalStderr.includes("timeout")) {
        finalStderr = `${finalStderr}${finalStderr ? "\n" : ""}Esecuzione interrotta per timeout (15s) o limite processi (max 32).`;
      }

      run.resolve({
        ok: exitCode === 0,
        stdout: outT.text,
        stderr: finalStderr,
        exitCode,
        durationMs: Math.round(performance.now() - run.startedAt),
        timedOut,
        truncated: run.truncated || outT.truncated || errT.truncated,
      });
    }, 55);
  }
}

async function initPosixVm(files: Record<string, ArrayBuffer>): Promise<void> {
  const v86Wasm = files["v86.wasm"];
  const seabios = files["seabios.bin"];
  const vgabios = files["vgabios.bin"];
  const bzImage = files["bzImage"];
  const initramfs = files["initramfs.cpio.gz"];

  if (!v86Wasm || !seabios || !vgabios || !bzImage || !initramfs) {
    throw new Error("Asset del pacchetto C POSIX (Processi) incompleti.");
  }

  post({
    type: "progress",
    progress: { stage: "loading", message: "Avvio micro-VM Linux POSIX…" },
  });

  const wasmBytes = new Uint8Array(v86Wasm);
  vmBooted = false;
  ctrlBuf = "";

  const vm = new V86({
    wasm_fn: async (imports: WebAssembly.Imports) => {
      const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
      return instance.exports;
    },
    memory_size: 128 * 1024 * 1024,
    vga_memory_size: 2 * 1024 * 1024,
    bios: { buffer: seabios },
    vga_bios: { buffer: vgabios },
    bzimage: { buffer: bzImage },
    initrd: { buffer: initramfs },
    cmdline: "console=ttyS3 quiet loglevel=0 init=/init",
    uart1: true,
    uart2: true,
    autostart: true,
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
  });

  vm.add_listener("serial0-output-byte", (byte: number) => {
    ctrlBuf += dec0.decode(new Uint8Array([byte & 0xff]), { stream: true });
    let nl: number;
    while ((nl = ctrlBuf.indexOf("\n")) >= 0) {
      const line = ctrlBuf.slice(0, nl).replace(/\r$/, "");
      ctrlBuf = ctrlBuf.slice(nl + 1);
      handleControlLine(line);
    }
  });

  vm.add_listener("serial1-output-byte", (byte: number) => {
    const run = activeRun;
    if (!run) return;
    if (run.stdoutBytes < MAX_OUTPUT_BYTES + 4096) {
      const ch = dec1.decode(new Uint8Array([byte & 0xff]), { stream: true });
      run.stdoutBytes += 1;
      if (ch) {
        run.stdout += ch;
        run.stdoutPending += ch;
        if (ch === "\n" || run.stdoutPending.length >= 32) {
          flushRunChunks(run);
        } else {
          scheduleFlush(run);
        }
      }
    } else {
      run.truncated = true;
    }
  });

  vm.add_listener("serial2-output-byte", (byte: number) => {
    const run = activeRun;
    if (!run) return;
    if (run.stderrBytes < MAX_OUTPUT_BYTES + 4096) {
      const ch = dec2.decode(new Uint8Array([byte & 0xff]), { stream: true });
      run.stderrBytes += 1;
      if (ch) {
        run.stderr += ch;
        run.stderrPending += ch;
        if (ch === "\n" || run.stderrPending.length >= 32) {
          flushRunChunks(run);
        } else {
          scheduleFlush(run);
        }
      }
    } else {
      run.truncated = true;
    }
  });

  emulator = vm;

  await new Promise<void>((resolve, reject) => {
    if (vmBooted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      onBootReady = null;
      reject(new Error("Timeout avvio micro-VM Linux POSIX (45s)."));
    }, BOOT_TIMEOUT_MS);
    onBootReady = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

function runPosixC(runId: number, code: string): Promise<RunResult> {
  if (!emulator || !vmBooted) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: "Ambiente C POSIX non inizializzato.",
      exitCode: 1,
      durationMs: 0,
    });
  }

  post({
    type: "progress",
    progress: { stage: "compiling", message: "Compilazione C POSIX (TinyCC)…" },
  });

  const nonce = generateNonce();
  const startedAt = performance.now();

  return new Promise<RunResult>((resolve) => {
    const run: PendingRun = {
      runId,
      nonce,
      startedAt,
      stdout: "",
      stderr: "",
      stdoutPending: "",
      stderrPending: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      running: false,
      promptTimer: null,
      flushTimer: null,
      resolve,
    };
    activeRun = run;

    const b64 = utf8ToBase64(code);
    emulator!.serial_send_bytes(0, enc.encode(`RUN ${nonce}\n`));
    for (let i = 0; i < b64.length; i += 200) {
      emulator!.serial_send_bytes(0, enc.encode(`${b64.slice(i, i + 200)}\n`));
    }
    emulator!.serial_send_bytes(0, enc.encode(`END ${nonce}\n`));
  });
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;

  if (msg.type === "init") {
    try {
      await initPosixVm(msg.files);
      post({ type: "ready" });
    } catch (err) {
      post({
        type: "init-error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "stdin-line") {
    if (emulator && activeRun && activeRun.runId === msg.runId && activeRun.running) {
      const normalized = msg.text.replace(/\r?\n$/, "");
      emulator.serial_send_bytes(1, enc.encode(`${normalized}\n`));
      armStdinPrompt(activeRun);
    }
    return;
  }

  if (msg.type === "stdin-eof") {
    if (emulator && activeRun && activeRun.runId === msg.runId && activeRun.running) {
      // Ctrl+D (0x04) twice on canonical Linux TTY flushes any partial line and signals EOF
      emulator.serial_send_bytes(1, new Uint8Array([0x04, 0x04]));
    }
    return;
  }

  if (msg.type === "run") {
    const result = await runPosixC(msg.runId, msg.code);
    post({ type: "result", runId: msg.runId, result });
  }
};
