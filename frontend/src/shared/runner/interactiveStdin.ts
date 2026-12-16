/**
 * SharedArrayBuffer + Atomics interactive stdin channel for real-time CLI execution (`#1`).
 *
 * Layout (64 KB total):
 * - Int32[0] = state: 0 IDLE, 1 WAITING, 2 READY, 3 EOF, 4 ABORTED
 * - Int32[1] = UTF-8 byte length written into payload
 * - Uint8[8..] = UTF-8 line payload (includes trailing `\n`)
 *
 * Automatically degrades to pre-filled stdin when `crossOriginIsolated` is unavailable
 * (e.g., plain HTTP LAN without COOP/COEP).
 */

export const STDIN_SAB_BYTES = 64 * 1024;
const HEADER_BYTES = 8;
const CTRL_STATE = 0;
const CTRL_LEN = 1;

const STATE_IDLE = 0;
const STATE_WAITING = 1;
const STATE_READY = 2;
const STATE_EOF = 3;
const STATE_ABORTED = 4;

export const INTERACTIVE_MAX_WAIT_MS = 120_000;

export function supportsInteractiveStdin(): boolean {
  return (
    typeof SharedArrayBuffer !== "undefined" &&
    typeof Atomics !== "undefined" &&
    Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated)
  );
}

export function createInteractiveStdinBuffer(): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(STDIN_SAB_BYTES);
  const ctrl = new Int32Array(sab, 0, 2);
  Atomics.store(ctrl, CTRL_STATE, STATE_IDLE);
  Atomics.store(ctrl, CTRL_LEN, 0);
  return sab;
}

export function pushStdinLine(sab: SharedArrayBuffer, line: string): void {
  const ctrl = new Int32Array(sab, 0, 2);
  const payload = new Uint8Array(sab, HEADER_BYTES);
  const enc = new TextEncoder();
  const normalized = line.replace(/\r\n/g, "\n");
  const encoded = enc.encode(normalized.endsWith("\n") ? normalized : `${normalized}\n`);
  const copyLen = Math.min(encoded.byteLength, payload.byteLength);
  payload.set(encoded.subarray(0, copyLen), 0);
  Atomics.store(ctrl, CTRL_LEN, copyLen);
  Atomics.store(ctrl, CTRL_STATE, STATE_READY);
  Atomics.notify(ctrl, CTRL_STATE, 1);
}

export function signalStdinEof(sab: SharedArrayBuffer): void {
  const ctrl = new Int32Array(sab, 0, 2);
  Atomics.store(ctrl, CTRL_LEN, 0);
  Atomics.store(ctrl, CTRL_STATE, STATE_EOF);
  Atomics.notify(ctrl, CTRL_STATE, 1);
}

export function abortStdin(sab: SharedArrayBuffer): void {
  const ctrl = new Int32Array(sab, 0, 2);
  Atomics.store(ctrl, CTRL_LEN, 0);
  Atomics.store(ctrl, CTRL_STATE, STATE_ABORTED);
  Atomics.notify(ctrl, CTRL_STATE, 1);
}

export type BlockingReadResult =
  | { status: "line"; bytes: Uint8Array<ArrayBuffer>; text: string; waitedMs: number }
  | { status: "eof" | "aborted" | "timeout"; waitedMs: number };

/**
 * Worker-only blocking read using `Atomics.wait` in 200ms slices.
 */
export function readLineFromSab(
  sab: SharedArrayBuffer,
  onWaiting: () => void,
  maxWaitMs: number = INTERACTIVE_MAX_WAIT_MS
): BlockingReadResult {
  const ctrl = new Int32Array(sab, 0, 2);
  const payload = new Uint8Array(sab, HEADER_BYTES);
  const started = performance.now();

  const current = Atomics.load(ctrl, CTRL_STATE);
  if (current === STATE_EOF) {
    return { status: "eof", waitedMs: 0 };
  }
  if (current === STATE_ABORTED) {
    return { status: "aborted", waitedMs: 0 };
  }

  if (current !== STATE_READY) {
    Atomics.store(ctrl, CTRL_STATE, STATE_WAITING);
    onWaiting();
  }

  while (true) {
    const state = Atomics.load(ctrl, CTRL_STATE);
    if (state === STATE_READY) {
      const len = Math.max(0, Math.min(Atomics.load(ctrl, CTRL_LEN), payload.byteLength));
      const out = new Uint8Array(new ArrayBuffer(len));
      out.set(payload.subarray(0, len));
      Atomics.store(ctrl, CTRL_LEN, 0);
      Atomics.store(ctrl, CTRL_STATE, STATE_IDLE);
      const text = new TextDecoder("utf-8", { fatal: false }).decode(out);
      return {
        status: "line",
        bytes: out,
        text,
        waitedMs: Math.max(0, performance.now() - started),
      };
    }
    if (state === STATE_EOF) {
      return { status: "eof", waitedMs: Math.max(0, performance.now() - started) };
    }
    if (state === STATE_ABORTED) {
      return { status: "aborted", waitedMs: Math.max(0, performance.now() - started) };
    }

    const elapsed = performance.now() - started;
    if (elapsed >= maxWaitMs) {
      return { status: "timeout", waitedMs: elapsed };
    }
    const slice = Math.min(200, Math.max(10, Math.ceil(maxWaitMs - elapsed)));
    Atomics.wait(ctrl, CTRL_STATE, STATE_WAITING, slice);
  }
}
