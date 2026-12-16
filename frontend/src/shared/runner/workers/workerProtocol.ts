import type { CodeLanguage } from "../../types";
import type { PhpHttpRequestInput, RunResult, RunnerProgress } from "../types";

export type WorkerInboundMessage =
  | {
      type: "init";
      files: Record<string, ArrayBuffer>;
    }
  | {
      type: "run";
      runId: number;
      language: CodeLanguage;
      code: string;
      stdin?: string;
      stdinBuffer?: SharedArrayBuffer;
      stdinClosed?: boolean;
      interactive?: boolean;
      setupSql?: string;
      resetDb?: boolean;
      phpRequest?: PhpHttpRequestInput;
      timeoutMs?: number;
    }
  | {
      type: "stdin-line";
      runId: number;
      text: string;
    }
  | {
      type: "stdin-eof";
      runId: number;
    };

export type WorkerOutboundMessage =
  | { type: "ready" }
  | { type: "init-error"; error: string }
  | { type: "progress"; progress: RunnerProgress }
  | { type: "stdout-chunk"; runId: number; text: string }
  | { type: "stderr-chunk"; runId: number; text: string }
  | { type: "stdin-echo"; runId: number; text: string }
  | { type: "stdin-request"; runId: number }
  | { type: "result"; runId: number; result: RunResult };

/**
 * Defense-in-depth runtime lockdown inside sandboxed Web Workers
 * (complements the HTTP `Content-Security-Policy: connect-src 'none'` header).
 */
export function lockdownWorkerNetwork(allowMemoryFetch = false): void {
  const blocked = () => {
    throw new Error("Accesso alla rete disabilitato nella sandbox SafeGrade.");
  };

  const g = globalThis as Record<string, unknown>;
  if (!allowMemoryFetch) {
    try {
      Object.defineProperty(globalThis, "fetch", {
        value: async () => blocked(),
        writable: false,
        configurable: false,
      });
    } catch {
      g.fetch = async () => blocked();
    }
  }

  for (const api of [
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "indexedDB",
    "caches",
    "importScripts",
  ]) {
    try {
      Object.defineProperty(globalThis, api, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {
      try {
        g[api] = undefined;
      } catch {
        // non-writable in this engine
      }
    }
  }
}
