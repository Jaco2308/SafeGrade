import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Globe,
  KeyRound,
  Laptop,
  Maximize2,
  Play,
  QrCode,
  RefreshCw,
  Square,
  Timer,
  Trash2,
  Wifi,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import { QrCodeSvg } from "../components/QrCodeSvg";
import {
  ALL_CODE_LANGUAGES,
  CODE_LANGUAGE_LABELS,
  type ClassRecord,
  type CodeLanguage,
  type ExamSummary,
  type LiveSessionOverview,
  type LiveStudentRow,
  type NetworkInterfaceInfo,
  type NetworkMode,
  type OfflineImportPreview,
  type RuntimeInstallProgressEvent,
  type RuntimePackId,
  type RuntimePackStatus,
  type SessionRecord,
  type SubmissionStatus,
  type TunnelProvider,
} from "../../shared/types";
import { requiredPackForLanguage } from "../../shared/runner/runnerManager";

type LoadState = "loading" | "ready" | "error";

function isFinalStatus(status: SubmissionStatus): boolean {
  return (
    status === "submitted" ||
    status === "late" ||
    status === "offline_imported" ||
    status === "force_submitted"
  );
}

function statusChipClass(status: SubmissionStatus): string {
  switch (status) {
    case "submitted":
      return "chip chip--ok";
    case "late":
    case "force_submitted":
      return "chip chip--bad";
    case "offline_imported":
      return "chip chip--cool";
    case "in_progress":
      return "chip chip--accent";
    default:
      return "chip";
  }
}

function statusLabel(status: SubmissionStatus): string {
  switch (status) {
    case "not_started":
      return "Non avviato";
    case "in_progress":
      return "In corso";
    case "submitted":
      return "Consegnato";
    case "late":
      return "In ritardo";
    case "offline_imported":
      return "Import offline";
    case "force_submitted":
      return "Forzato";
  }
}

function formatCountdown(endsAtIso: string, nowMs: number): string {
  const endMs = Date.parse(endsAtIso);
  if (Number.isNaN(endMs)) return "--:--";
  const sec = Math.max(0, Math.floor((endMs - nowMs) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function formatElapsedCompact(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "";
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

function generateStrongSebPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(12);
  window.crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}`;
}

function normalizeTunnelProvider(raw?: string | null): TunnelProvider {
  if (raw === "cloudflare" || raw === "tunnelmole" || raw === "localhost_run") {
    return raw;
  }
  return "auto";
}

function tunnelProviderLabel(provider?: string | null): string {
  switch (provider) {
    case "cloudflare":
      return "Cloudflare";
    case "tunnelmole":
      return "Tunnelmole";
    case "localhost_run":
      return "localhost.run";
    default:
      return "";
  }
}

function networkBadgeLabel(mode: NetworkMode, provider?: string | null): string {
  if (mode === "tunnel") {
    const label = tunnelProviderLabel(provider);
    return label ? `Tunnel · ${label}` : "Tunnel HTTPS";
  }
  if (mode === "lan") return "Rete LAN";
  return "Localhost";
}

export function LiveSessionView() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [actionNote, setActionNote] = useState("");

  const [overview, setOverview] = useState<LiveSessionOverview | null>(null);
  const [pastSessions, setPastSessions] = useState<SessionRecord[]>([]);
  const [exams, setExams] = useState<ExamSummary[]>([]);
  const [classes, setClasses] = useState<ClassRecord[]>([]);
  const [interfaces, setInterfaces] = useState<NetworkInterfaceInfo[]>([]);

  const [selectedExamId, setSelectedExamId] = useState("");
  const [selectedClassId, setSelectedClassId] = useState("");
  const [networkMode, setNetworkMode] = useState<NetworkMode>("tunnel");
  const [tunnelProvider, setTunnelProvider] = useState<TunnelProvider>("auto");
  const tunnelProviderInitRef = useRef(false);
  const [selectedLanIp, setSelectedLanIp] = useState("");
  const [quitPassword, setQuitPassword] = useState("");
  const [showQuitPwd, setShowQuitPwd] = useState(false);
  const [copiedQuitPwd, setCopiedQuitPwd] = useState(false);
  const [liveQuitPwdValue, setLiveQuitPwdValue] = useState<string | null>(null);
  const [liveQuitPwdCopied, setLiveQuitPwdCopied] = useState(false);
  const [liveQuitPwdBusy, setLiveQuitPwdBusy] = useState(false);
  const liveQuitPwdTimerRef = useRef<number | null>(null);
  const [requireSebHeader, setRequireSebHeader] = useState(true);
  const [allowAutoReauth, setAllowAutoReauth] = useState(false);
  const [autoCloseOnExpiry, setAutoCloseOnExpiry] = useState(true);
  const [sebKioskMode, setSebKioskMode] = useState<"create_new_desktop" | "kill_explorer">(
    "create_new_desktop"
  );
  const [allowedRunLanguages, setAllowedRunLanguages] = useState<CodeLanguage[]>([]);
  const [runtimePacks, setRuntimePacks] = useState<RuntimePackStatus[]>([]);
  const [installingPack, setInstallingPack] = useState<RuntimePackId | null>(null);
  const [installProgress, setInstallProgress] =
    useState<RuntimeInstallProgressEvent | null>(null);
  const [starting, setStarting] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const qrDialogRef = useRef<HTMLDialogElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [confirmAction, setConfirmAction] = useState<"stop" | "force_all" | null>(
    null
  );
  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);

  const [offlineTargetSessionId, setOfflineTargetSessionId] = useState<string | null>(
    null
  );
  const [offlineFilePath, setOfflineFilePath] = useState("");
  const [offlineRawJson, setOfflineRawJson] = useState("");
  const [offlinePreview, setOfflinePreview] = useState<OfflineImportPreview | null>(
    null
  );
  const [offlineError, setOfflineError] = useState("");
  const [offlineBusy, setOfflineBusy] = useState(false);
  const offlineDialogRef = useRef<HTMLDialogElement | null>(null);

  const [pendingDeleteSession, setPendingDeleteSession] =
    useState<SessionRecord | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const deleteSessionDialogRef = useRef<HTMLDialogElement | null>(null);

  const refreshInterfaces = useCallback(async () => {
    try {
      const list = await api.getNetworkInterfaces();
      setInterfaces(list);
      if (list.length > 0) {
        setSelectedLanIp((prev) =>
          prev && list.some((i) => i.ip === prev) ? prev : list[0].ip
        );
      }
    } catch {
      // Ignore interface enumeration errors.
    }
  }, []);

  const loadAll = useCallback(async () => {
    setErrorMessage("");
    try {
      const [active, sessionsList, examsList, classesList, ifaces, packs, appSettings] =
        await Promise.all([
          api.getActiveSession(),
          api.listSessions(),
          api.listExams(),
          api.listClasses(),
          api.getNetworkInterfaces(),
          api.listRuntimePacksStatus().catch(() => [] as RuntimePackStatus[]),
          api.getSettings().catch(() => null),
        ]);

      if (!tunnelProviderInitRef.current && appSettings?.tunnel_provider) {
        setTunnelProvider(normalizeTunnelProvider(appSettings.tunnel_provider));
        tunnelProviderInitRef.current = true;
      }

      setPastSessions(sessionsList.filter((s) => s.status === "closed"));
      setExams(examsList);
      setClasses(classesList);
      setInterfaces(ifaces);
      setRuntimePacks(packs);
      if (examsList.length > 0) {
        setSelectedExamId((prev) => prev || examsList[0].id);
      }
      if (classesList.length > 0) {
        setSelectedClassId((prev) => prev || classesList[0].id);
      }
      if (ifaces.length > 0) {
        setSelectedLanIp((prev) =>
          prev && ifaces.some((i) => i.ip === prev) ? prev : ifaces[0].ip
        );
      }

      if (active) {
        const live = await api.getLiveSessionOverview(active.id);
        setOverview(live);
      } else {
        setOverview(null);
      }
      setLoadState("ready");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile caricare la vista sessione live.")
      );
      setLoadState("error");
    }
  }, []);

  const refreshOverviewOnly = useCallback(async (sessionId: string) => {
    try {
      const live = await api.getLiveSessionOverview(sessionId);
      if (live.session.status === "live") {
        setOverview(live);
      } else {
        setOverview(null);
      }
    } catch {
      // Fallback to full reload only on manual refresh.
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Option B: automatically pre-select the languages actually used by the selected exam
  useEffect(() => {
    if (!selectedExamId) {
      setAllowedRunLanguages([]);
      return;
    }
    const found = exams.find((ex) => ex.id === selectedExamId);
    if (!found) return;
    const examLangs = found.code_languages ?? [];
    setAllowedRunLanguages(
      ALL_CODE_LANGUAGES.filter((lang) => examLangs.includes(lang))
    );
  }, [exams, selectedExamId]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<RuntimeInstallProgressEvent>("runtime-install-progress", (ev) => {
      if (!disposed) setInstallProgress(ev.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    const activeId = overview?.session.id;
    let unlisten: (() => void) | undefined;
    let disposed = false;

    void listen<string>("session-updated", (event) => {
      if (disposed) return;
      if (activeId && event.payload === activeId) {
        void refreshOverviewOnly(activeId);
      } else {
        void loadAll();
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Ignore event subscription errors in plain browser preview.
      });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [loadAll, overview?.session.id, refreshOverviewOnly]);

  useEffect(() => {
    if (!overview) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [overview]);

  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;
    if (confirmAction && !dialog.open) {
      dialog.showModal();
    } else if (!confirmAction && dialog.open) {
      dialog.close();
    }
  }, [confirmAction]);

  useEffect(() => {
    const dialog = offlineDialogRef.current;
    if (!dialog) return;
    if (offlineTargetSessionId && !dialog.open) {
      dialog.showModal();
    } else if (!offlineTargetSessionId && dialog.open) {
      dialog.close();
    }
  }, [offlineTargetSessionId]);

  useEffect(() => {
    const dialog = deleteSessionDialogRef.current;
    if (!dialog) return;
    if (pendingDeleteSession && !dialog.open) {
      dialog.showModal();
    } else if (!pendingDeleteSession && dialog.open) {
      dialog.close();
    }
  }, [pendingDeleteSession]);

  useEffect(() => {
    const dialog = qrDialogRef.current;
    if (!dialog) return;
    if (qrModalOpen && !dialog.open) {
      dialog.showModal();
    } else if (!qrModalOpen && dialog.open) {
      dialog.close();
    }
  }, [qrModalOpen]);

  const hideLiveQuitPassword = useCallback(() => {
    setLiveQuitPwdValue(null);
    if (liveQuitPwdTimerRef.current !== null) {
      window.clearTimeout(liveQuitPwdTimerRef.current);
      liveQuitPwdTimerRef.current = null;
    }
  }, []);

  // Projector/LIM safety (I32): immediately mask revealed SEB password when opening QR modal
  // or switching session, and clean up timer on unmount.
  useEffect(() => {
    if (qrModalOpen) {
      hideLiveQuitPassword();
    }
  }, [qrModalOpen, hideLiveQuitPassword]);

  useEffect(() => {
    hideLiveQuitPassword();
  }, [overview?.session.id, hideLiveQuitPassword]);

  useEffect(() => {
    return () => {
      if (liveQuitPwdTimerRef.current !== null) {
        window.clearTimeout(liveQuitPwdTimerRef.current);
      }
    };
  }, []);

  async function handleToggleRevealLiveQuitPwd() {
    if (!overview) return;
    if (liveQuitPwdValue !== null) {
      hideLiveQuitPassword();
      return;
    }
    setLiveQuitPwdBusy(true);
    setErrorMessage("");
    try {
      const pwd = await api.getSessionQuitPassword(overview.session.id);
      if (!pwd) {
        setActionNote(
          "Password uscita SEB disponibile solo mentre la sessione è attiva."
        );
        return;
      }
      setLiveQuitPwdValue(pwd);
      if (liveQuitPwdTimerRef.current !== null) {
        window.clearTimeout(liveQuitPwdTimerRef.current);
      }
      liveQuitPwdTimerRef.current = window.setTimeout(() => {
        setLiveQuitPwdValue(null);
        liveQuitPwdTimerRef.current = null;
      }, 30_000);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile recuperare la password uscita SEB.")
      );
    } finally {
      setLiveQuitPwdBusy(false);
    }
  }

  async function handleCopyLiveQuitPwd() {
    if (!overview) return;
    setLiveQuitPwdBusy(true);
    setErrorMessage("");
    try {
      const pwd =
        liveQuitPwdValue ?? (await api.getSessionQuitPassword(overview.session.id));
      if (!pwd) {
        setActionNote(
          "Password uscita SEB disponibile solo mentre la sessione è attiva."
        );
        return;
      }
      await navigator.clipboard.writeText(pwd);
      setLiveQuitPwdCopied(true);
      window.setTimeout(() => setLiveQuitPwdCopied(false), 1800);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile copiare la password uscita SEB.")
      );
    } finally {
      setLiveQuitPwdBusy(false);
    }
  }

  async function handleStartSession(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage("");
    setActionNote("");
    if (!selectedExamId || !selectedClassId) {
      setErrorMessage("Seleziona una verifica e una classe prima di avviare.");
      return;
    }
    if (!quitPassword.trim()) {
      setErrorMessage("Inserisci la password docente di uscita SEB.");
      return;
    }

    setStarting(true);
    try {
      const live = await api.startSession({
        exam_id: selectedExamId,
        class_id: selectedClassId,
        network_mode: networkMode,
        tunnel_provider: networkMode === "tunnel" ? tunnelProvider : null,
        lan_ip: networkMode === "lan" ? selectedLanIp || null : null,
        seb_quit_password: quitPassword.trim(),
        require_seb_header: requireSebHeader,
        allow_auto_reauth: allowAutoReauth,
        allowed_run_languages: allowedRunLanguages,
        auto_close_on_expiry: autoCloseOnExpiry,
        seb_kiosk_mode: sebKioskMode,
      });
      hideLiveQuitPassword();
      setOverview(live);
      setQuitPassword("");
      setShowQuitPwd(false);
      setCopiedQuitPwd(false);
      setActionNote(
        live.startup_warning ||
          "Sessione avviata. Condividi il link diretto SEB (o il QR) con gli studenti."
      );
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Avvio sessione non riuscito.")
      );
    } finally {
      setStarting(false);
    }
  }

  async function handleDownloadSeb() {
    if (!overview) return;
    setActionNote("");
    const safeTitle =
      overview.session.exam_title_snapshot
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, "_") || "verifica";
    const target = await save({
      title: "Salva configurazione Safe Exam Browser",
      defaultPath: `${safeTitle}.seb`,
      filters: [{ name: "Safe Exam Browser", extensions: ["seb"] }],
    });
    if (!target) return;
    try {
      await api.generateSebFile(overview.session.id, target);
      setActionNote(`File .seb salvato in ${target}`);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Generazione .seb non riuscita.")
      );
    }
  }

  async function handleToggleSecurity(
    nextRequireSeb: boolean,
    nextAutoReauth: boolean
  ) {
    if (!overview) return;
    try {
      const updated = await api.setSessionSecurityFlags(
        overview.session.id,
        nextRequireSeb,
        nextAutoReauth
      );
      setOverview({ ...overview, session: updated });
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Aggiornamento sicurezza non riuscito.")
      );
    }
  }

  function togglePrestartLanguage(lang: CodeLanguage) {
    setAllowedRunLanguages((prev) =>
      prev.includes(lang)
        ? prev.filter((item) => item !== lang)
        : ALL_CODE_LANGUAGES.filter((l) => l === lang || prev.includes(l))
    );
  }

  async function handleInstallMissingPack(packId: RuntimePackId) {
    setInstallingPack(packId);
    setInstallProgress(null);
    setErrorMessage("");
    setActionNote("");
    try {
      await api.installRuntimePack(packId);
      const updatedPacks = await api.listRuntimePacksStatus();
      setRuntimePacks(updatedPacks);
      setActionNote("Pacchetto compilatore scaricato e verificato (SHA-256).");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Download pacchetto compilatore non riuscito.")
      );
    } finally {
      setInstallingPack(null);
      setInstallProgress(null);
    }
  }

  async function handleToggleLiveLanguage(lang: CodeLanguage) {
    if (!overview) return;
    const current = overview.session.allowed_run_languages ?? [];
    const next = current.includes(lang)
      ? current.filter((item) => item !== lang)
      : ALL_CODE_LANGUAGES.filter((l) => l === lang || current.includes(l));
    try {
      const updated = await api.setSessionAllowedRunLanguages(
        overview.session.id,
        next
      );
      setOverview({ ...overview, session: updated });
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Aggiornamento linguaggi abilitati non riuscito.")
      );
    }
  }

  async function handleSetAllLiveLanguages(enableAll: boolean) {
    if (!overview) return;
    const next = enableAll ? [...ALL_CODE_LANGUAGES] : [];
    try {
      const updated = await api.setSessionAllowedRunLanguages(
        overview.session.id,
        next
      );
      setOverview({ ...overview, session: updated });
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Aggiornamento linguaggi abilitati non riuscito.")
      );
    }
  }

  async function handleAddGlobalTime(minutes: number) {
    if (!overview) return;
    try {
      const updated = await api.addSessionTime(overview.session.id, minutes);
      setOverview({ ...overview, session: updated });
      setActionNote(`Aggiunti +${minutes} min globali alla sessione.`);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Estensione tempo non riuscita.")
      );
    }
  }

  async function handleConfirmedBulkAction() {
    if (!overview || !confirmAction) return;
    const action = confirmAction;
    setConfirmAction(null);
    try {
      if (action === "stop") {
        await api.stopSession(overview.session.id);
        setActionNote("Sessione terminata correttamente.");
        await loadAll();
      } else if (action === "force_all") {
        const count = await api.forceSubmitAll(overview.session.id);
        setActionNote(`Forzata la consegna su ${count} postazioni.`);
        await refreshOverviewOnly(overview.session.id);
      }
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Operazione non riuscita.")
      );
    }
  }

  async function handleRowAction(row: LiveStudentRow, action: "approve" | "force" | "reopen") {
    if (!overview) return;
    try {
      if (action === "approve") {
        await api.approveStudentReauth(overview.session.id, row.id);
      } else if (action === "force") {
        await api.forceSubmitStudent(overview.session.id, row.id);
      } else {
        await api.reopenSubmission(overview.session.id, row.id);
      }
      await refreshOverviewOnly(overview.session.id);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Azione studente non riuscita.")
      );
    }
  }

  async function handleExtraMinutes(row: LiveStudentRow, nextExtra: number) {
    if (!overview) return;
    try {
      await api.setStudentExtraTime(overview.session.id, row.id, nextExtra);
      await refreshOverviewOnly(overview.session.id);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Aggiornamento tempo extra non riuscito.")
      );
    }
  }

  function openOfflineModal(sessionId: string) {
    setOfflineTargetSessionId(sessionId);
    setOfflineFilePath("");
    setOfflineRawJson("");
    setOfflinePreview(null);
    setOfflineError("");
  }

  async function handlePickOfflineFile() {
    if (!offlineTargetSessionId) return;
    const picked = await open({
      multiple: false,
      filters: [{ name: "Consegna SafeGrade", extensions: ["consegna", "json"] }],
    });
    if (!picked || typeof picked !== "string") return;
    setOfflineFilePath(picked);
    setOfflineError("");
    setOfflineBusy(true);
    try {
      const prev = await api.previewOfflineSubmission({
        sessionId: offlineTargetSessionId,
        filePath: picked,
      });
      setOfflinePreview(prev);
    } catch (err) {
      setOfflinePreview(null);
      setOfflineError(
        getErrorMessage(err, "Verifica firma .consegna fallita.")
      );
    } finally {
      setOfflineBusy(false);
    }
  }

  async function handlePreviewRawOffline() {
    if (!offlineTargetSessionId || !offlineRawJson.trim()) return;
    setOfflineError("");
    setOfflineBusy(true);
    try {
      const prev = await api.previewOfflineSubmission({
        sessionId: offlineTargetSessionId,
        rawJson: offlineRawJson.trim(),
      });
      setOfflinePreview(prev);
    } catch (err) {
      setOfflinePreview(null);
      setOfflineError(
        getErrorMessage(err, "Verifica firma .consegna fallita.")
      );
    } finally {
      setOfflineBusy(false);
    }
  }

  async function handleConfirmOfflineImport() {
    if (!offlineTargetSessionId || !offlinePreview) return;
    setOfflineBusy(true);
    setOfflineError("");
    try {
      await api.importOfflineSubmission({
        sessionId: offlineTargetSessionId,
        filePath: offlineFilePath || undefined,
        rawJson: offlineFilePath ? undefined : offlineRawJson.trim(),
      });
      const sid = offlineTargetSessionId;
      setOfflineTargetSessionId(null);
      setActionNote(
        `Importata consegna offline di ${offlinePreview.student_name}.`
      );
      if (overview?.session.id === sid) {
        await refreshOverviewOnly(sid);
      }
    } catch (err) {
      setOfflineError(
        getErrorMessage(err, "Importazione .consegna fallita.")
      );
    } finally {
      setOfflineBusy(false);
    }
  }

  async function handleConfirmDeleteSession() {
    if (!pendingDeleteSession) return;
    const target = pendingDeleteSession;
    setDeletingSession(true);
    setErrorMessage("");
    try {
      await api.deleteSession(target.id);
      setPastSessions((prev) => prev.filter((item) => item.id !== target.id));
      setActionNote(`Sessione “${target.exam_title_snapshot}” eliminata.`);
      setPendingDeleteSession(null);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Eliminazione sessione non riuscita.")
      );
      setPendingDeleteSession(null);
    } finally {
      setDeletingSession(false);
    }
  }

  const selectedExam = useMemo(
    () => exams.find((ex) => ex.id === selectedExamId) ?? null,
    [exams, selectedExamId]
  );

  const missingPacksForSelection = useMemo(() => {
    const missing = new Map<RuntimePackId, RuntimePackStatus>();
    for (const lang of allowedRunLanguages) {
      const packId = requiredPackForLanguage(lang);
      if (!packId) continue;
      const st = runtimePacks.find((p) => p.id === packId);
      if (st && !st.installed) {
        missing.set(packId, st);
      }
    }
    return Array.from(missing.values());
  }, [allowedRunLanguages, runtimePacks]);

  const metrics = useMemo(() => {
    if (!overview) {
      return { notStarted: 0, inProgress: 0, submitted: 0, alerts: 0, disconnected: 0 };
    }
    let notStarted = 0;
    let inProgress = 0;
    let submitted = 0;
    let alerts = 0;
    let disconnected = 0;
    for (const s of overview.submissions) {
      if (s.status === "not_started") notStarted += 1;
      else if (s.status === "in_progress") inProgress += 1;
      else submitted += 1;

      const isConnAlert =
        s.status === "in_progress" &&
        (s.connection_state === "offline" || s.connection_state === "stale");
      if (isConnAlert) disconnected += 1;

      if (
        isConnAlert ||
        s.reauth_pending ||
        s.pin_locked ||
        s.client_events.some(
          (ev) =>
            ev.event === "window_blur" ||
            ev.event === "visibility_hidden" ||
            ev.event === "paste_event" ||
            ev.event === "sleep_resume" ||
            ev.event === "copy_blocked"
        )
      ) {
        alerts += 1;
      }
    }
    return { notStarted, inProgress, submitted, alerts, disconnected };
  }, [overview]);

  const joinUrl = useMemo(() => {
    const base = overview?.session.access_url?.trim();
    if (!base) return "";
    return `${base.replace(/\/+$/, "")}/join`;
  }, [overview?.session.access_url]);

  return (
    <section aria-labelledby="live-heading" className="stack-lg">
      <div className="view-header">
        <div className="view-heading-group">
          <h1 id="live-heading">Sessione Live</h1>
          <p className="view-subtitle">
            Avvio verifica con Safe Exam Browser 3.x, monitoraggio studenti e paracadute offline.
          </p>
        </div>
        <div className="view-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void loadAll()}
            disabled={loadState === "loading"}
          >
            <RefreshCw size={16} aria-hidden="true" />
            Aggiorna
          </button>
        </div>
      </div>

      {errorMessage && (
        <div className="state-panel state-panel--error" role="alert">
          <p>{errorMessage}</p>
        </div>
      )}

      {actionNote && (
        <div className="panel-inset" role="status">
          <p>{actionNote}</p>
        </div>
      )}

      {loadState === "loading" && (
        <div className="skeleton-stack" aria-busy="true" aria-label="Caricamento sessione">
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      )}

      {loadState === "ready" && !overview && (
        <div className="stack-lg">
          <form className="panel-surface stack-md" onSubmit={(e) => void handleStartSession(e)}>
            <h2>Avvia nuova sessione</h2>

            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="sess-exam">
                  Verifica
                </label>
                <select
                  id="sess-exam"
                  className="select"
                  value={selectedExamId}
                  onChange={(e) => setSelectedExamId(e.target.value)}
                >
                  {exams.length === 0 && <option value="">Nessuna verifica disponibile</option>}
                  {exams.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.title} ({ex.question_count} domande · {ex.duration_minutes} min)
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="sess-class">
                  Classe
                </label>
                <select
                  id="sess-class"
                  className="select"
                  value={selectedClassId}
                  onChange={(e) => setSelectedClassId(e.target.value)}
                >
                  {classes.length === 0 && <option value="">Nessuna classe disponibile</option>}
                  {classes.map((cls) => (
                    <option key={cls.id} value={cls.id}>
                      {cls.name} ({cls.student_count} studenti)
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <span className="field-label">Modalità rete</span>
                <div className="mode-picker" role="group" aria-label="Modalità rete">
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={networkMode === "tunnel"}
                    onClick={() => setNetworkMode("tunnel")}
                  >
                    <Globe size={15} aria-hidden="true" />
                    Tunnel HTTPS
                  </button>
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={networkMode === "lan"}
                    onClick={() => setNetworkMode("lan")}
                  >
                    <Wifi size={15} aria-hidden="true" />
                    Rete LAN locale
                  </button>
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={networkMode === "localhost"}
                    onClick={() => setNetworkMode("localhost")}
                  >
                    <Laptop size={15} aria-hidden="true" />
                    {typeof navigator !== "undefined" &&
                    /win/i.test(`${navigator.platform || ""} ${navigator.userAgent || ""}`)
                      ? "Locale (PC)"
                      : "Locale (Mac)"}
                  </button>
                </div>
                <span className="field-helper">
                  {networkMode === "tunnel"
                    ? "Tunnel HTTPS gratuito con verifica automatica e failover tra Cloudflare, Tunnelmole e localhost.run (zero account)."
                    : networkMode === "lan"
                      ? "Connessione diretta sulla rete interna della scuola senza passare da internet."
                      : "Solo su questo computer (127.0.0.1), ideale per test rapidi prima dell’aula."}
                </span>
                {networkMode === "lan" && (
                  <div className="lan-security-note" role="note">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>
                      La modalità Rete LAN usa HTTP locale senza cifratura TLS. Su Wi-Fi condivisi o non isolati preferisci Tunnel HTTPS per proteggere PIN e sessioni.
                    </span>
                  </div>
                )}
              </div>

              {networkMode === "tunnel" && (
                <div className="field">
                  <label className="field-label" htmlFor="sess-tunnel-provider">
                    Provider tunnel
                  </label>
                  <select
                    id="sess-tunnel-provider"
                    className="select"
                    value={tunnelProvider}
                    onChange={(e) =>
                      setTunnelProvider(normalizeTunnelProvider(e.target.value))
                    }
                  >
                    <option value="auto">
                      Automatico (Cloudflare → Tunnelmole → localhost.run)
                    </option>
                    <option value="cloudflare">
                      Cloudflare (trycloudflare.com)
                    </option>
                    <option value="tunnelmole">
                      Tunnelmole (tunnelmole.net)
                    </option>
                    <option value="localhost_run">
                      localhost.run (lhr.life)
                    </option>
                  </select>
                  <span className="field-helper">
                    In modalità Automatico cambia provider se Cloudflare non risponde o ha ritardi DNS.
                  </span>
                </div>
              )}

              {networkMode === "lan" && (
                <div className="field">
                  <label className="field-label" htmlFor="sess-lan-ip">
                    Interfaccia IPv4 LAN
                  </label>
                  <div className="input-action-row">
                    <select
                      id="sess-lan-ip"
                      className="select"
                      value={selectedLanIp}
                      onChange={(e) => setSelectedLanIp(e.target.value)}
                    >
                      {interfaces.length === 0 && (
                        <option value="">Nessuna interfaccia rilevata</option>
                      )}
                      {interfaces.map((iface) => (
                        <option key={`${iface.name}-${iface.ip}`} value={iface.ip}>
                          {iface.name} ({iface.ip})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void refreshInterfaces()}
                    >
                      Aggiorna IP
                    </button>
                  </div>
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor="sess-quit-pwd">
                  Password uscita SEB (docente)
                </label>
                <div className="input-action-row">
                  <input
                    id="sess-quit-pwd"
                    type={showQuitPwd ? "text" : "password"}
                    className={`input ${showQuitPwd ? "measured" : ""}`}
                    value={quitPassword}
                    onChange={(e) => {
                      setQuitPassword(e.target.value);
                      setCopiedQuitPwd(false);
                    }}
                    placeholder="Password per chiudere SEB sui PC Windows"
                    required
                  />
                  <button
                    type="button"
                    className="btn icon-btn"
                    title={showQuitPwd ? "Nascondi password" : "Mostra password"}
                    aria-label={
                      showQuitPwd ? "Nascondi password SEB" : "Mostra password SEB"
                    }
                    onClick={() => setShowQuitPwd((prev) => !prev)}
                  >
                    {showQuitPwd ? (
                      <EyeOff size={15} aria-hidden="true" />
                    ) : (
                      <Eye size={15} aria-hidden="true" />
                    )}
                  </button>
                  {quitPassword.trim().length > 0 && (
                    <button
                      type="button"
                      className="btn icon-btn"
                      title="Copia password"
                      aria-label="Copia password SEB"
                      onClick={() => {
                        void navigator.clipboard.writeText(quitPassword.trim());
                        setCopiedQuitPwd(true);
                        window.setTimeout(() => setCopiedQuitPwd(false), 1800);
                      }}
                    >
                      <Copy size={15} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setQuitPassword(generateStrongSebPassword());
                      setShowQuitPwd(true);
                      setCopiedQuitPwd(false);
                    }}
                  >
                    <KeyRound size={15} aria-hidden="true" />
                    Genera
                  </button>
                </div>
                <span
                  className={
                    quitPassword.trim().length > 0 && quitPassword.trim().length < 10
                      ? "field-helper field-helper--error"
                      : "field-helper"
                  }
                >
                  {copiedQuitPwd
                    ? "Password copiata negli appunti."
                    : quitPassword.trim().length === 0
                      ? "Consigliati almeno 10 caratteri (o Genera): l’hash SHA-256 è nel file .seb."
                      : quitPassword.trim().length < 10
                        ? "Password corta: usa almeno 10 caratteri contro il crack offline dell’hash .seb."
                        : "Password robusta pronta (salvata nel DB solo come hash SHA-256)."}
                </span>
              </div>
            </div>

            <div className="panel-inset stack-sm">
              <div className="row-between">
                <div>
                  <strong>Compilatore studenti (in-browser)</strong>
                  <p className="field-helper">
                    Ogni linguaggio gira nella sandbox del PC studente. I linguaggi presenti nella verifica selezionata sono pre-selezionati automaticamente.
                  </p>
                </div>
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() => setAllowedRunLanguages([...ALL_CODE_LANGUAGES])}
                  >
                    Abilita tutti
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() => setAllowedRunLanguages([])}
                  >
                    Disabilita tutti
                  </button>
                </div>
              </div>

              <div className="lang-toggle-grid" role="group" aria-label="Linguaggi compilabili dagli studenti">
                {ALL_CODE_LANGUAGES.map((lang) => {
                  const enabled = allowedRunLanguages.includes(lang);
                  const inExam = Boolean(selectedExam?.code_languages?.includes(lang));
                  const packId = requiredPackForLanguage(lang);
                  const packStatus = packId
                    ? runtimePacks.find((p) => p.id === packId)
                    : undefined;
                  const needsDownload = Boolean(packStatus && !packStatus.installed);
                  const subLabel = needsDownload
                    ? "Da scaricare"
                    : inExam
                      ? "Nella verifica"
                      : "Pronto offline";
                  const subClass = needsDownload
                    ? "lang-toggle-sub lang-toggle-sub--warn"
                    : inExam
                      ? "lang-toggle-sub lang-toggle-sub--exam"
                      : "lang-toggle-sub";
                  return (
                    <button
                      key={lang}
                      type="button"
                      className="lang-toggle-chip"
                      aria-pressed={enabled}
                      onClick={() => togglePrestartLanguage(lang)}
                    >
                      <span className="lang-toggle-top">
                        <span className="lang-toggle-name">
                          {CODE_LANGUAGE_LABELS[lang]}
                        </span>
                        <span className="lang-toggle-state">
                          {enabled ? "ON" : "OFF"}
                        </span>
                      </span>
                      <span className={subClass}>{subLabel}</span>
                    </button>
                  );
                })}
              </div>

              {missingPacksForSelection.length > 0 && (
                <div className="stack-xs">
                  {missingPacksForSelection.map((pack) => (
                    <div key={pack.id} className="runtime-pack-row">
                      <div className="runtime-pack-meta">
                        <strong>Pacchetto opzionale non installato: {pack.label}</strong>
                        <span className="field-helper">
                          {installingPack === pack.id && installProgress
                            ? installProgress.message
                            : `Circa ${(pack.compressed_bytes / (1024 * 1024)).toFixed(1)} MB · verifica SHA-256 automatica.`}
                        </span>
                      </div>
                      <button
                        type="button"
                        className={`btn btn--primary btn--compact ${
                          installingPack === pack.id ? "is-loading" : ""
                        }`}
                        disabled={installingPack !== null}
                        onClick={() => void handleInstallMissingPack(pack.id)}
                      >
                        <Download size={14} aria-hidden="true" />
                        Scarica ora
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {networkMode === "tunnel" &&
                (allowedRunLanguages.includes("c") ||
                  allowedRunLanguages.includes("cpp") ||
                  allowedRunLanguages.includes("c_posix")) && (
                  <p className="field-helper">
                    Nota Tunnel: i pacchetti opzionali C/C++ (~20 MB) e C POSIX (~10 MB) vengono scaricati una sola volta per postazione con coda automatica così autosalvataggi e consegne restano sempre immediati.
                  </p>
                )}
            </div>

            <div className="checkbox-group">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={requireSebHeader}
                  onChange={(e) => setRequireSebHeader(e.target.checked)}
                />
                <span>Verifica SEB Config Key obbligatoria</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={autoCloseOnExpiry}
                  onChange={(e) => setAutoCloseOnExpiry(e.target.checked)}
                />
                <span>Chiudi e spegni tunnel alla scadenza (+60s)</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowAutoReauth}
                  onChange={(e) => setAllowAutoReauth(e.target.checked)}
                />
                <span>Consenti riammissione automatica su riavvio PC</span>
              </label>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sess-seb-kiosk">
                Modalità SEB Windows (sospensione)
              </label>
              <select
                id="sess-seb-kiosk"
                className="select"
                value={sebKioskMode}
                onChange={(e) =>
                  setSebKioskMode(
                    e.target.value === "kill_explorer"
                      ? "kill_explorer"
                      : "create_new_desktop"
                  )
                }
              >
                <option value="create_new_desktop">
                  Desktop isolato (predefinito SEB 3.x)
                </option>
                <option value="kill_explorer">
                  Compatibile sospensione (killExplorerShell, consigliato su portatili)
                </option>
              </select>
              <span className="field-helper">
                Entrambe le modalità disabilitano gli appunti di sistema (clipboardPolicy = Block) e la schermata di blocco cambio sessione.
              </span>
            </div>

            <div className="row-between">
              <span className="field-helper">
                {starting
                  ? networkMode === "tunnel"
                    ? "Avvio server locale e verifica raggiungibilità tunnel HTTPS…"
                    : "Avvio server studente locale in corso…"
                  : "All’avvio viene creato uno snapshot immutabile della verifica per questa sessione."}
              </span>
              <button
                type="submit"
                className={`btn btn--primary ${starting ? "is-loading" : ""}`}
                disabled={starting || exams.length === 0 || classes.length === 0}
              >
                <Play size={16} aria-hidden="true" />
                Avvia sessione
              </button>
            </div>
          </form>

          {pastSessions.length > 0 && (
            <div className="panel-surface stack-sm">
              <h2>Sessioni precedenti</h2>
              <div className="table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th scope="col">Verifica</th>
                      <th scope="col">Classe</th>
                      <th scope="col">Avviata</th>
                      <th scope="col">Rete</th>
                      <th scope="col" className="num actions-col">
                        Azioni
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {pastSessions.map((sess) => (
                      <tr key={sess.id}>
                        <td>{sess.exam_title_snapshot}</td>
                        <td className="nowrap">{sess.class_name_snapshot}</td>
                        <td className="measured nowrap">
                          {new Date(sess.started_at).toLocaleString("it-IT")}
                        </td>
                        <td>
                          <span className="chip">
                            {networkBadgeLabel(sess.network_mode, sess.tunnel_provider)}
                          </span>
                        </td>
                        <td className="num actions-col">
                          <div className="table-actions">
                            <button
                              type="button"
                              className="btn btn--compact"
                              onClick={() => openOfflineModal(sess.id)}
                            >
                              <FileUp size={14} aria-hidden="true" />
                              Importa .consegna
                            </button>
                            <button
                              type="button"
                              className="btn btn--danger btn--compact"
                              aria-label={`Elimina sessione ${sess.exam_title_snapshot}`}
                              onClick={() => setPendingDeleteSession(sess)}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                              Elimina
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {loadState === "ready" && overview && (
        <div className="stack-lg">
          <div className="panel-surface stack-md">
            <div className="row-between">
              <div className="stack-sm">
                <h2>
                  {overview.session.exam_title_snapshot} ·{" "}
                  {overview.session.class_name_snapshot}
                </h2>
                <div className="row-gap-xs">
                  <span
                    className={`chip ${overview.server_running ? "chip--ok" : "chip--bad"}`}
                  >
                    {overview.server_running ? "Server attivo" : "Server fermo"}
                  </span>
                  <span className="chip chip--cool">
                    {networkBadgeLabel(
                      overview.session.network_mode,
                      overview.session.tunnel_provider
                    )}
                  </span>
                  <span className="chip measured">
                    {overview.session.access_url}
                  </span>
                </div>
              </div>

              <div className="row-gap-xs">
                <div className="metric-cell">
                  <span className="metric-label">Tempo base residuo</span>
                  <span className="reading">
                    {formatCountdown(overview.session.ends_at, nowMs)}
                  </span>
                </div>
              </div>
            </div>

            <div className="metrics-strip">
              <div className="metric-cell">
                <span className="metric-label">Non avviati</span>
                <span className="reading">{metrics.notStarted}</span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">In corso</span>
                <span className="reading">{metrics.inProgress}</span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">Consegnati</span>
                <span className="reading">{metrics.submitted}</span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">Segnalazioni</span>
                <span className="reading">{metrics.alerts}</span>
              </div>
            </div>

            <div className="panel-inset join-access-box">
              <div className="join-access-main stack-sm">
                <div className="row-between">
                  <div className="row-gap-xs">
                    <QrCode size={16} aria-hidden="true" />
                    <strong>Accesso studenti diretto (senza file .seb su disco)</strong>
                  </div>
                  {overview.session.auto_close_on_expiry !== false && (
                    <span className="chip chip--ok">Auto-chiusura +60s</span>
                  )}
                </div>
                <p className="field-helper">
                  Condividi questo link su Classroom o proietta il QR alla LIM: apre Safe Exam Browser via protocollo{" "}
                  <span className="measured">sebs://</span> senza salvare file sul PC studente e si disattiva automaticamente alla scadenza.
                </p>
                <div className="join-url-row">
                  <code className="join-url-code measured">{joinUrl || overview.session.access_url}</code>
                </div>
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => {
                      void navigator.clipboard.writeText(joinUrl || overview.session.access_url);
                      setCopiedUrl(true);
                      setTimeout(() => setCopiedUrl(false), 1800);
                    }}
                  >
                    <Copy size={16} aria-hidden="true" />
                    {copiedUrl ? "Link copiato" : "Copia link SEB"}
                  </button>
                  {joinUrl && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setQrModalOpen(true)}
                    >
                      <Maximize2 size={15} aria-hidden="true" />
                      Ingrandisci QR
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleDownloadSeb()}
                  >
                    <Download size={16} aria-hidden="true" />
                    Scarica .seb
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openOfflineModal(overview.session.id)}
                  >
                    <FileUp size={16} aria-hidden="true" />
                    Importa .consegna
                  </button>
                </div>
              </div>
              {joinUrl && (
                <button
                  type="button"
                  className="qr-thumb-btn"
                  title="Ingrandisci QR per la LIM"
                  aria-label="Ingrandisci QR per la LIM"
                  onClick={() => setQrModalOpen(true)}
                >
                  <QrCodeSvg value={joinUrl} size={112} label="QR accesso verifica" />
                </button>
              )}
            </div>

            {overview.server_running && overview.has_saved_quit_password && (
              <div className="seb-pwd-live-row">
                <div className="seb-pwd-live-info">
                  <KeyRound size={15} aria-hidden="true" />
                  <strong>Password uscita SEB</strong>
                  <code className="seb-pwd-live-code measured">
                    {liveQuitPwdValue ?? "••••••••••••"}
                  </code>
                  <span className="field-helper">
                    {liveQuitPwdValue
                      ? "Visibile per 30s (si nasconde aprendo il QR)."
                      : "Nascosta per la LIM; copiabile anche senza mostrarla."}
                  </span>
                </div>
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="btn btn--compact"
                    disabled={liveQuitPwdBusy}
                    onClick={() => void handleToggleRevealLiveQuitPwd()}
                  >
                    {liveQuitPwdValue ? (
                      <EyeOff size={14} aria-hidden="true" />
                    ) : (
                      <Eye size={14} aria-hidden="true" />
                    )}
                    {liveQuitPwdValue ? "Nascondi" : "Mostra"}
                  </button>
                  <button
                    type="button"
                    className="btn btn--compact"
                    disabled={liveQuitPwdBusy}
                    onClick={() => void handleCopyLiveQuitPwd()}
                  >
                    <Copy size={14} aria-hidden="true" />
                    {liveQuitPwdCopied ? "Copiata" : "Copia"}
                  </button>
                </div>
              </div>
            )}

            {metrics.disconnected > 0 && (
              <div className="state-panel state-panel--error" role="alert">
                <div className="row-gap-xs">
                  <AlertTriangle size={18} aria-hidden="true" />
                  <span>
                    <strong className="measured">{metrics.disconnected}</strong>{" "}
                    {metrics.disconnected === 1
                      ? "postazione risulta in pausa o disconnessa (possibile sospensione PC o perdita rete)."
                      : "postazioni risultano in pausa o disconnesse (possibile sospensione PC o perdita rete)."}
                  </span>
                </div>
              </div>
            )}

            <div className="row-between">
              <div className="row-gap-xs">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleAddGlobalTime(5)}
                >
                  <Timer size={15} aria-hidden="true" />
                  +5 min
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleAddGlobalTime(10)}
                >
                  +10 min
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleAddGlobalTime(15)}
                >
                  +15 min
                </button>
              </div>

              <div className="row-gap-xs">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setConfirmAction("force_all")}
                >
                  Forza tutti
                </button>
                <button
                  type="button"
                  className="btn btn--danger"
                  onClick={() => setConfirmAction("stop")}
                >
                  <Square size={15} aria-hidden="true" />
                  Termina sessione
                </button>
              </div>
            </div>

            <div className="checkbox-group">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={overview.session.require_seb_header}
                  onChange={(e) =>
                    void handleToggleSecurity(
                      e.target.checked,
                      overview.session.allow_auto_reauth
                    )
                  }
                />
                <span>Verifica SEB Config Key</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={overview.session.allow_auto_reauth}
                  onChange={(e) =>
                    void handleToggleSecurity(
                      overview.session.require_seb_header,
                      e.target.checked
                    )
                  }
                />
                <span>Riammissione auto</span>
              </label>
            </div>

            <div className="panel-inset stack-sm">
              <div className="row-between">
                <span className="field-label">
                  Compilatore live ({overview.session.allowed_run_languages.length}/{ALL_CODE_LANGUAGES.length} attivi)
                </span>
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() => void handleSetAllLiveLanguages(true)}
                  >
                    Abilita tutti
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() => void handleSetAllLiveLanguages(false)}
                  >
                    Disabilita tutti
                  </button>
                </div>
              </div>
              <div className="lang-toggle-grid" role="group" aria-label="Controllo live compilatore">
                {ALL_CODE_LANGUAGES.map((lang) => {
                  const enabled = overview.session.allowed_run_languages.includes(lang);
                  return (
                    <button
                      key={lang}
                      type="button"
                      className="lang-toggle-chip lang-toggle-chip--compact"
                      aria-pressed={enabled}
                      onClick={() => void handleToggleLiveLanguage(lang)}
                    >
                      <span className="lang-toggle-top">
                        <span className="lang-toggle-name">
                          {CODE_LANGUAGE_LABELS[lang]}
                        </span>
                        <span className="lang-toggle-state">
                          {enabled ? "ON" : "OFF"}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="table-wrap">
            <table className="ledger-table">
              <thead>
                <tr>
                  <th scope="col">Studente</th>
                  <th scope="col">Stato</th>
                  <th scope="col" className="num">
                    Risposte
                  </th>
                  <th scope="col">Extra DSA/BES</th>
                  <th scope="col">Segnalazioni</th>
                  <th scope="col" className="num actions-col">
                    Azioni
                  </th>
                </tr>
              </thead>
              <tbody>
                {overview.submissions.map((sub) => {
                  const focusCount = sub.client_events.filter(
                    (ev) =>
                      ev.event === "window_blur" || ev.event === "visibility_hidden"
                  ).length;
                  const pasteCount = sub.client_events.filter(
                    (ev) => ev.event === "paste_event"
                  ).length;
                  const sleepCount = sub.client_events.filter(
                    (ev) => ev.event === "sleep_resume"
                  ).length;
                  const copyBlockedCount = sub.client_events.filter(
                    (ev) => ev.event === "copy_blocked"
                  ).length;
                  const hbElapsed = formatElapsedCompact(sub.seconds_since_heartbeat);

                  return (
                    <tr key={sub.id}>
                      <td>
                        <div className="stack-xs">
                          <strong>
                            {sub.student_last_name} {sub.student_first_name}
                          </strong>
                          {sub.variant_summary && (
                            <span className="chip chip--cool measured">
                              {sub.variant_summary}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="row-gap-xs">
                          <span className={statusChipClass(sub.status)}>
                            {statusLabel(sub.status)}
                          </span>
                          {sub.status === "in_progress" &&
                            sub.connection_state === "online" && (
                              <span className="chip chip--ok">Online</span>
                            )}
                          {sub.status === "in_progress" &&
                            sub.connection_state === "stale" && (
                              <span className="chip chip--accent measured">
                                In pausa {hbElapsed}
                              </span>
                            )}
                          {sub.status === "in_progress" &&
                            sub.connection_state === "offline" && (
                              <span className="chip chip--bad measured">
                                Disconnesso {hbElapsed}
                              </span>
                            )}
                          {sub.status === "in_progress" && sub.theory_locked_at && (
                            <span className="chip chip--cool">Fase codice</span>
                          )}
                        </div>
                      </td>
                      <td className="num measured">
                        {sub.answered_count}/{sub.total_questions}
                      </td>
                      <td>
                        <div className="row-gap-xs">
                          {sub.extra_minutes > 0 && (
                            <span className="chip chip--accent measured">
                              +{sub.extra_minutes}m
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn btn--compact"
                            onClick={() =>
                              void handleExtraMinutes(sub, sub.extra_minutes + 5)
                            }
                          >
                            +5m
                          </button>
                          <button
                            type="button"
                            className="btn btn--compact"
                            onClick={() =>
                              void handleExtraMinutes(sub, sub.extra_minutes + 15)
                            }
                          >
                            +15m
                          </button>
                          {sub.extra_minutes > 0 && (
                            <button
                              type="button"
                              className="btn btn--quiet btn--compact"
                              onClick={() => void handleExtraMinutes(sub, 0)}
                            >
                              Azzera
                            </button>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="row-gap-xs">
                          {sub.reauth_pending && (
                            <span className="chip chip--bad">Riammissione</span>
                          )}
                          {sub.pin_locked && (
                            <span className="chip chip--bad">PIN bloccato</span>
                          )}
                          {sleepCount > 0 && (
                            <span className="chip chip--bad measured">
                              Sospensione: {sleepCount}
                            </span>
                          )}
                          {copyBlockedCount > 0 && (
                            <span className="chip measured">
                              Copia: {copyBlockedCount}
                            </span>
                          )}
                          {focusCount > 0 && (
                            <span className="chip measured">Focus: {focusCount}</span>
                          )}
                          {pasteCount > 0 && (
                            <span className="chip measured">Incolla: {pasteCount}</span>
                          )}
                          {!sub.reauth_pending &&
                            !sub.pin_locked &&
                            sleepCount === 0 &&
                            copyBlockedCount === 0 &&
                            focusCount === 0 &&
                            pasteCount === 0 && (
                              <span className="field-helper">Nessuna</span>
                            )}
                        </div>
                      </td>
                      <td className="num actions-col">
                        <div className="table-actions">
                          {sub.reauth_pending && (
                            <button
                              type="button"
                              className="btn btn--primary btn--compact"
                              onClick={() => void handleRowAction(sub, "approve")}
                            >
                              Approva rientro
                            </button>
                          )}
                          {!isFinalStatus(sub.status) ? (
                            <button
                              type="button"
                              className="btn btn--compact"
                              onClick={() => void handleRowAction(sub, "force")}
                            >
                              Forza consegna
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn--compact"
                              onClick={() => void handleRowAction(sub, "reopen")}
                            >
                              Riapri prova
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <dialog
        ref={confirmDialogRef}
        className="modal-dialog"
        aria-labelledby="confirm-live-action"
        onCancel={() => setConfirmAction(null)}
      >
        <div className="stack-md">
          <h2 id="confirm-live-action">
            {confirmAction === "stop"
              ? "Terminare la sessione attiva?"
              : "Forzare tutte le consegne aperte?"}
          </h2>
          <p>
            {confirmAction === "stop"
              ? "Il server studenti e il tunnel attivo verranno arrestati subito."
              : "Tutte le prove in corso verranno chiuse e valutate automaticamente sulle domande chiuse."}
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => setConfirmAction(null)}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void handleConfirmedBulkAction()}
            >
              Conferma
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={offlineDialogRef}
        className="modal-dialog modal-dialog--wide"
        aria-labelledby="offline-import-heading"
        onCancel={() => setOfflineTargetSessionId(null)}
      >
        <div className="stack-md">
          <div className="row-between">
            <h2 id="offline-import-heading">Importa consegna offline (.consegna)</h2>
            <button
              type="button"
              className="btn"
              onClick={() => void handlePickOfflineFile()}
              disabled={offlineBusy}
            >
              <FileUp size={16} aria-hidden="true" />
              Scegli file .consegna
            </button>
          </div>

          {offlineFilePath && (
            <p className="field-helper">File selezionato: {offlineFilePath}</p>
          )}

          <div className="field">
            <label className="field-label" htmlFor="offline-raw-json">
              Oppure incolla il contenuto firmato
            </label>
            <textarea
              id="offline-raw-json"
              className="textarea measured"
              rows={4}
              value={offlineRawJson}
              onChange={(e) => {
                setOfflineFilePath("");
                setOfflineRawJson(e.target.value);
              }}
              placeholder='{"format": "safegrade-consegna-v2", ...}'
            />
            <div className="row-gap-xs">
              <button
                type="button"
                className="btn"
                disabled={offlineBusy || !offlineRawJson.trim()}
                onClick={() => void handlePreviewRawOffline()}
              >
                Analizza testo
              </button>
            </div>
          </div>

          {offlineError && (
            <div className="state-panel state-panel--error" role="alert">
              <p>{offlineError}</p>
            </div>
          )}

          {offlinePreview && (
            <div className="stack-md">
              <div className="panel-inset stack-sm">
                <div className="row-between">
                  <strong>{offlinePreview.student_name}</strong>
                  <span
                    className={`chip ${offlinePreview.is_after_deadline ? "chip--bad" : "chip--ok"}`}
                  >
                    {offlinePreview.is_after_deadline
                      ? `Dopo scadenza (+${offlinePreview.minutes_from_deadline} min)`
                      : "Entro la scadenza"}
                  </span>
                </div>
                <p className="field-helper">
                  Creazione pacchetto:{" "}
                  <span className="measured">{offlinePreview.client_created_at}</span> · Eventi:{" "}
                  <span className="measured">{offlinePreview.event_count}</span>
                </p>
              </div>

              <div className="table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>Domanda</th>
                      <th>Modifica</th>
                      <th>Precedente sul server</th>
                      <th>In arrivo da .consegna</th>
                    </tr>
                  </thead>
                  <tbody>
                    {offlinePreview.diffs.map((d) => (
                      <tr
                        key={d.question_id}
                        className={
                          d.change_kind === "added"
                            ? "row--plus"
                            : d.change_kind === "modified" ||
                                d.change_kind === "removed"
                              ? "row--minus"
                              : undefined
                        }
                      >
                        <td className="measured">D{d.question_number}</td>
                        <td>{d.change_kind}</td>
                        <td>{d.previous_preview || "(vuota)"}</td>
                        <td>{d.incoming_preview || "(vuota)"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => setOfflineTargetSessionId(null)}
            >
              Annulla
            </button>
            <button
              type="button"
              className={`btn btn--primary ${offlineBusy ? "is-loading" : ""}`}
              disabled={!offlinePreview || offlineBusy}
              onClick={() => void handleConfirmOfflineImport()}
            >
              Conferma import
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={deleteSessionDialogRef}
        className="modal-dialog"
        aria-labelledby="delete-past-session-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingDeleteSession(null);
        }}
      >
        <div className="stack-md">
          <h2 id="delete-past-session-title">Elimina sessione svolta</h2>
          <p>
            {pendingDeleteSession
              ? `Vuoi eliminare definitivamente la sessione “${pendingDeleteSession.exam_title_snapshot}” (${pendingDeleteSession.class_name_snapshot})? Tutte le consegne e i voti collegati verranno rimossi.`
              : ""}
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              disabled={deletingSession}
              onClick={() => setPendingDeleteSession(null)}
            >
              Annulla
            </button>
            <button
              type="button"
              className={`btn btn--danger ${deletingSession ? "is-loading" : ""}`}
              disabled={deletingSession}
              onClick={() => void handleConfirmDeleteSession()}
            >
              Elimina sessione
            </button>
          </div>
        </div>
      </dialog>
      <dialog
        ref={qrDialogRef}
        className="modal-dialog"
        aria-labelledby="qr-projector-title"
        onCancel={() => setQrModalOpen(false)}
      >
        <div className="stack-md qr-projector-body">
          <h2 id="qr-projector-title">
            {overview?.session.exam_title_snapshot || "Accesso verifica"}
          </h2>
          {joinUrl && (
            <div className="qr-projector-frame">
              <QrCodeSvg value={joinUrl} size={288} label="Codice QR proiezione LIM" />
            </div>
          )}
          <code className="join-url-code measured">{joinUrl}</code>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (joinUrl) void navigator.clipboard.writeText(joinUrl);
                setCopiedUrl(true);
                setTimeout(() => setCopiedUrl(false), 1800);
              }}
            >
              <Copy size={15} aria-hidden="true" />
              {copiedUrl ? "Link copiato" : "Copia link SEB"}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => setQrModalOpen(false)}
            >
              Chiudi
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
