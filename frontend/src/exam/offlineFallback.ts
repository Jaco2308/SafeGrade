import type { ClientEvent, StudentAnswer } from "../shared/types";
import { hmacSha256Hex, utf8ToBase64 } from "./cryptoFallback";

export interface StoredAuthSession {
  authToken: string;
  submissionHmacKey: string;
  studentId: string;
  submissionId: string;
  studentName: string;
}

export interface OfflineLockedState {
  sessionToken: string;
  studentId: string;
  submissionId: string;
  studentName: string;
  consegnaJson: string;
  lockedAt: string;
}

function authStorageKey(sessionToken: string): string {
  return `safegrade_auth_${sessionToken}`;
}

function offlineLockStorageKey(sessionToken: string): string {
  return `safegrade_offline_lock_${sessionToken}`;
}

export function draftStorageKey(sessionToken: string, studentId: string): string {
  return `safegrade_draft_${sessionToken}_${studentId}`;
}

/**
 * Persists the student Bearer token strictly in `sessionStorage` (survives F5 reload
 * within the same SEB process, but forces teacher-approved re-entry after PC reboot or SEB restart).
 */
export function saveStoredAuth(sessionToken: string, auth: StoredAuthSession): void {
  const serialized = JSON.stringify(auth);
  try {
    sessionStorage.setItem(authStorageKey(sessionToken), serialized);
  } catch {
    // Ignore sessionStorage restrictions.
  }
  try {
    localStorage.removeItem(authStorageKey(sessionToken));
  } catch {
    // Clean up any legacy localStorage auth entry.
  }
}

export function loadStoredAuth(sessionToken: string): StoredAuthSession | null {
  try {
    const raw = sessionStorage.getItem(authStorageKey(sessionToken));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAuthSession>;
    if (
      typeof parsed.authToken === "string" &&
      parsed.authToken &&
      typeof parsed.submissionId === "string"
    ) {
      return parsed as StoredAuthSession;
    }
  } catch {
    return null;
  }
  return null;
}

export function saveOfflineLocked(state: OfflineLockedState): void {
  try {
    localStorage.setItem(offlineLockStorageKey(state.sessionToken), JSON.stringify(state));
  } catch {
    // Best-effort offline lock persistence.
  }
}

export function loadOfflineLocked(sessionToken: string): OfflineLockedState | null {
  try {
    const raw = localStorage.getItem(offlineLockStorageKey(sessionToken));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineLockedState>;
    if (
      typeof parsed.sessionToken === "string" &&
      typeof parsed.studentId === "string" &&
      typeof parsed.submissionId === "string" &&
      typeof parsed.studentName === "string" &&
      typeof parsed.consegnaJson === "string" &&
      parsed.consegnaJson.length > 0
    ) {
      return {
        sessionToken: parsed.sessionToken,
        studentId: parsed.studentId,
        submissionId: parsed.submissionId,
        studentName: parsed.studentName,
        consegnaJson: parsed.consegnaJson,
        lockedAt: typeof parsed.lockedAt === "string" ? parsed.lockedAt : new Date().toISOString(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function clearOfflineLocked(sessionToken: string): void {
  try {
    localStorage.removeItem(offlineLockStorageKey(sessionToken));
  } catch {
    // Ignore.
  }
}

export function saveLocalDraft(
  sessionToken: string,
  studentId: string,
  answers: Record<string, StudentAnswer>,
  clientEvents: ClientEvent[]
): void {
  try {
    localStorage.setItem(
      draftStorageKey(sessionToken, studentId),
      JSON.stringify({
        answers,
        client_events: clientEvents,
        saved_at: new Date().toISOString(),
      })
    );
  } catch {
    // Best-effort draft cache.
  }
}

export function clearStudentSessionStorage(sessionToken: string, studentId?: string): void {
  const authKey = authStorageKey(sessionToken);
  try {
    sessionStorage.removeItem(authKey);
  } catch {
    // Ignore.
  }
  try {
    localStorage.removeItem(authKey);
  } catch {
    // Ignore.
  }
  if (studentId) {
    const draftKey = draftStorageKey(sessionToken, studentId);
    try {
      sessionStorage.removeItem(draftKey);
    } catch {
      // Ignore.
    }
    try {
      localStorage.removeItem(draftKey);
    } catch {
      // Ignore.
    }
  }
}

export async function buildSignedConsegnaV2(params: {
  sessionToken: string;
  studentId: string;
  submissionId: string;
  submissionHmacKey: string;
  answers: Record<string, StudentAnswer>;
  clientEvents: ClientEvent[];
  theoryLockedAt?: string | null;
}): Promise<string> {
  const payload = {
    version: 2,
    session_token: params.sessionToken,
    student_id: params.studentId,
    submission_id: params.submissionId,
    answers: params.answers,
    client_events: params.clientEvents.slice(-500),
    theory_locked_at: params.theoryLockedAt ?? null,
    client_created_at: new Date().toISOString(),
  };

  const payloadB64 = utf8ToBase64(JSON.stringify(payload));
  const signature = await hmacSha256Hex(params.submissionHmacKey, payloadB64);

  return JSON.stringify(
    {
      format: "safegrade-consegna-v2",
      payload_b64: payloadB64,
      signature,
    },
    null,
    2
  );
}

export function downloadConsegnaFile(studentName: string, content: string): void {
  const safeBase =
    studentName
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "studente";
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeBase}_verifica.consegna`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
