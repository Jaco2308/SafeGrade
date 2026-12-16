import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Lock,
  Monitor,
  Moon,
  RefreshCw,
  Send,
  Sun,
} from "lucide-react";
import { RunnableCodeEditor } from "../shared/RunnableCodeEditor";
import {
  disposeAllRunners,
  disposeRunnerLanguage,
} from "../shared/runner/runnerManager";
import { MarkdownView } from "../shared/MarkdownView";
import { CODE_LANGUAGE_LABELS } from "../shared/types";
import type { ClientEvent, CodeLanguage, StudentAnswer } from "../shared/types";
import {
  buildSignedConsegnaV2,
  clearOfflineLocked,
  clearStudentSessionStorage,
  downloadConsegnaFile,
  loadOfflineLocked,
  loadStoredAuth,
  saveLocalDraft,
  saveOfflineLocked,
  saveStoredAuth,
  type OfflineLockedState,
} from "./offlineFallback";

interface PublicStudent {
  id: string;
  last_name: string;
  first_name: string;
  status: string;
  reauth_pending: boolean;
  reopen_granted?: boolean;
}

interface PublicInfo {
  exam_title: string;
  subject: string;
  duration_minutes: number;
  ends_at: string;
  server_now: string;
  students: PublicStudent[];
}

interface SanitizedQuestion {
  id: string;
  number: number;
  q_type: "closed" | "open" | "code";
  prompt_md: string;
  options: Array<{ index: number; text: string }>;
  multi_select: boolean;
  code_language: CodeLanguage | null;
  starter_code: string | null;
  allow_code_run?: boolean;
  code_setup_script?: string;
  sample_stdin?: string;
  max_points: number;
}

interface AuthorizedPayload {
  session_id: string;
  submission_id: string;
  student_id: string;
  student_name: string;
  exam_title: string;
  subject: string;
  auth_token: string;
  submission_hmac_key: string;
  effective_ends_at: string;
  server_now: string;
  allowed_run_languages?: CodeLanguage[];
  lock_sections?: boolean;
  render_prompt_code_as_image?: boolean;
  theory_locked_at?: string | null;
  saved_answers: Record<string, StudentAnswer>;
  questions: SanitizedQuestion[];
}

interface SubmittedReceipt {
  submitted_at: string;
  receipt_id: string;
  status: string;
}

type ScreenState =
  | "loading"
  | "error"
  | "login"
  | "reauth_waiting"
  | "exam"
  | "offline_fallback"
  | "offline_locked"
  | "submitted_receipt";

function isFinalSubmissionStatus(status: string): boolean {
  return (
    status === "submitted" ||
    status === "late" ||
    status === "offline_imported" ||
    status === "force_submitted"
  );
}

type StudentTheme = "system" | "dark" | "light";

const STUDENT_THEME_OPTIONS: {
  id: StudentTheme;
  label: string;
  icon: typeof Monitor;
}[] = [
  { id: "system", label: "Tema sistema", icon: Monitor },
  { id: "dark", label: "Tema scuro", icon: Moon },
  { id: "light", label: "Tema chiaro", icon: Sun },
];

function loadStudentTheme(): StudentTheme {
  try {
    const saved = localStorage.getItem("safegrade_theme");
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // Ignore storage restriction
  }
  return "system";
}

function applyStudentTheme(mode: StudentTheme) {
  try {
    if (mode === "system") {
      delete document.documentElement.dataset.mode;
      localStorage.removeItem("safegrade_theme");
    } else {
      document.documentElement.dataset.mode = mode;
      localStorage.setItem("safegrade_theme", mode);
    }
  } catch {
    // Ignore storage restriction
  }
}

const ZOOM_MIN = 90;
const ZOOM_MAX = 150;
const ZOOM_STEP = 10;

function loadStudentZoom(): number {
  try {
    const raw = Number(localStorage.getItem("safegrade_exam_zoom"));
    if (Number.isFinite(raw) && raw >= ZOOM_MIN && raw <= ZOOM_MAX) {
      return Math.round(raw / ZOOM_STEP) * ZOOM_STEP;
    }
  } catch {
    // Ignore storage restriction
  }
  return 100;
}

function applyStudentZoom(pct: number) {
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(pct)));
  document.documentElement.style.fontSize = `${clamped}%`;
  try {
    if (clamped === 100) {
      localStorage.removeItem("safegrade_exam_zoom");
    } else {
      localStorage.setItem("safegrade_exam_zoom", String(clamped));
    }
  } catch {
    // Ignore storage restriction
  }
}

function StudentDisplayControls({
  theme,
  onThemeChange,
  zoomPct,
  onZoomChange,
}: {
  theme: StudentTheme;
  onThemeChange: (next: StudentTheme) => void;
  zoomPct: number;
  onZoomChange: (next: number) => void;
}) {
  return (
    <div className="row-gap-xs">
      <div className="theme-switch" role="group" aria-label="Dimensione testo verifica">
        <button
          type="button"
          className="theme-btn zoom-btn measured"
          aria-label="Riduci dimensione caratteri"
          title="Riduci dimensione caratteri"
          disabled={zoomPct <= ZOOM_MIN}
          onClick={() => onZoomChange(Math.max(ZOOM_MIN, zoomPct - ZOOM_STEP))}
        >
          A-
        </button>
        <button
          type="button"
          className="theme-btn zoom-btn zoom-btn--pct measured"
          aria-label={`Dimensione caratteri ${zoomPct}%, clicca per ripristinare`}
          title="Ripristina 100%"
          onClick={() => onZoomChange(100)}
        >
          {zoomPct}%
        </button>
        <button
          type="button"
          className="theme-btn zoom-btn measured"
          aria-label="Ingrandisci dimensione caratteri"
          title="Ingrandisci dimensione caratteri"
          disabled={zoomPct >= ZOOM_MAX}
          onClick={() => onZoomChange(Math.min(ZOOM_MAX, zoomPct + ZOOM_STEP))}
        >
          A+
        </button>
      </div>

      <div className="theme-switch" role="group" aria-label="Tema interfaccia">
        {STUDENT_THEME_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          return (
            <button
              key={opt.id}
              type="button"
              className="theme-btn"
              aria-label={opt.label}
              title={opt.label}
              aria-pressed={theme === opt.id}
              onClick={() => onThemeChange(opt.id)}
            >
              <Icon size={15} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function parseSessionTokenFromUrl(): string | null {
  const m = window.location.pathname.match(/\/exam\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function ExamApp() {
  const sessionToken = useMemo(() => parseSessionTokenFromUrl(), []);
  const [theme, setTheme] = useState<StudentTheme>(() => loadStudentTheme());
  const [zoomPct, setZoomPct] = useState<number>(() => loadStudentZoom());

  const handleThemeChange = useCallback((next: StudentTheme) => {
    setTheme(next);
    applyStudentTheme(next);
  }, []);

  const handleZoomChange = useCallback((next: number) => {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    setZoomPct(clamped);
    applyStudentZoom(clamped);
  }, []);

  useEffect(() => {
    applyStudentTheme(theme);
  }, [theme]);

  useEffect(() => {
    applyStudentZoom(zoomPct);
  }, [zoomPct]);

  const [screen, setScreen] = useState<ScreenState>("loading");
  const [fatalError, setFatalError] = useState("");
  const [info, setInfo] = useState<PublicInfo | null>(null);

  const [selectedStudentId, setSelectedStudentId] = useState("");
  const [pinCode, setPinCode] = useState("");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  const [examSession, setExamSession] = useState<AuthorizedPayload | null>(null);
  const [allowedRunLanguages, setAllowedRunLanguages] = useState<CodeLanguage[]>([]);
  const [answers, setAnswers] = useState<Record<string, StudentAnswer>>({});
  const [effectiveEndsAt, setEffectiveEndsAt] = useState("");
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [remainingMs, setRemainingMs] = useState(0);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveMessage, setSaveMessage] = useState("");

  const [confirmUnanswered, setConfirmUnanswered] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<SubmittedReceipt | null>(null);
  const [consegnaJson, setConsegnaJson] = useState("");
  const [copiedFallback, setCopiedFallback] = useState(false);
  const [offlineLocked, setOfflineLocked] = useState<OfflineLockedState | null>(null);
  const [offlineBannerVisible, setOfflineBannerVisible] = useState(false);
  const [offlineLockCheckMsg, setOfflineLockCheckMsg] = useState("");
  const [theoryLockedAt, setTheoryLockedAt] = useState<string | null>(null);
  const [confirmLockTheoryOpen, setConfirmLockTheoryOpen] = useState(false);
  const [lockingTheory, setLockingTheory] = useState(false);
  const [clipboardToast, setClipboardToast] = useState("");

  const answersRef = useRef(answers);
  answersRef.current = answers;
  const dirtyRef = useRef(false);
  const pendingEventsRef = useRef<ClientEvent[]>([]);
  const allEventsRef = useRef<ClientEvent[]>([]);
  const autoSubmittedRef = useRef(false);
  const consecutiveHbFailuresRef = useRef(0);
  const lastTickMsRef = useRef(Date.now());
  const lastCopyBlockAtRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);
  const lockTheoryDialogRef = useRef<HTMLDialogElement | null>(null);

  const pushEvent = useCallback((ev: ClientEvent) => {
    pendingEventsRef.current = [...pendingEventsRef.current, ev].slice(-200);
    allEventsRef.current = [...allEventsRef.current, ev].slice(-500);
  }, []);

  const handleClipboardBlocked = useCallback(() => {
    const now = Date.now();
    if (now - lastCopyBlockAtRef.current >= 10000) {
      lastCopyBlockAtRef.current = now;
      pushEvent({ event: "copy_blocked", at: new Date().toISOString() });
    }
    setClipboardToast("Copia e incolla disattivati durante la verifica.");
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setClipboardToast("");
    }, 2400);
  }, [pushEvent]);

  const applyAuthorizedSession = useCallback(
    (payload: AuthorizedPayload) => {
      if (!sessionToken) return;
      saveStoredAuth(sessionToken, {
        authToken: payload.auth_token,
        submissionHmacKey: payload.submission_hmac_key,
        studentId: payload.student_id,
        submissionId: payload.submission_id,
        studentName: payload.student_name,
      });

      const initialAnswers: Record<string, StudentAnswer> = {};
      for (const q of payload.questions) {
        const saved = payload.saved_answers[q.id];
        if (saved) {
          initialAnswers[q.id] = saved;
        } else if (q.q_type === "code" && q.starter_code) {
          initialAnswers[q.id] = { selected_indices: [], text: q.starter_code };
        }
      }

      const srvNow = Date.parse(payload.server_now);
      if (!Number.isNaN(srvNow)) {
        setServerOffsetMs(srvNow - Date.now());
      }
      setExamSession(payload);
      setAllowedRunLanguages(payload.allowed_run_languages ?? []);
      setTheoryLockedAt(payload.theory_locked_at ?? null);
      setAnswers(initialAnswers);
      answersRef.current = initialAnswers;
      setEffectiveEndsAt(payload.effective_ends_at);
      autoSubmittedRef.current = false;
      dirtyRef.current = false;
      setSaveState("saved");
      setSaveMessage("Connesso");
      setScreen("exam");
    },
    [sessionToken]
  );

  const checkRemoteFinalStatus = useCallback(
    async (studentId: string, submissionId: string): Promise<"final" | "reopened" | "open"> => {
      if (!sessionToken) return "open";
      try {
        const resp = await fetch(`/api/exam/${sessionToken}/info`, { cache: "no-store" });
        if (!resp.ok) return "open";
        const data = (await resp.json()) as PublicInfo;
        const me = data.students.find((s) => s.id === studentId);
        if (!me) return "open";
        if (isFinalSubmissionStatus(me.status)) {
          clearOfflineLocked(sessionToken);
          clearStudentSessionStorage(sessionToken, studentId);
          setOfflineLocked(null);
          setReceipt({
            submitted_at: new Date().toISOString(),
            receipt_id: submissionId,
            status: me.status,
          });
          setScreen("submitted_receipt");
          return "final";
        }
        if (me.reopen_granted) {
          clearOfflineLocked(sessionToken);
          clearStudentSessionStorage(sessionToken, studentId);
          setOfflineLocked(null);
          setInfo(data);
          setScreen("login");
          return "reopened";
        }
      } catch {
        // Offline or server unreachable; keep current state.
      }
      return "open";
    },
    [sessionToken]
  );

  const bootstrap = useCallback(async () => {
    if (!sessionToken) {
      setFatalError("URL della sessione non valido.");
      setScreen("error");
      return;
    }

    setScreen("loading");
    setFatalError("");

    // Hermetic offline lock (`#6`): if this student already downloaded `.consegna`,
    // never allow silently re-entering `"exam"` upon reconnection.
    const existingLock = loadOfflineLocked(sessionToken);
    if (existingLock) {
      const outcome = await checkRemoteFinalStatus(
        existingLock.studentId,
        existingLock.submissionId
      );
      if (outcome !== "open") return;
      setOfflineLocked(existingLock);
      setConsegnaJson(existingLock.consegnaJson);
      setScreen("offline_locked");
      return;
    }

    try {
      const stored = loadStoredAuth(sessionToken);
      if (stored) {
        const resumeResp = await fetch(`/api/exam/${sessionToken}/resume`, {
          headers: { Authorization: `Bearer ${stored.authToken}` },
          cache: "no-store",
        });
        if (resumeResp.ok) {
          const data = (await resumeResp.json()) as
            | AuthorizedPayload
            | {
                already_submitted: true;
                submitted_at: string;
                receipt_id: string;
                status: string;
              };
          if ("already_submitted" in data && data.already_submitted) {
            clearOfflineLocked(sessionToken);
            clearStudentSessionStorage(sessionToken, stored.studentId);
            setReceipt({
              submitted_at: data.submitted_at,
              receipt_id: data.receipt_id,
              status: data.status,
            });
            setScreen("submitted_receipt");
            return;
          }
          applyAuthorizedSession(data as AuthorizedPayload);
          return;
        }
        if (resumeResp.status === 401) {
          clearStudentSessionStorage(sessionToken, stored.studentId);
          const outcome = await checkRemoteFinalStatus(stored.studentId, stored.submissionId);
          if (outcome === "final") return;
        }
      }

      const infoResp = await fetch(`/api/exam/${sessionToken}/info`, {
        cache: "no-store",
      });
      const body = await infoResp.json().catch(() => null);
      if (!infoResp.ok) {
        setFatalError(
          body?.message || "Impossibile aprire la verifica. Controlla l’accesso SEB."
        );
        setScreen("error");
        return;
      }
      setInfo(body as PublicInfo);
      setScreen("login");
    } catch {
      setFatalError("Server non raggiungibile. Verifica la connessione di rete.");
      setScreen("error");
    }
  }, [applyAuthorizedSession, checkRemoteFinalStatus, sessionToken]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const handleLogin = useCallback(
    async (overrideStudentId?: string, overridePin?: string) => {
      if (!sessionToken) return;
      const stuId = (overrideStudentId ?? selectedStudentId).trim();
      const pin = (overridePin ?? pinCode).trim();
      if (!stuId || !pin) {
        setAuthError("Seleziona il tuo nominativo e inserisci il PIN a 4 cifre.");
        return;
      }

      setAuthBusy(true);
      setAuthError("");
      try {
        const resp = await fetch(`/api/exam/${sessionToken}/auth`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ student_id: stuId, pin_code: pin }),
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok) {
          applyAuthorizedSession(data as AuthorizedPayload);
          return;
        }
        if (resp.status === 423 || data?.code === "REAUTH_REQUIRED") {
          setScreen("reauth_waiting");
          return;
        }
        if (data?.code === "ALREADY_SUBMITTED") {
          setReceipt({
            submitted_at: data.submitted_at || new Date().toISOString(),
            receipt_id: data.receipt_id || "-",
            status: "submitted",
          });
          setScreen("submitted_receipt");
          return;
        }
        setAuthError(data?.message || "Accesso negato.");
      } catch {
        setAuthError("Errore di rete durante la verifica del PIN.");
      } finally {
        setAuthBusy(false);
      }
    },
    [applyAuthorizedSession, pinCode, selectedStudentId, sessionToken]
  );

  const openOfflineFallback = useCallback(async () => {
    if (!examSession || !sessionToken) return;
    const envelope = await buildSignedConsegnaV2({
      sessionToken,
      studentId: examSession.student_id,
      submissionId: examSession.submission_id,
      submissionHmacKey: examSession.submission_hmac_key,
      answers: answersRef.current,
      clientEvents: allEventsRef.current,
      theoryLockedAt,
    });
    setConsegnaJson(envelope);
    setScreen("offline_fallback");
  }, [examSession, sessionToken, theoryLockedAt]);

  const sealAndExportOffline = useCallback(
    (action: "download" | "copy") => {
      if (!examSession || !sessionToken || !consegnaJson) return;
      if (action === "download") {
        downloadConsegnaFile(examSession.student_name, consegnaJson);
      } else {
        void navigator.clipboard.writeText(consegnaJson);
        setCopiedFallback(true);
      }
      const lockedState: OfflineLockedState = {
        sessionToken,
        studentId: examSession.student_id,
        submissionId: examSession.submission_id,
        studentName: examSession.student_name,
        consegnaJson,
        lockedAt: new Date().toISOString(),
      };
      saveOfflineLocked(lockedState);
      clearStudentSessionStorage(sessionToken, examSession.student_id);
      setOfflineLocked(lockedState);
      setOfflineLockCheckMsg("");
      setScreen("offline_locked");
    },
    [consegnaJson, examSession, sessionToken]
  );

  const executeSubmit = useCallback(async () => {
    if (!examSession || !sessionToken || submitting) return;
    setSubmitting(true);

    const eventsToSend = pendingEventsRef.current.slice(0, 200);
    const payloadStr = JSON.stringify({
      answers: answersRef.current,
      client_events: eventsToSend,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetch(`/api/exam/${sessionToken}/submit`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${examSession.auth_token}`,
          },
          body: payloadStr,
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.ok) {
          pendingEventsRef.current = [];
          clearOfflineLocked(sessionToken);
          clearStudentSessionStorage(sessionToken, examSession.student_id);
          setReceipt({
            submitted_at: data.submitted_at,
            receipt_id: data.receipt_id,
            status: data.status || "submitted",
          });
          setScreen("submitted_receipt");
          setSubmitting(false);
          return;
        }
        if (resp.status === 401) {
          const outcome = await checkRemoteFinalStatus(
            examSession.student_id,
            examSession.submission_id
          );
          if (outcome === "final") {
            setSubmitting(false);
            return;
          }
        }
        if (resp.status === 401 || resp.status === 403) {
          setSaveState("error");
          setSaveMessage(data?.message || "Invio rifiutato dal server.");
          break;
        }
      } catch {
        if (attempt === 0) {
          await new Promise((res) => setTimeout(res, 1200));
        }
      }
    }

    setSubmitting(false);
    await openOfflineFallback();
  }, [examSession, openOfflineFallback, sessionToken, submitting]);

  const sendAutosave = useCallback(async () => {
    if (!examSession || !sessionToken || screen !== "exam") return;
    setSaveState("saving");
    const batch = pendingEventsRef.current.slice(0, 100);
    saveLocalDraft(
      sessionToken,
      examSession.student_id,
      answersRef.current,
      allEventsRef.current
    );

    try {
      const resp = await fetch(`/api/exam/${sessionToken}/autosave`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${examSession.auth_token}`,
        },
        body: JSON.stringify({
          answers: answersRef.current,
          client_events: batch,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 409) {
        clearOfflineLocked(sessionToken);
        clearStudentSessionStorage(sessionToken, examSession.student_id);
        setReceipt({
          submitted_at: data?.submitted_at || new Date().toISOString(),
          receipt_id: data?.receipt_id || examSession.submission_id,
          status: data?.status || "force_submitted",
        });
        setScreen("submitted_receipt");
        return;
      }
      if (resp.status === 401) {
        const outcome = await checkRemoteFinalStatus(
          examSession.student_id,
          examSession.submission_id
        );
        if (outcome === "final") return;
      }
      if (!resp.ok) {
        setSaveState("error");
        setSaveMessage("Salvataggio locale attivo (rete assente)");
        return;
      }
      pendingEventsRef.current = pendingEventsRef.current.slice(batch.length);
      dirtyRef.current = false;
      const srvNow = Date.parse(data.server_now);
      if (!Number.isNaN(srvNow)) {
        setServerOffsetMs(srvNow - Date.now());
      }
      if (typeof data.effective_ends_at === "string") {
        setEffectiveEndsAt(data.effective_ends_at);
      }
      if (Array.isArray(data.allowed_run_languages)) {
        const nextAllowed = data.allowed_run_languages as CodeLanguage[];
        setAllowedRunLanguages((prev) => {
          for (const lang of prev) {
            if (!nextAllowed.includes(lang)) {
              disposeRunnerLanguage(lang);
            }
          }
          return nextAllowed;
        });
      }
      setSaveState("saved");
      setSaveMessage(`Salvato alle ${new Date().toLocaleTimeString("it-IT")}`);
      if (data.auto_submit_required && !autoSubmittedRef.current) {
        autoSubmittedRef.current = true;
        const jitter = Math.floor(Math.random() * 3000);
        setTimeout(() => {
          void executeSubmit();
        }, jitter);
      }
    } catch {
      setSaveState("error");
      setSaveMessage("Connessione persa: bozza salvata sul PC");
    }
  }, [examSession, executeSubmit, screen, sessionToken]);

  useEffect(() => {
    if (screen !== "exam") return;
    const delayMs = 15000 + Math.floor(Math.random() * 3000);
    const id = setInterval(() => {
      void sendAutosave();
    }, delayMs);
    return () => clearInterval(id);
  }, [screen, sendAutosave]);

  // Screen Wake Lock API (`#5`): best-effort keep screen awake while exam is open
  useEffect(() => {
    if (screen !== "exam") return;
    const nav = navigator as Navigator & {
      wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> };
    };
    if (!nav.wakeLock) return;

    let sentinel: { release(): Promise<void> } | null = null;
    let active = true;

    const acquire = async () => {
      try {
        const lock = await nav.wakeLock?.request("screen");
        if (!active) {
          await lock?.release().catch(() => {});
          return;
        }
        sentinel = lock ?? null;
      } catch {
        // Ignore browser/SEB policies that reject Wake Lock.
      }
    };

    const onVis = () => {
      if (!document.hidden && active) {
        void acquire();
      }
    };

    void acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVis);
      void sentinel?.release().catch(() => {});
    };
  }, [screen]);

  // 8s Heartbeat + Clock-Jump / Sleep detection (`#5`, `#6`)
  useEffect(() => {
    if (screen !== "exam" || !examSession || !sessionToken) return;
    consecutiveHbFailuresRef.current = 0;
    lastTickMsRef.current = Date.now();

    const sendHeartbeat = async () => {
      const batch = pendingEventsRef.current.slice(0, 50);
      try {
        const resp = await fetch(`/api/exam/${sessionToken}/heartbeat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${examSession.auth_token}`,
          },
          body: JSON.stringify({ client_events: batch }),
          cache: "no-store",
        });
        const data = await resp.json().catch(() => null);
        if (resp.status === 409) {
          clearOfflineLocked(sessionToken);
          clearStudentSessionStorage(sessionToken, examSession.student_id);
          setReceipt({
            submitted_at: data?.submitted_at || new Date().toISOString(),
            receipt_id: data?.receipt_id || examSession.submission_id,
            status: data?.status || "force_submitted",
          });
          setScreen("submitted_receipt");
          return;
        }
        if (resp.status === 401) {
          const outcome = await checkRemoteFinalStatus(
            examSession.student_id,
            examSession.submission_id
          );
          if (outcome === "final") return;
          clearStudentSessionStorage(sessionToken, examSession.student_id);
          setAuthError("La sessione è stata revocata dal docente. Effettua nuovamente l’accesso.");
          void bootstrap();
          return;
        }
        if (!resp.ok) {
          consecutiveHbFailuresRef.current += 1;
          if (consecutiveHbFailuresRef.current >= 2) {
            setOfflineBannerVisible(true);
          }
          return;
        }

        pendingEventsRef.current = pendingEventsRef.current.slice(batch.length);
        const wasOffline = consecutiveHbFailuresRef.current >= 2;
        consecutiveHbFailuresRef.current = 0;
        setOfflineBannerVisible(false);
        if (wasOffline) {
          pushEvent({ event: "connection_restored", at: new Date().toISOString() });
          void sendAutosave();
        }
        const srvNow = Date.parse(data.server_now);
        if (!Number.isNaN(srvNow)) {
          setServerOffsetMs(srvNow - Date.now());
        }
        if (typeof data.effective_ends_at === "string") {
          setEffectiveEndsAt(data.effective_ends_at);
        }
        if (Array.isArray(data.allowed_run_languages)) {
          const nextAllowed = data.allowed_run_languages as CodeLanguage[];
          setAllowedRunLanguages((prev) => {
            for (const lang of prev) {
              if (!nextAllowed.includes(lang)) {
                disposeRunnerLanguage(lang);
              }
            }
            return nextAllowed;
          });
        }
        if (data.auto_submit_required && !autoSubmittedRef.current) {
          autoSubmittedRef.current = true;
          const jitter = Math.floor(Math.random() * 2500);
          setTimeout(() => {
            void executeSubmit();
          }, jitter);
        }
      } catch {
        consecutiveHbFailuresRef.current += 1;
        if (consecutiveHbFailuresRef.current >= 2) {
          setOfflineBannerVisible(true);
        }
      }
    };

    void sendHeartbeat();
    const hbId = setInterval(() => {
      void sendHeartbeat();
    }, 8000);
    return () => clearInterval(hbId);
  }, [bootstrap, checkRemoteFinalStatus, examSession, executeSubmit, pushEvent, screen, sendAutosave, sessionToken]);

  // Passive status polling while locked in `offline_locked` (`#6`)
  useEffect(() => {
    if (screen !== "offline_locked" || !offlineLocked) return;
    const poll = setInterval(() => {
      void checkRemoteFinalStatus(offlineLocked.studentId, offlineLocked.submissionId);
    }, 10000);
    return () => clearInterval(poll);
  }, [checkRemoteFinalStatus, offlineLocked, screen]);

  useEffect(() => {
    if (screen !== "exam" || !effectiveEndsAt) return;
    lastTickMsRef.current = Date.now();
    const updateTimer = () => {
      const nowLocal = Date.now();
      if (nowLocal - lastTickMsRef.current > 20000) {
        pushEvent({ event: "sleep_resume", at: new Date().toISOString() });
      }
      lastTickMsRef.current = nowLocal;

      const endMs = Date.parse(effectiveEndsAt);
      if (Number.isNaN(endMs)) return;
      const nowEstimated = nowLocal + serverOffsetMs;
      const diff = endMs - nowEstimated;
      setRemainingMs(Math.max(0, diff));
      if (diff <= 0 && !autoSubmittedRef.current) {
        autoSubmittedRef.current = true;
        const jitter = Math.floor(Math.random() * 3000);
        setTimeout(() => {
          void executeSubmit();
        }, jitter);
      }
    };
    updateTimer();
    const tick = setInterval(updateTimer, 1000);
    return () => clearInterval(tick);
  }, [effectiveEndsAt, executeSubmit, pushEvent, screen, serverOffsetMs]);

  useEffect(() => {
    if (screen !== "exam") return;
    const onVisibility = () => {
      if (document.hidden) {
        pushEvent({ event: "visibility_hidden", at: new Date().toISOString() });
      }
    };
    const onBlur = () => {
      pushEvent({ event: "window_blur", at: new Date().toISOString() });
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
    };
  }, [pushEvent, screen]);

  useEffect(() => {
    if (
      screen === "submitted_receipt" ||
      screen === "offline_fallback" ||
      screen === "offline_locked"
    ) {
      disposeAllRunners();
    }
  }, [screen]);

  useEffect(() => {
    return () => {
      disposeAllRunners();
    };
  }, []);

  // Global anti-copy lockdown during active exam (`#2`, `#3`)
  useEffect(() => {
    if (screen !== "exam") return;
    const blockClipboardEvent = (e: Event) => {
      e.preventDefault();
      handleClipboardBlocked();
    };
    const blockDragOrMenu = (e: Event) => {
      e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "c" || key === "v" || key === "x") {
        e.preventDefault();
        handleClipboardBlocked();
      }
    };
    document.addEventListener("copy", blockClipboardEvent, true);
    document.addEventListener("cut", blockClipboardEvent, true);
    document.addEventListener("paste", blockClipboardEvent, true);
    document.addEventListener("drop", blockClipboardEvent, true);
    document.addEventListener("dragstart", blockDragOrMenu, true);
    document.addEventListener("contextmenu", blockDragOrMenu, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("copy", blockClipboardEvent, true);
      document.removeEventListener("cut", blockClipboardEvent, true);
      document.removeEventListener("paste", blockClipboardEvent, true);
      document.removeEventListener("drop", blockClipboardEvent, true);
      document.removeEventListener("dragstart", blockDragOrMenu, true);
      document.removeEventListener("contextmenu", blockDragOrMenu, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleClipboardBlocked, screen]);

  useEffect(() => {
    const dialog = lockTheoryDialogRef.current;
    if (!dialog) return;
    if (confirmLockTheoryOpen && !dialog.open) {
      dialog.showModal();
    } else if (!confirmLockTheoryOpen && dialog.open) {
      dialog.close();
    }
  }, [confirmLockTheoryOpen]);

  const handleConfirmLockTheory = useCallback(async () => {
    if (!examSession || !sessionToken || lockingTheory) return;
    setLockingTheory(true);
    try {
      const batch = pendingEventsRef.current.slice(0, 100);
      const resp = await fetch(`/api/exam/${sessionToken}/lock-theory`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${examSession.auth_token}`,
        },
        body: JSON.stringify({
          answers: answersRef.current,
          client_events: batch,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 409) {
        clearOfflineLocked(sessionToken);
        clearStudentSessionStorage(sessionToken, examSession.student_id);
        setReceipt({
          submitted_at: data?.submitted_at || new Date().toISOString(),
          receipt_id: data?.receipt_id || examSession.submission_id,
          status: data?.status || "force_submitted",
        });
        setConfirmLockTheoryOpen(false);
        setScreen("submitted_receipt");
        return;
      }
      if (resp.ok && data?.ok) {
        pendingEventsRef.current = pendingEventsRef.current.slice(batch.length);
        setTheoryLockedAt(data.theory_locked_at || new Date().toISOString());
        setConfirmLockTheoryOpen(false);
        setSaveState("saved");
        setSaveMessage("Teoria bloccata: sezione codice attiva");
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        setSaveState("error");
        setSaveMessage(data?.message || "Impossibile passare al codice ora (controlla la rete).");
        setConfirmLockTheoryOpen(false);
      }
    } catch {
      setSaveState("error");
      setSaveMessage("Rete assente: impossibile bloccare la teoria in questo momento.");
      setConfirmLockTheoryOpen(false);
    } finally {
      setLockingTheory(false);
    }
  }, [examSession, lockingTheory, sessionToken]);

  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;
    if (confirmUnanswered.length > 0 && !dialog.open) {
      dialog.showModal();
    } else if (confirmUnanswered.length === 0 && dialog.open) {
      dialog.close();
    }
  }, [confirmUnanswered]);

  // All hooks must execute unconditionally before any early screen return (React Rules of Hooks).
  const allQuestions = examSession?.questions ?? [];
  const hasTheoryQuestions = allQuestions.some((q) => q.q_type !== "code");
  const hasCodeQuestions = allQuestions.some((q) => q.q_type === "code");
  const sectionsActive = Boolean(
    examSession?.lock_sections && hasTheoryQuestions && hasCodeQuestions
  );
  const currentPhase: "all" | "theory" | "code" = !sectionsActive
    ? "all"
    : theoryLockedAt
      ? "code"
      : "theory";
  const visibleQuestions = useMemo(() => {
    const list = examSession?.questions ?? [];
    if (currentPhase === "theory") {
      return list.filter((q) => q.q_type !== "code");
    }
    if (currentPhase === "code") {
      return list.filter((q) => q.q_type === "code");
    }
    return list;
  }, [currentPhase, examSession]);

  function updateClosedOption(q: SanitizedQuestion, origIdx: number) {
    setAnswers((prev) => {
      const current = prev[q.id]?.selected_indices ?? [];
      let nextIndices: number[];
      if (q.multi_select) {
        nextIndices = current.includes(origIdx)
          ? current.filter((x) => x !== origIdx)
          : [...current, origIdx];
      } else {
        nextIndices = [origIdx];
      }
      const next = {
        ...prev,
        [q.id]: { selected_indices: nextIndices, text: "" },
      };
      answersRef.current = next;
      dirtyRef.current = true;
      return next;
    });
  }

  function updateTextAnswer(qId: string, text: string) {
    setAnswers((prev) => {
      const next = {
        ...prev,
        [qId]: { selected_indices: [], text },
      };
      answersRef.current = next;
      dirtyRef.current = true;
      return next;
    });
  }

  function handleManualSubmitClick() {
    if (!examSession) return;
    const emptyNumbers = examSession.questions
      .filter((q) => {
        const a = answersRef.current[q.id];
        if (!a) return true;
        return q.q_type === "closed" ? a.selected_indices.length === 0 : a.text.trim() === "";
      })
      .map((q) => q.number);

    if (emptyNumbers.length > 0) {
      setConfirmUnanswered(emptyNumbers);
    } else {
      void executeSubmit();
    }
  }

  if (screen === "loading") {
    return (
      <main className="exam-shell">
        <div className="skeleton-stack" aria-busy="true" aria-label="Caricamento verifica">
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
        </div>
      </main>
    );
  }

  if (screen === "error") {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="state-panel state-panel--error" role="alert">
          <h1>Accesso alla verifica non disponibile</h1>
          <p>{fatalError}</p>
          <button type="button" className="btn" onClick={() => void bootstrap()}>
            <RefreshCw size={16} aria-hidden="true" />
            Riprova
          </button>
        </section>
      </main>
    );
  }

  if (screen === "login" && info) {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <span className="wordmark">SafeGrade</span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="panel-surface stack-md" aria-labelledby="login-heading">
          <div className="view-heading-group">
            <h1 id="login-heading">{info.exam_title}</h1>
            <p className="view-subtitle">
              {info.subject ? `${info.subject} · ` : ""}Durata base{" "}
              <span className="measured">{info.duration_minutes}</span> min
            </p>
          </div>

          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="student-select">
                Studente
              </label>
              <select
                id="student-select"
                className="select"
                value={selectedStudentId}
                onChange={(e) => setSelectedStudentId(e.target.value)}
              >
                <option value="">Seleziona il tuo cognome e nome</option>
                {info.students.map((stu) => (
                  <option key={stu.id} value={stu.id}>
                    {stu.last_name} {stu.first_name}
                    {stu.status === "submitted" ||
                    stu.status === "late" ||
                    stu.status === "offline_imported" ||
                    stu.status === "force_submitted"
                      ? " (Già consegnata)"
                      : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="student-pin">
                PIN personale
              </label>
              <input
                id="student-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                className="input measured"
                placeholder="4 cifre"
                value={pinCode}
                onChange={(e) => setPinCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleLogin();
                }}
              />
            </div>
          </div>

          {authError && (
            <div className="state-panel state-panel--error" role="alert">
              <p>{authError}</p>
            </div>
          )}

          <div className="row-between">
            <p className="field-helper">
              Chiedi il tuo PIN al docente prima di iniziare.
            </p>
            <button
              type="button"
              className={`btn btn--primary ${authBusy ? "is-loading" : ""}`}
              disabled={authBusy}
              onClick={() => void handleLogin()}
            >
              Accedi alla verifica
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (screen === "reauth_waiting") {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <span className="wordmark">SafeGrade</span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="panel-surface stack-md" role="status">
          <div className="view-heading-group">
            <h1>Riammissione in attesa del docente</h1>
            <p className="view-subtitle">
              La tua prova risulta già aperta. È stata inviata una richiesta alla cattedra: attendi l’approvazione del docente e poi premi Riprova accesso.
            </p>
          </div>

          {authError && (
            <div className="state-panel state-panel--error" role="alert">
              <p>{authError}</p>
            </div>
          )}

          <div className="row-gap-xs">
            <button
              type="button"
              className={`btn btn--primary ${authBusy ? "is-loading" : ""}`}
              disabled={authBusy}
              onClick={() => void handleLogin()}
            >
              <RefreshCw size={16} aria-hidden="true" />
              Riprova accesso
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setAuthError("");
                setScreen("login");
              }}
            >
              Torna al login
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (screen === "offline_fallback" && examSession) {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <span className="wordmark">SafeGrade</span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="panel-surface stack-md" role="alert">
          <div className="view-heading-group">
            <h1>Connessione interrotta al momento della consegna</h1>
            <p className="view-subtitle">
              Scarica il file firmato “.consegna” sul desktop oppure riprova l’invio online. Dopo lo scaricamento la prova verrà sigillata e non sarà più modificabile.
            </p>
          </div>

          <div className="row-gap-xs">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => sealAndExportOffline("download")}
            >
              <Download size={16} aria-hidden="true" />
              Scarica .consegna
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => sealAndExportOffline("copy")}
            >
              <Copy size={16} aria-hidden="true" />
              {copiedFallback ? "Copiato" : "Copia contenuto"}
            </button>
            <button
              type="button"
              className={`btn ${submitting ? "is-loading" : ""}`}
              disabled={submitting}
              onClick={() => void executeSubmit()}
            >
              <RefreshCw size={16} aria-hidden="true" />
              Riprova invio online
            </button>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="consegna-raw">
              Pacchetto firmato (.consegna v2)
            </label>
            <textarea
              id="consegna-raw"
              readOnly
              className="textarea measured"
              value={consegnaJson}
              rows={7}
            />
          </div>
        </section>
      </main>
    );
  }

  if (screen === "offline_locked" && offlineLocked) {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <span className="wordmark">SafeGrade</span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="panel-surface stack-md" role="status">
          <div className="row-gap-xs">
            <CheckCircle2 size={22} aria-hidden="true" />
            <h1>Consegna offline sigillata</h1>
          </div>
          <p className="view-subtitle">
            Il pacchetto firmato di <strong>{offlineLocked.studentName}</strong> è stato generato e la verifica è bloccata in sola lettura. Consegna il file “.consegna” al docente.
          </p>

          <div className="row-gap-xs">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() =>
                downloadConsegnaFile(offlineLocked.studentName, offlineLocked.consegnaJson)
              }
            >
              <Download size={16} aria-hidden="true" />
              Scarica di nuovo
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                void navigator.clipboard.writeText(offlineLocked.consegnaJson);
                setCopiedFallback(true);
              }}
            >
              <Copy size={16} aria-hidden="true" />
              {copiedFallback ? "Copiato" : "Copia contenuto"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setOfflineLockCheckMsg("Verifica stato con il docente…");
                void checkRemoteFinalStatus(
                  offlineLocked.studentId,
                  offlineLocked.submissionId
                ).then((res) => {
                  if (res === "open") {
                    setOfflineLockCheckMsg(
                      "In attesa che il docente importi il file .consegna."
                    );
                  }
                });
              }}
            >
              <RefreshCw size={16} aria-hidden="true" />
              Verifica stato
            </button>
          </div>

          {offlineLockCheckMsg && (
            <p className="field-helper">{offlineLockCheckMsg}</p>
          )}

          <div className="field">
            <label className="field-label" htmlFor="consegna-locked-raw">
              Pacchetto sigillato (.consegna v2)
            </label>
            <textarea
              id="consegna-locked-raw"
              readOnly
              className="textarea measured"
              value={offlineLocked.consegnaJson}
              rows={6}
            />
          </div>
        </section>
      </main>
    );
  }

  if (screen === "submitted_receipt" && receipt) {
    return (
      <main className="exam-shell">
        <div className="exam-util-bar">
          <span className="wordmark">SafeGrade</span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
        </div>
        <section className="panel-surface stack-md" role="status">
          <div className="row-gap-xs">
            <CheckCircle2 size={22} aria-hidden="true" />
            <h1>Verifica consegnata</h1>
          </div>
          <p className="view-subtitle">
            Le tue risposte sono state registrate correttamente. Puoi ora attendere le indicazioni del docente per uscire da Safe Exam Browser.
          </p>
          <div className="panel-inset stack-sm">
            <p>
              Ricevuta: <span className="measured">{receipt.receipt_id}</span>
            </p>
            <p>
              Orario server:{" "}
              <span className="measured">
                {new Date(receipt.submitted_at).toLocaleTimeString("it-IT")}
              </span>
            </p>
            <p>
              Stato: <span className="measured">{receipt.status}</span>
            </p>
          </div>
        </section>
      </main>
    );
  }

  if (!examSession) return null;

  const answeredCount = examSession.questions.filter((q) => {
    const a = answers[q.id];
    if (!a) return false;
    return q.q_type === "closed" ? a.selected_indices.length > 0 : a.text.trim() !== "";
  }).length;

  return (
    <div className="stack-md">
      <header className="topbar exam-topbar">
        <div className="row-gap-xs exam-topbar-meta">
          <strong className="exam-topbar-title">{examSession.exam_title}</strong>
          <span className="chip">{examSession.student_name}</span>
          <span className="chip measured">
            {answeredCount}/{examSession.questions.length}
          </span>
        </div>

        <div className="row-gap-xs">
          <span
            className={`chip ${saveState === "error" ? "chip--bad" : "chip--ok"}`}
            aria-live="polite"
          >
            {saveState === "saving"
              ? "Salvataggio…"
              : saveMessage || "Sincronizzato"}
          </span>
          <span className={`chip ${remainingMs <= 300000 ? "chip--bad" : "chip--accent"}`}>
            <Clock size={14} aria-hidden="true" />
            <span className="measured">{formatCountdown(remainingMs)}</span>
          </span>
          <StudentDisplayControls theme={theme} onThemeChange={handleThemeChange} zoomPct={zoomPct} onZoomChange={handleZoomChange} />
          <button
            type="button"
            className={`btn btn--primary ${submitting ? "is-loading" : ""}`}
            disabled={submitting}
            onClick={handleManualSubmitClick}
          >
            <Send size={16} aria-hidden="true" />
            Consegna verifica
          </button>
        </div>
      </header>

      <main className="exam-work-shell exam-no-select stack-md">
        {clipboardToast && (
          <div className="exam-toast" role="status" aria-live="polite">
            <Lock size={14} aria-hidden="true" />
            <span>{clipboardToast}</span>
          </div>
        )}

        {sectionsActive && (
          <div className="panel-surface exam-section-bar" role="status">
            <div className="row-gap-xs">
              <span
                className={`chip ${currentPhase === "theory" ? "chip--accent" : "chip--ok"}`}
              >
                {currentPhase === "theory"
                  ? "Fase 1 · Teoria (in corso)"
                  : "Fase 1 · Teoria bloccata"}
              </span>
              <span
                className={`chip ${currentPhase === "code" ? "chip--accent" : ""}`}
              >
                {currentPhase === "code"
                  ? "Fase 2 · Codice (in corso)"
                  : "Fase 2 · Codice bloccato"}
              </span>
            </div>
            {currentPhase === "theory" ? (
              <button
                type="button"
                className="btn btn--primary btn--compact"
                onClick={() => setConfirmLockTheoryOpen(true)}
              >
                Passa al codice
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : (
              <span className="field-helper">
                Sezione teoria sigillata: completa ora gli esercizi di codice.
              </span>
            )}
          </div>
        )}

        {offlineBannerVisible && (
          <div className="state-panel state-panel--error row-between" role="alert">
            <div className="row-gap-xs">
              <AlertTriangle size={18} aria-hidden="true" />
              <span>
                Connessione al docente assente: le modifiche restano salvate su questo PC.
              </span>
            </div>
            <button
              type="button"
              className="btn btn--compact"
              onClick={() => void openOfflineFallback()}
            >
              <Download size={14} aria-hidden="true" />
              Consegna offline
            </button>
          </div>
        )}

        <nav className="row-gap-xs" aria-label="Indice domande">
          {visibleQuestions.map((q) => {
            const a = answers[q.id];
            const isAnswered =
              Boolean(a) &&
              (q.q_type === "closed" ? a.selected_indices.length > 0 : a.text.trim() !== "");
            return (
              <a
                key={q.id}
                href={`#q-${q.id}`}
                className={`chip ${isAnswered ? "chip--ok" : ""}`}
              >
                <span className="measured">D{q.number}</span>
              </a>
            );
          })}
        </nav>

        {visibleQuestions.map((q) => {
          const ans = answers[q.id] ?? { selected_indices: [], text: "" };
          return (
            <section
              key={q.id}
              id={`q-${q.id}`}
              className="panel-surface stack-md"
              aria-labelledby={`heading-q-${q.id}`}
            >
              <div className="row-between">
                <h2 id={`heading-q-${q.id}`}>
                  Domanda <span className="measured">{q.number}</span>
                </h2>
                <div className="row-gap-xs">
                  {q.q_type === "code" && q.code_language && (
                    <span className="chip chip--cool">
                      {CODE_LANGUAGE_LABELS[q.code_language]}
                    </span>
                  )}
                  <span className="chip measured">{q.max_points} pt</span>
                </div>
              </div>

              <MarkdownView
                markdown={q.prompt_md}
                resolveAssetUrl={
                  sessionToken
                    ? (id) =>
                        `/exam/${encodeURIComponent(sessionToken)}/assets/${id}`
                    : undefined
                }
                renderCodeAsImage={Boolean(
                  examSession.render_prompt_code_as_image && q.q_type !== "code"
                )}
              />

              {q.q_type === "closed" && (
                <div className="stack-sm" role="group" aria-label={`Opzioni domanda ${q.number}`}>
                  {q.options.map((opt) => {
                    const checked = ans.selected_indices.includes(opt.index);
                    return (
                      <label key={opt.index} className="checkbox-row panel-inset">
                        <input
                          type={q.multi_select ? "checkbox" : "radio"}
                          name={`q-${q.id}`}
                          checked={checked}
                          onChange={() => updateClosedOption(q, opt.index)}
                        />
                        <MarkdownView
                          inline
                          markdown={opt.text}
                          resolveAssetUrl={
                            sessionToken
                              ? (id) =>
                                  `/exam/${encodeURIComponent(sessionToken)}/assets/${id}`
                              : undefined
                          }
                        />
                      </label>
                    );
                  })}
                </div>
              )}

              {q.q_type === "open" && (
                <div className="field">
                  <label className="field-label" htmlFor={`open-${q.id}`}>
                    Risposta
                  </label>
                  <textarea
                    id={`open-${q.id}`}
                    className="textarea"
                    rows={6}
                    value={ans.text}
                    onChange={(e) => updateTextAnswer(q.id, e.target.value)}
                    onCopy={(e) => {
                      e.preventDefault();
                      handleClipboardBlocked();
                    }}
                    onCut={(e) => {
                      e.preventDefault();
                      handleClipboardBlocked();
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      handleClipboardBlocked();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleClipboardBlocked();
                    }}
                    onContextMenu={(e) => e.preventDefault()}
                  />
                </div>
              )}

              {q.q_type === "code" && (
                <div className="field">
                  <span className="field-label">Codice</span>
                  <RunnableCodeEditor
                    value={ans.text}
                    language={q.code_language ?? "python"}
                    minHeight="16rem"
                    ariaLabel={`Editor codice domanda ${q.number}`}
                    placeholder="Scrivi qui la tua soluzione di codice…"
                    resetValue={q.starter_code ?? ""}
                    enableAutocomplete={false}
                    allowFullscreen
                    disableClipboard
                    onClipboardBlocked={handleClipboardBlocked}
                    canRun={Boolean(
                      q.allow_code_run &&
                        q.code_language &&
                        allowedRunLanguages.includes(q.code_language)
                    )}
                    surface={{ kind: "exam", sessionToken: sessionToken ?? "" }}
                    contextKey={q.id}
                    setupSql={q.code_setup_script ?? ""}
                    sampleStdin={q.sample_stdin ?? ""}
                    onChange={(nextCode) => updateTextAnswer(q.id, nextCode)}
                    onPasteEvent={(chars) =>
                      pushEvent({
                        event: "paste_event",
                        at: new Date().toISOString(),
                        question_id: q.id,
                        chars,
                      })
                    }
                  />
                </div>
              )}
            </section>
          );
        })}

        {currentPhase === "theory" && (
          <div className="panel-inset row-between">
            <p className="field-helper">
              Hai completato tutte le domande di teoria? Passando alla sezione codice le risposte sopra verranno bloccate definitivamente.
            </p>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => setConfirmLockTheoryOpen(true)}
            >
              Passa al codice
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          </div>
        )}
      </main>

      <dialog
        ref={lockTheoryDialogRef}
        className="modal-dialog"
        aria-labelledby="confirm-lock-theory-heading"
        onCancel={() => setConfirmLockTheoryOpen(false)}
      >
        <div className="stack-md">
          <div className="row-gap-xs">
            <Lock size={19} aria-hidden="true" />
            <h2 id="confirm-lock-theory-heading">Bloccare la sezione teoria?</h2>
          </div>
          <p>
            Stai per sbloccare gli esercizi di codice. Le risposte alle domande chiuse e aperte verranno salvate e bloccate definitivamente: non potrai più tornare indietro a modificarle.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              disabled={lockingTheory}
              onClick={() => setConfirmLockTheoryOpen(false)}
            >
              Annulla
            </button>
            <button
              type="button"
              className={`btn btn--primary ${lockingTheory ? "is-loading" : ""}`}
              disabled={lockingTheory}
              onClick={() => void handleConfirmLockTheory()}
            >
              Blocca e procedi
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={confirmDialogRef}
        className="modal-dialog"
        aria-labelledby="confirm-submit-heading"
        onCancel={() => setConfirmUnanswered([])}
      >
        <div className="stack-md">
          <div className="row-gap-xs">
            <AlertTriangle size={20} aria-hidden="true" />
            <h2 id="confirm-submit-heading">Domande senza risposta</h2>
          </div>
          <p>
            Hai lasciato senza risposta:{" "}
            <strong className="measured">
              {confirmUnanswered.map((n) => `D${n}`).join(", ")}
            </strong>
            . Vuoi consegnare comunque la verifica?
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => setConfirmUnanswered([])}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setConfirmUnanswered([]);
                void executeSubmit();
              }}
            >
              Consegna comunque
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
