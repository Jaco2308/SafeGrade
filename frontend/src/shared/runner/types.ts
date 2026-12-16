import type { CodeLanguage } from "../types";

export type RuntimePackId =
  | "quickjs"
  | "sqlite"
  | "php"
  | "python"
  | "clang"
  | "java"
  | "c_posix";

export type RunnerSurface =
  | { kind: "exam"; sessionToken: string }
  | { kind: "admin" };

export interface SqlTableResult {
  statement: string;
  columns: string[];
  rows: Array<Array<string | number | null>>;
  totalRows: number;
  truncated: boolean;
}

export interface SqlStatementNotice {
  statement: string;
  affectedRows: number;
  message: string;
}

export interface ConsoleLogEntry {
  level: "log" | "info" | "warn" | "error";
  text: string;
}

export interface PhpHttpRequestInput {
  method: "GET" | "POST";
  params: Record<string, string>;
}

export interface RunRequest {
  language: CodeLanguage;
  code: string;
  contextKey?: string;
  stdin?: string;
  interactive?: boolean;
  setupSql?: string;
  resetDb?: boolean;
  phpRequest?: PhpHttpRequestInput;
  timeoutMs?: number;
}

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  truncated?: boolean;
  needsInput?: boolean;
  htmlPreview?: string;
  sqlTables?: SqlTableResult[];
  sqlNotices?: SqlStatementNotice[];
  consoleLogs?: ConsoleLogEntry[];
}

export interface RunnerProgress {
  stage: "loading" | "compiling" | "running";
  percent?: number;
  message: string;
}

export type RunnerProgressCallback = (progress: RunnerProgress) => void;

export const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_OUTPUT_LINES = 2000;
export const MAX_SQL_PREVIEW_ROWS = 500;
export const DEFAULT_RUN_TIMEOUT_MS = 5000;
export const COMPILE_RUN_TIMEOUT_MS = 18000;

export function truncateOutput(raw: string): { text: string; truncated: boolean } {
  let truncated = false;
  let text = raw;
  const lines = text.split("\n");
  if (lines.length > MAX_OUTPUT_LINES) {
    text = lines.slice(0, MAX_OUTPUT_LINES).join("\n");
    truncated = true;
  }
  const enc = new TextEncoder();
  if (enc.encode(text).byteLength > MAX_OUTPUT_BYTES) {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (enc.encode(text.slice(0, mid)).byteLength <= MAX_OUTPUT_BYTES) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    text = text.slice(0, low);
    truncated = true;
  }
  if (truncated) {
    text += "\n… [output troncato al limite di sicurezza]";
  }
  return { text, truncated };
}
