import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import {
  AiProviderPicker,
  pickInitialProvider,
} from "../components/AiProviderPicker";
import { RunnableCodeEditor } from "../../shared/RunnableCodeEditor";
import { MarkdownView } from "../../shared/MarkdownView";
import { NumericStepper } from "../../shared/NumericStepper";
import { CODE_LANGUAGE_LABELS } from "../../shared/types";
import type {
  AiProviderStatusItem,
  AntigravityExportSummary,
  AntigravityImportPreview,
  CriterionBreakdown,
  GradingProgressEvent,
  GradingStatus,
  QuestionGradeRecord,
  QuestionRecord,
  SessionRecord,
  SubmissionDetailRecord,
  SubmissionRecord,
  SubmissionStatus,
} from "../../shared/types";

type LoadState = "loading" | "ready" | "error";
type ViewScope = "single" | "summary";
type SingleMode = "read" | "grade";

function gradingChipClass(status: GradingStatus): string {
  switch (status) {
    case "reviewed":
      return "chip chip--ok";
    case "ai_graded":
      return "chip chip--cool";
    default:
      return "chip";
  }
}

function gradingLabel(status: GradingStatus): string {
  switch (status) {
    case "reviewed":
      return "Revisionata";
    case "ai_graded":
      return "AI";
    default:
      return "Da correggere";
  }
}

function submissionStatusLabel(status: SubmissionStatus): string {
  switch (status) {
    case "submitted":
      return "Consegnato";
    case "late":
      return "In ritardo";
    case "offline_imported":
      return "Offline";
    case "force_submitted":
      return "Forzato";
    case "in_progress":
      return "In corso";
    default:
      return "Non avviato";
  }
}

interface QuestionReviewCardProps {
  submissionId: string;
  question: QuestionRecord;
  index: number;
  grade: QuestionGradeRecord | undefined;
  partialStep: number;
  selectedIndices: number[];
  answerText: string;
  readOnlyMode: boolean;
  resolveAssetUrl?: (assetId: string) => string | undefined;
  onSaveGrade: (params: {
    questionId: string;
    points: number;
    criteria: CriterionBreakdown[];
    comment: string;
  }) => Promise<void>;
}

function QuestionReviewCard({
  submissionId,
  question,
  index,
  grade,
  partialStep,
  selectedIndices,
  answerText,
  readOnlyMode,
  resolveAssetUrl,
  onSaveGrade,
}: QuestionReviewCardProps) {
  const [points, setPoints] = useState<number>(grade?.points_awarded ?? 0);
  const [criteria, setCriteria] = useState<CriterionBreakdown[]>(() =>
    question.rubric_criteria.map((c) => {
      const matched = grade?.criteria_breakdown.find(
        (b) => b.criterion_id === c.id
      );
      return {
        criterion_id: c.id,
        label: c.label,
        points_awarded: matched?.points_awarded ?? 0,
        max_points: c.max_points,
        comment: matched?.comment ?? "",
      };
    })
  );
  const [comment, setComment] = useState(grade?.comment ?? "");
  const [saving, setSaving] = useState(false);
  const [solutionOpen, setSolutionOpen] = useState(false);

  useEffect(() => {
    setPoints(grade?.points_awarded ?? 0);
    setComment(grade?.comment ?? "");
    setCriteria(
      question.rubric_criteria.map((c) => {
        const matched = grade?.criteria_breakdown.find(
          (b) => b.criterion_id === c.id
        );
        return {
          criterion_id: c.id,
          label: c.label,
          points_awarded: matched?.points_awarded ?? 0,
          max_points: c.max_points,
          comment: matched?.comment ?? "",
        };
      })
    );
  }, [grade, question]);

  function updateCriterionScore(critIdx: number, nextPts: number) {
    const updated = criteria.map((c, idx) =>
      idx === critIdx ? { ...c, points_awarded: nextPts } : c
    );
    setCriteria(updated);
    const total = updated.reduce(
      (acc, c) => acc + (Number.isFinite(c.points_awarded) ? c.points_awarded : 0),
      0
    );
    setPoints(
      Number(Math.min(question.max_points, Math.max(0, total)).toFixed(2))
    );
  }

  function updateCriterionComment(critIdx: number, nextComment: string) {
    setCriteria((prev) =>
      prev.map((c, idx) =>
        idx === critIdx ? { ...c, comment: nextComment } : c
      )
    );
  }

  return (
    <article className="panel-surface stack-md">
      <div className="row-between">
        <div className="row-gap-xs">
          <strong>
            D{index + 1} ·{" "}
            {question.q_type === "closed"
              ? "Chiusa"
              : question.q_type === "open"
                ? "Aperta"
                : `Codice (${question.code_language ? CODE_LANGUAGE_LABELS[question.code_language] : "Python"})`}
          </strong>
          {question.variant_label?.trim() && (
            <span className="chip chip--cool">
              Variante {question.variant_label.trim()}
            </span>
          )}
          {grade && (
            <span className="chip">
              {grade.graded_by_detail || grade.graded_by}
            </span>
          )}
        </div>
        <span className="chip chip--accent measured">
          {(grade?.points_awarded ?? 0).toFixed(2)} /{" "}
          {question.max_points.toFixed(2)} pt
        </span>
      </div>

      <MarkdownView
        markdown={question.prompt_md}
        resolveAssetUrl={resolveAssetUrl}
      />

      {question.q_type === "closed" ? (
        <div className="stack-sm">
          {question.options.map((opt, optIdx) => {
            const isSelected = selectedIndices.includes(optIdx);
            const isCorrect = question.correct_option_indices.includes(optIdx);
            const letter = String.fromCharCode(65 + (optIdx % 26));
            const statusClass =
              isSelected && isCorrect
                ? "chip chip--ok"
                : isSelected && !isCorrect
                  ? "chip chip--bad"
                  : !isSelected && isCorrect
                    ? "chip chip--cool"
                    : "chip";
            const statusText =
              isSelected && isCorrect
                ? "Scelta · Corretta"
                : isSelected && !isCorrect
                  ? "Scelta · Errata"
                  : !isSelected && isCorrect
                    ? "Attesa"
                    : "";
            return (
              <div key={optIdx} className="panel-inset row-between">
                <span>
                  <strong className="measured">{letter})</strong>{" "}
                  <MarkdownView
                    inline
                    markdown={opt}
                    resolveAssetUrl={resolveAssetUrl}
                  />
                </span>
                {statusText && <span className={statusClass}>{statusText}</span>}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="stack-sm">
          {question.q_type === "code" ? (
            <RunnableCodeEditor
              value={answerText}
              language={question.code_language ?? "python"}
              readOnly
              minHeight="12rem"
              allowFullscreen
              canRun
              surface={{ kind: "admin" }}
              contextKey={`${submissionId}:${question.id}:student`}
              setupSql={question.code_setup_script ?? ""}
              sampleStdin={question.sample_stdin ?? ""}
              teacherReviewMode
              ariaLabel={`Codice studente domanda ${index + 1}`}
            />
          ) : (
            <div className="panel-inset">
              <pre className="answer-pre">
                {answerText.trim() || "(Nessuna risposta fornita)"}
              </pre>
            </div>
          )}

          {question.reference_solution.trim() && (
            <div className="disclosure-section">
              <div className="disclosure-bar">
                <button
                  type="button"
                  className="disclosure-trigger"
                  aria-expanded={solutionOpen}
                  onClick={() => setSolutionOpen((prev) => !prev)}
                >
                  {solutionOpen ? (
                    <ChevronUp size={16} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={16} aria-hidden="true" />
                  )}
                  <span>Soluzione di riferimento</span>
                  <span className="disclosure-hint">
                    {solutionOpen ? "Nascondi" : "Mostra"}
                  </span>
                </button>
              </div>
              {solutionOpen &&
                (question.q_type === "code" ? (
                  <RunnableCodeEditor
                    value={question.reference_solution}
                    language={question.code_language ?? "python"}
                    readOnly
                    minHeight="9rem"
                    canRun
                    surface={{ kind: "admin" }}
                    contextKey={`${submissionId}:${question.id}:ref`}
                    setupSql={question.code_setup_script ?? ""}
                    sampleStdin={question.sample_stdin ?? ""}
                    ariaLabel={`Soluzione di riferimento domanda ${index + 1}`}
                  />
                ) : (
                  <div className="panel-inset">
                    <pre className="answer-pre">
                      {question.reference_solution}
                    </pre>
                  </div>
                ))}
            </div>
          )}

          {readOnlyMode ? (
            <>
              {grade && grade.criteria_breakdown.length > 0 && (
                <div className="table-wrap">
                  <table className="ledger-table">
                    <thead>
                      <tr>
                        <th scope="col">Criterio</th>
                        <th scope="col" className="num">
                          Punti
                        </th>
                        <th scope="col">Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {grade.criteria_breakdown.map((c) => (
                        <tr key={c.criterion_id}>
                          <td>{c.label}</td>
                          <td className="num measured">
                            {c.points_awarded.toFixed(2)} /{" "}
                            {c.max_points.toFixed(2)}
                          </td>
                          <td>{c.comment || "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {grade && grade.comment.trim() && (
                <div className="panel-inset">
                  <p className="field-helper">
                    <strong>Commento docente:</strong> {grade.comment}
                  </p>
                </div>
              )}
            </>
          ) : (
            <>
              {criteria.length > 0 ? (
                <div className="criterion-stack">
                  {criteria.map((c, critIdx) => (
                    <div key={c.criterion_id} className="criterion-entry">
                      <div className="row-between">
                        <span className="field-label">
                          {c.label} (max{" "}
                          <span className="measured">{c.max_points}</span> pt)
                        </span>
                        <NumericStepper
                          compact
                          value={c.points_awarded}
                          min={0}
                          max={c.max_points}
                          step={partialStep}
                          suffix="pt"
                          ariaLabel={`Punti criterio ${c.label}`}
                          onChange={(next) =>
                            updateCriterionScore(critIdx, next)
                          }
                        />
                      </div>
                      <textarea
                        rows={2}
                        className="textarea textarea--compact"
                        value={c.comment}
                        onChange={(e) =>
                          updateCriterionComment(critIdx, e.target.value)
                        }
                        placeholder="Nota criterio (opzionale)"
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="field">
                  <label className="field-label" htmlFor={`pts-${question.id}`}>
                    Punteggio assegnato (max {question.max_points} pt)
                  </label>
                  <NumericStepper
                    id={`pts-${question.id}`}
                    value={points}
                    min={0}
                    max={question.max_points}
                    step={partialStep}
                    suffix="pt"
                    ariaLabel={`Punteggio domanda ${index + 1}`}
                    onChange={setPoints}
                  />
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor={`cmt-${question.id}`}>
                  Commento domanda
                </label>
                <input
                  id={`cmt-${question.id}`}
                  type="text"
                  className="input"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="Annotazione per lo studente"
                />
              </div>

              <div className="row-between">
                <span className="field-helper">
                  Totale proposto:{" "}
                  <strong className="measured">{points.toFixed(2)}</strong> /{" "}
                  {question.max_points}
                </span>
                <button
                  type="button"
                  className={`btn ${saving ? "is-loading" : ""}`}
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    try {
                      await onSaveGrade({
                        questionId: question.id,
                        points,
                        criteria,
                        comment,
                      });
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  Salva voto
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </article>
  );
}

interface GradingViewProps {
  onOpenSettings?: () => void;
}

export function GradingView({ onOpenSettings }: GradingViewProps = {}) {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState("");
  const [submissions, setSubmissions] = useState<SubmissionRecord[]>([]);
  const [selectedSubId, setSelectedSubId] = useState("");
  const [detail, setDetail] = useState<SubmissionDetailRecord | null>(null);
  const [feedbackDraft, setFeedbackDraft] = useState("");
  const [sessionAssetUrls, setSessionAssetUrls] = useState<
    Record<string, string>
  >({});

  useEffect(() => {
    if (!detail) return;
    const sid = detail.submission.session_id;
    const regex =
      /sg-asset:\/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;
    const needed = new Set<string>();
    for (const q of detail.questions) {
      for (const m of q.prompt_md.matchAll(regex)) {
        needed.add(m[1]);
      }
      for (const opt of q.options) {
        for (const m of opt.matchAll(regex)) {
          needed.add(m[1]);
        }
      }
    }
    const missing = [...needed].filter(
      (id) => !sessionAssetUrls[`${sid}:${id}`]
    );
    if (missing.length === 0) return;

    let cancelled = false;
    void Promise.all(
      missing.map(async (id) => {
        try {
          const payload = await api.readSessionAsset(sid, id);
          return [
            `${sid}:${id}`,
            `data:${payload.mime_type};base64,${payload.data_base64}`,
          ] as const;
        } catch {
          return null;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const updates: Record<string, string> = {};
      for (const entry of entries) {
        if (entry) updates[entry[0]] = entry[1];
      }
      if (Object.keys(updates).length > 0) {
        setSessionAssetUrls((prev) => ({ ...prev, ...updates }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [detail, sessionAssetUrls]);

  const [viewScope, setViewScope] = useState<ViewScope>("single");
  const [singleMode, setSingleMode] = useState<SingleMode>("read");
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [statusNote, setStatusNote] = useState("");

  const [progress, setProgress] = useState<GradingProgressEvent | null>(null);

  const [aiGradeModalOpen, setAiGradeModalOpen] = useState(false);
  const [aiProviders, setAiProviders] = useState<AiProviderStatusItem[]>([]);
  const [aiGradeProvider, setAiGradeProvider] = useState<string>("auto");
  const [selectedModel, setSelectedModel] = useState("");
  const [onlyUngraded, setOnlyUngraded] = useState(true);
  const aiGradeDialogRef = useRef<HTMLDialogElement | null>(null);

  const [agSummary, setAgSummary] = useState<AntigravityExportSummary | null>(
    null
  );
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const agExportDialogRef = useRef<HTMLDialogElement | null>(null);

  const [agJsonPath, setAgJsonPath] = useState("");
  const [agPreview, setAgPreview] = useState<AntigravityImportPreview | null>(
    null
  );
  const [overwriteReviewed, setOverwriteReviewed] = useState(false);
  const agImportDialogRef = useRef<HTMLDialogElement | null>(null);

  const [pendingDeleteSession, setPendingDeleteSession] =
    useState<SessionRecord | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const deleteSessionDialogRef = useRef<HTMLDialogElement | null>(null);

  const aiMenuRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  const selectedSession =
    sessions.find((s) => s.id === selectedSessionId) ?? null;

  const groupedSubmissions = useMemo(() => {
    const delivered: SubmissionRecord[] = [];
    const special: SubmissionRecord[] = [];
    const pending: SubmissionRecord[] = [];
    for (const sub of submissions) {
      if (sub.status === "submitted") delivered.push(sub);
      else if (
        sub.status === "late" ||
        sub.status === "offline_imported" ||
        sub.status === "force_submitted"
      ) {
        special.push(sub);
      } else {
        pending.push(sub);
      }
    }
    return { delivered, special, pending };
  }, [submissions]);

  const orderedSubmissions = useMemo(
    () => [
      ...groupedSubmissions.delivered,
      ...groupedSubmissions.special,
      ...groupedSubmissions.pending,
    ],
    [groupedSubmissions]
  );

  const currentIndex = orderedSubmissions.findIndex(
    (s) => s.id === selectedSubId
  );

  useEffect(() => {
    if (!aiMenuOpen && !exportMenuOpen) return;
    function onPointer(e: MouseEvent) {
      if (!(e.target instanceof Node)) return;
      if (aiMenuRef.current && !aiMenuRef.current.contains(e.target)) {
        setAiMenuOpen(false);
      }
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setExportMenuOpen(false);
      }
    }
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [aiMenuOpen, exportMenuOpen]);

  const loadSubmissionDetail = useCallback(async (subId: string) => {
    if (!subId) {
      setDetail(null);
      return;
    }
    try {
      const det = await api.getSubmissionDetail(subId);
      setDetail(det);
      setFeedbackDraft(det.submission.feedback_summary);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile aprire la consegna selezionata.")
      );
    }
  }, []);

  const loadSessionSubmissions = useCallback(
    async (sessionId: string, preferredSubId?: string) => {
      if (!sessionId) {
        setSubmissions([]);
        setSelectedSubId("");
        setDetail(null);
        return;
      }
      const rows = await api.getSessionSubmissions(sessionId);
      setSubmissions(rows);
      const firstDelivered = rows.find((r) => r.status !== "not_started");
      const nextSubId =
        preferredSubId && rows.some((r) => r.id === preferredSubId)
          ? preferredSubId
          : (firstDelivered?.id ?? rows[0]?.id ?? "");
      setSelectedSubId(nextSubId);
      if (nextSubId) {
        await loadSubmissionDetail(nextSubId);
      } else {
        setDetail(null);
      }
    },
    [loadSubmissionDetail]
  );

  const loadAll = useCallback(async () => {
    setLoadState("loading");
    setErrorMessage("");
    try {
      const rows = await api.listSessions();
      setSessions(rows);
      const targetSid =
        selectedSessionId && rows.some((s) => s.id === selectedSessionId)
          ? selectedSessionId
          : (rows[0]?.id ?? "");
      setSelectedSessionId(targetSid);
      if (targetSid) {
        await loadSessionSubmissions(targetSid, selectedSubId);
      } else {
        setSubmissions([]);
        setDetail(null);
      }
      setLoadState("ready");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile caricare le sessioni.")
      );
      setLoadState("error");
    }
  }, [loadSessionSubmissions, selectedSessionId, selectedSubId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let unProg: (() => void) | undefined;
    let unUpd: (() => void) | undefined;
    let disposed = false;

    void listen<GradingProgressEvent>("grading-progress", (ev) => {
      if (disposed) return;
      setProgress(ev.payload);
      if (ev.payload.status === "completed") {
        setStatusNote("Correzione automatica AI completata.");
      } else if (ev.payload.status === "cancelled") {
        setStatusNote("Correzione AI annullata.");
      } else if (ev.payload.status === "error" && ev.payload.error) {
        setErrorMessage(ev.payload.error);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unProg = fn;
    });

    void listen<string>("session-updated", (ev) => {
      if (disposed) return;
      if (selectedSessionId && ev.payload === selectedSessionId) {
        void loadSessionSubmissions(selectedSessionId, selectedSubId);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unUpd = fn;
    });

    return () => {
      disposed = true;
      if (unProg) unProg();
      if (unUpd) unUpd();
    };
  }, [loadSessionSubmissions, selectedSessionId, selectedSubId]);

  useEffect(() => {
    const dlg = aiGradeDialogRef.current;
    if (!dlg) return;
    if (aiGradeModalOpen && !dlg.open) dlg.showModal();
    else if (!aiGradeModalOpen && dlg.open) dlg.close();
  }, [aiGradeModalOpen]);

  useEffect(() => {
    const dlg = agExportDialogRef.current;
    if (!dlg) return;
    if (agSummary && !dlg.open) dlg.showModal();
    else if (!agSummary && dlg.open) dlg.close();
  }, [agSummary]);

  useEffect(() => {
    const dlg = agImportDialogRef.current;
    if (!dlg) return;
    if (agPreview && !dlg.open) dlg.showModal();
    else if (!agPreview && dlg.open) dlg.close();
  }, [agPreview]);

  useEffect(() => {
    const dlg = deleteSessionDialogRef.current;
    if (!dlg) return;
    if (pendingDeleteSession && !dlg.open) dlg.showModal();
    else if (!pendingDeleteSession && dlg.open) dlg.close();
  }, [pendingDeleteSession]);

  function selectSubmission(subId: string) {
    setSelectedSubId(subId);
    void loadSubmissionDetail(subId);
  }

  function stepSubmission(delta: -1 | 1) {
    if (orderedSubmissions.length === 0) return;
    const nextIdx = Math.max(
      0,
      Math.min(orderedSubmissions.length - 1, currentIndex + delta)
    );
    const target = orderedSubmissions[nextIdx];
    if (target) {
      selectSubmission(target.id);
    }
  }

  async function handleDownloadSubmissionDocx(sub: SubmissionRecord) {
    setErrorMessage("");
    const safeName = `${sub.student_last_name}_${sub.student_first_name}`
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const target = await save({
      title: "Scarica compito studente (.docx)",
      defaultPath: `${safeName || "compito"}.docx`,
      filters: [{ name: "Documento Word", extensions: ["docx"] }],
    });
    if (!target) return;
    try {
      await api.exportSubmissionDocx(sub.id, target);
      setStatusNote(
        `Compito Word di ${sub.student_last_name} ${sub.student_first_name} salvato.`
      );
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Esportazione compito Word non riuscita.")
      );
    }
  }

  async function handleDownloadSubmissionMd(sub: SubmissionRecord) {
    setErrorMessage("");
    const safeName = `${sub.student_last_name}_${sub.student_first_name}`
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const target = await save({
      title: "Scarica compito studente (.md)",
      defaultPath: `${safeName || "compito"}.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!target) return;
    try {
      await api.exportSubmissionMarkdown(sub.id, target);
      setStatusNote(
        `Compito Markdown di ${sub.student_last_name} ${sub.student_first_name} salvato.`
      );
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Esportazione compito Markdown non riuscita.")
      );
    }
  }

  async function handleExportClassDocs(format: "docx" | "md") {
    setExportMenuOpen(false);
    if (!selectedSessionId) return;
    const folder = await open({
      directory: true,
      multiple: false,
      title: `Scegli cartella per tutti i compiti (.${format})`,
    });
    if (!folder || typeof folder !== "string") return;
    try {
      const summary = await api.exportSessionSubmissionsBatch(
        selectedSessionId,
        folder,
        format
      );
      setStatusNote(
        `Esportati ${summary.exported_count} compiti .${summary.format} in ${summary.output_dir}`
      );
      void revealItemInDir(summary.output_dir).catch(() => {});
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Esportazione compiti classe non riuscita.")
      );
    }
  }

  async function handleOpenAiGradingModal() {
    setAiMenuOpen(false);
    setErrorMessage("");
    try {
      const [settings, loadedProviders] = await Promise.all([
        api.getSettings(),
        api.listAiProvidersStatus(),
      ]);
      setAiProviders(loadedProviders);
      const initial = pickInitialProvider(loadedProviders, settings.ai_provider);
      setAiGradeProvider(initial.providerId);
      setSelectedModel(initial.model);
      setAiGradeModalOpen(true);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile verificare lo stato dei motori AI.")
      );
    }
  }

  async function handleStartAiGrading() {
    if (!selectedSessionId) return;
    setAiGradeModalOpen(false);
    setErrorMessage("");
    setStatusNote("");
    try {
      await api.runAiGrading({
        sessionId: selectedSessionId,
        provider: aiGradeProvider,
        model:
          aiGradeProvider === "auto"
            ? undefined
            : selectedModel.trim() || undefined,
        onlyUngraded,
      });
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Avvio correzione AI non riuscito.")
      );
    }
  }

  async function handleExportAntigravity() {
    setAiMenuOpen(false);
    if (!selectedSessionId) return;
    const folder = await open({
      directory: true,
      multiple: false,
      title: "Scegli la cartella dove esportare il pacchetto AI esterno",
    });
    if (!folder || typeof folder !== "string") return;
    try {
      const summary = await api.exportAntigravityBundle(
        selectedSessionId,
        folder
      );
      setCopiedPrompt(false);
      setAgSummary(summary);
    } catch (err) {
      setErrorMessage(getErrorMessage(err, "Export pacchetto AI esterno fallito."));
    }
  }

  async function handlePickAntigravityJson() {
    setAiMenuOpen(false);
    if (!selectedSessionId) return;
    const file = await open({
      multiple: false,
      filters: [{ name: "JSON valutazioni", extensions: ["json"] }],
      title: "Seleziona valutazioni.json generato dall’AI esterna",
    });
    if (!file || typeof file !== "string") return;
    setAgJsonPath(file);
    setOverwriteReviewed(false);
    try {
      const preview = await api.previewAntigravityGrades(
        selectedSessionId,
        file
      );
      setAgPreview(preview);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Anteprima valutazioni.json fallita.")
      );
    }
  }

  async function handleConfirmAntigravityImport() {
    if (!selectedSessionId || !agJsonPath) return;
    try {
      const res = await api.importAntigravityGrades(
        selectedSessionId,
        agJsonPath,
        overwriteReviewed
      );
      setAgPreview(null);
      setStatusNote(
        `Importate ${res.updated_submissions} consegne (saltate revisionate: ${res.skipped_reviewed}, limitati: ${res.clamped_count}).`
      );
      await loadSessionSubmissions(selectedSessionId, selectedSubId);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Importazione valutazioni fallita.")
      );
    }
  }

  async function handleExportExcel() {
    setExportMenuOpen(false);
    if (!selectedSessionId) return;
    const baseName =
      selectedSession?.exam_title_snapshot.replace(/[^A-Za-z0-9_-]+/g, "_") ||
      "voti";
    const target = await save({
      title: "Esporta voti in Excel",
      defaultPath: `${baseName}_voti.xlsx`,
      filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
    });
    if (!target) return;
    try {
      await api.exportExcel(selectedSessionId, target);
      setStatusNote(`File Excel esportato in ${target}`);
    } catch (err) {
      setErrorMessage(getErrorMessage(err, "Export Excel fallito."));
    }
  }

  async function handleExportHtml() {
    setExportMenuOpen(false);
    if (!selectedSessionId) return;
    const target = await save({
      title: "Esporta schede feedback HTML",
      defaultPath: "Schede_Feedback.html",
      filters: [{ name: "HTML", extensions: ["html"] }],
    });
    if (!target) return;
    try {
      await api.exportFeedbackHtml(selectedSessionId, target);
      setStatusNote(`Schede HTML esportate in ${target}`);
    } catch (err) {
      setErrorMessage(getErrorMessage(err, "Export Schede HTML fallito."));
    }
  }

  async function handleConfirmDeleteSession() {
    if (!pendingDeleteSession) return;
    const target = pendingDeleteSession;
    setDeletingSession(true);
    setErrorMessage("");
    try {
      await api.deleteSession(target.id);
      const remaining = sessions.filter((s) => s.id !== target.id);
      setSessions(remaining);
      setPendingDeleteSession(null);
      setStatusNote(`Sessione “${target.exam_title_snapshot}” eliminata.`);
      const nextSid =
        target.id === selectedSessionId
          ? (remaining[0]?.id ?? "")
          : selectedSessionId;
      setSelectedSessionId(nextSid);
      if (nextSid) {
        await loadSessionSubmissions(nextSid);
      } else {
        setSubmissions([]);
        setSelectedSubId("");
        setDetail(null);
      }
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Eliminazione sessione non riuscita.")
      );
      setPendingDeleteSession(null);
    } finally {
      setDeletingSession(false);
    }
  }

  function formatOptionLabel(sub: SubmissionRecord): string {
    const grade =
      sub.final_grade_tenths !== null
        ? `${sub.final_grade_tenths.toFixed(2)}/10`
        : gradingLabel(sub.grading_status);
    return `${sub.student_last_name} ${sub.student_first_name} (${submissionStatusLabel(sub.status)}, ${grade})`;
  }

  return (
    <section aria-labelledby="grading-heading" className="stack-lg">
      <div className="view-header">
        <div className="view-heading-group">
          <h1 id="grading-heading">Correzioni e compiti</h1>
          <p className="view-subtitle">
            Scegli sessione e studente dal menu a tendina per visionare, correggere o scaricare i compiti in Word e Markdown.
          </p>
        </div>

        <div className="view-actions">
          <div ref={aiMenuRef} className="popover-menu">
            <button
              type="button"
              className="btn"
              disabled={!selectedSessionId}
              aria-expanded={aiMenuOpen}
              onClick={() => {
                setExportMenuOpen(false);
                setAiMenuOpen((prev) => !prev);
              }}
            >
              <Bot size={16} aria-hidden="true" />
              Correzione AI
            </button>
            {aiMenuOpen && (
              <div className="popover-panel" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleOpenAiGradingModal()}
                >
                  <Bot size={15} aria-hidden="true" />
                  Correggi con AI
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleExportAntigravity()}
                >
                  <FolderOpen size={15} aria-hidden="true" />
                  Esporta cartella AI
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handlePickAntigravityJson()}
                >
                  <Upload size={15} aria-hidden="true" />
                  Importa valutazioni AI
                </button>
              </div>
            )}
          </div>

          <div ref={exportMenuRef} className="popover-menu">
            <button
              type="button"
              className="btn"
              disabled={!selectedSessionId}
              aria-expanded={exportMenuOpen}
              onClick={() => {
                setAiMenuOpen(false);
                setExportMenuOpen((prev) => !prev);
              }}
            >
              <Download size={16} aria-hidden="true" />
              Esporta classe
            </button>
            {exportMenuOpen && (
              <div className="popover-panel" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleExportClassDocs("docx")}
                >
                  <FileText size={15} aria-hidden="true" />
                  Tutti i compiti (.docx)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleExportClassDocs("md")}
                >
                  <Download size={15} aria-hidden="true" />
                  Tutti i compiti (.md)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleExportExcel()}
                >
                  <FileSpreadsheet size={15} aria-hidden="true" />
                  Registro Excel (.xlsx)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-item"
                  onClick={() => void handleExportHtml()}
                >
                  <FileText size={15} aria-hidden="true" />
                  Schede HTML
                </button>
              </div>
            )}
          </div>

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

      {statusNote && (
        <div className="panel-inset" role="status">
          <p>{statusNote}</p>
        </div>
      )}

      {progress && progress.status === "running" && (
        <div className="panel-inset row-between" role="status">
          <p>
            Correzione AI in corso:{" "}
            <strong className="measured">
              {progress.completed}/{progress.total}
            </strong>
            {progress.current_student ? ` · ${progress.current_student}` : ""}
          </p>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => void api.cancelOllamaGrading()}
          >
            Annulla AI
          </button>
        </div>
      )}

      {loadState === "loading" && (
        <div
          className="skeleton-stack"
          aria-busy="true"
          aria-label="Caricamento correzioni"
        >
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
        </div>
      )}

      {loadState === "ready" && sessions.length === 0 && (
        <div className="state-panel">
          <h2>Nessuna sessione da correggere</h2>
          <p>
            Avvia una sessione nella vista Sessione Live per raccogliere le consegne degli studenti.
          </p>
        </div>
      )}

      {loadState === "ready" && sessions.length > 0 && (
        <div className="stack-lg">
          <div className="panel-surface stack-md">
            <div className="grading-selector-grid">
              <div className="field">
                <label className="field-label" htmlFor="grading-session-select">
                  Sessione svolta
                </label>
                <div className="input-action-row">
                  <select
                    id="grading-session-select"
                    className="select"
                    value={selectedSessionId}
                    onChange={(e) => {
                      const sid = e.target.value;
                      setSelectedSessionId(sid);
                      void loadSessionSubmissions(sid);
                    }}
                  >
                    {sessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.exam_title_snapshot} · {s.class_name_snapshot} (
                        {new Date(s.started_at).toLocaleDateString("it-IT")})
                      </option>
                    ))}
                  </select>
                  {selectedSession && selectedSession.status === "closed" && (
                    <button
                      type="button"
                      className="btn btn--danger icon-btn"
                      title="Elimina sessione"
                      aria-label="Elimina sessione selezionata"
                      onClick={() => setPendingDeleteSession(selectedSession)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="grading-student-select">
                  Compito studente ({orderedSubmissions.length} in elenco)
                </label>
                <div className="input-action-row">
                  <select
                    id="grading-student-select"
                    className="select"
                    value={selectedSubId}
                    disabled={orderedSubmissions.length === 0}
                    onChange={(e) => {
                      setViewScope("single");
                      selectSubmission(e.target.value);
                    }}
                  >
                    {groupedSubmissions.delivered.length > 0 && (
                      <optgroup label="Consegnati">
                        {groupedSubmissions.delivered.map((sub) => (
                          <option key={sub.id} value={sub.id}>
                            {formatOptionLabel(sub)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedSubmissions.special.length > 0 && (
                      <optgroup label="In ritardo, offline o forzati">
                        {groupedSubmissions.special.map((sub) => (
                          <option key={sub.id} value={sub.id}>
                            {formatOptionLabel(sub)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {groupedSubmissions.pending.length > 0 && (
                      <optgroup label="In corso o non avviati">
                        {groupedSubmissions.pending.map((sub) => (
                          <option key={sub.id} value={sub.id}>
                            {formatOptionLabel(sub)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>

                  <button
                    type="button"
                    className="btn icon-btn"
                    title="Studente precedente"
                    aria-label="Studente precedente"
                    disabled={currentIndex <= 0}
                    onClick={() => {
                      setViewScope("single");
                      stepSubmission(-1);
                    }}
                  >
                    <ChevronLeft size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="btn icon-btn"
                    title="Studente successivo"
                    aria-label="Studente successivo"
                    disabled={
                      currentIndex < 0 ||
                      currentIndex >= orderedSubmissions.length - 1
                    }
                    onClick={() => {
                      setViewScope("single");
                      stepSubmission(1);
                    }}
                  >
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            <div className="row-between">
              <div className="tab-strip" role="tablist" aria-label="Vista compiti">
                <button
                  type="button"
                  role="tab"
                  className="tab-btn"
                  aria-selected={viewScope === "single"}
                  onClick={() => setViewScope("single")}
                >
                  Compito singolo
                </button>
                <button
                  type="button"
                  role="tab"
                  className="tab-btn"
                  aria-selected={viewScope === "summary"}
                  onClick={() => setViewScope("summary")}
                >
                  Riepilogo classe
                </button>
              </div>

              {viewScope === "single" && currentIndex >= 0 && (
                <span className="field-helper measured">
                  Compito {currentIndex + 1} / {orderedSubmissions.length}
                </span>
              )}
            </div>
          </div>

          {viewScope === "summary" && (
            <div className="table-wrap">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th scope="col">Studente</th>
                    <th scope="col">Consegna</th>
                    <th scope="col">Correzione</th>
                    <th scope="col" className="num">
                      Totale
                    </th>
                    <th scope="col" className="num">
                      Voto
                    </th>
                    <th scope="col" className="num actions-col">
                      Azioni
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {orderedSubmissions.map((sub) => (
                    <tr key={sub.id}>
                      <td>
                        {sub.student_last_name} {sub.student_first_name}
                      </td>
                      <td>
                        <span className="chip">
                          {submissionStatusLabel(sub.status)}
                        </span>
                      </td>
                      <td>
                        <span className={gradingChipClass(sub.grading_status)}>
                          {gradingLabel(sub.grading_status)}
                        </span>
                      </td>
                      <td className="num measured">
                        {sub.final_points.toFixed(2)}/{sub.max_points.toFixed(2)}
                      </td>
                      <td className="num measured">
                        {sub.final_grade_tenths !== null
                          ? sub.final_grade_tenths.toFixed(2)
                          : "-"}
                      </td>
                      <td className="num actions-col">
                        <div className="table-actions">
                          <button
                            type="button"
                            className="btn btn--quiet btn--compact"
                            onClick={() => {
                              selectSubmission(sub.id);
                              setViewScope("single");
                            }}
                          >
                            Apri
                          </button>
                          <button
                            type="button"
                            className="btn btn--compact"
                            onClick={() => void handleDownloadSubmissionDocx(sub)}
                          >
                            .docx
                          </button>
                          <button
                            type="button"
                            className="btn btn--compact"
                            onClick={() => void handleDownloadSubmissionMd(sub)}
                          >
                            .md
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {viewScope === "single" && detail && (
            <div className="stack-lg">
              <div className="panel-surface stack-md">
                <div className="row-between">
                  <div className="row-gap-xs">
                    <h2>
                      {detail.submission.student_last_name}{" "}
                      {detail.submission.student_first_name}
                    </h2>
                    <span className="chip">
                      {submissionStatusLabel(detail.submission.status)}
                    </span>
                    <span
                      className={gradingChipClass(
                        detail.submission.grading_status
                      )}
                    >
                      {gradingLabel(detail.submission.grading_status)}
                    </span>
                  </div>

                  <div className="row-gap-xs">
                    <div
                      className="tab-strip"
                      role="group"
                      aria-label="Modalità scheda compito"
                    >
                      <button
                        type="button"
                        className="tab-btn"
                        aria-selected={singleMode === "read"}
                        onClick={() => setSingleMode("read")}
                      >
                        <Eye size={14} aria-hidden="true" />
                        Lettura
                      </button>
                      <button
                        type="button"
                        className="tab-btn"
                        aria-selected={singleMode === "grade"}
                        onClick={() => setSingleMode("grade")}
                      >
                        <Edit3 size={14} aria-hidden="true" />
                        Correzione
                      </button>
                    </div>

                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void handleDownloadSubmissionDocx(detail.submission)
                      }
                    >
                      <FileText size={15} aria-hidden="true" />
                      Scarica .docx
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void handleDownloadSubmissionMd(detail.submission)
                      }
                    >
                      <Download size={15} aria-hidden="true" />
                      Scarica .md
                    </button>
                  </div>
                </div>

                <div className="metrics-strip">
                  <div className="metric-cell">
                    <span className="metric-label">Chiuse (auto)</span>
                    <span className="reading">
                      {detail.submission.closed_points.toFixed(2)}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Aperte / Codice</span>
                    <span className="reading">
                      {detail.submission.open_code_points.toFixed(2)}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Totale</span>
                    <span className="reading">
                      {detail.submission.final_points.toFixed(2)}/
                      {detail.submission.max_points.toFixed(2)}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Voto (1-10)</span>
                    <span className="reading">
                      {detail.submission.final_grade_tenths !== null
                        ? detail.submission.final_grade_tenths.toFixed(2)
                        : "-"}
                    </span>
                  </div>
                </div>

                {singleMode === "read" ? (
                  detail.submission.feedback_summary.trim() ? (
                    <div className="panel-inset">
                      <p className="field-helper">
                        <strong>Giudizio conclusivo:</strong>{" "}
                        {detail.submission.feedback_summary}
                      </p>
                    </div>
                  ) : null
                ) : (
                  <>
                    <div className="field">
                      <label
                        className="field-label"
                        htmlFor="feedback-summary-input"
                      >
                        Giudizio sintetico per Word, Excel e scheda feedback
                      </label>
                      <textarea
                        id="feedback-summary-input"
                        className="textarea"
                        rows={2}
                        value={feedbackDraft}
                        onChange={(e) => setFeedbackDraft(e.target.value)}
                        placeholder="Nota conclusiva inclusa negli export del compito"
                      />
                    </div>

                    <div className="row-between">
                      <span className="field-helper">
                        Consegnato:{" "}
                        <span className="measured">
                          {detail.submission.submitted_at
                            ? new Date(
                                detail.submission.submitted_at
                              ).toLocaleString("it-IT")
                            : "Non ancora consegnato"}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn--primary"
                        onClick={async () => {
                          const updated = await api.finalizeSubmissionReview(
                            detail.submission.id,
                            feedbackDraft
                          );
                          setDetail(updated);
                          await loadSessionSubmissions(
                            detail.submission.session_id,
                            detail.submission.id
                          );
                          setStatusNote("Consegna segnata come revisionata.");
                        }}
                      >
                        <CheckCircle2 size={16} aria-hidden="true" />
                        Segna revisionata
                      </button>
                    </div>
                  </>
                )}
              </div>

              {detail.questions.map((q, idx) => {
                const ans = detail.answers[q.id];
                const grade = detail.grades.find((g) => g.question_id === q.id);
                return (
                  <QuestionReviewCard
                    key={q.id}
                    submissionId={detail.submission.id}
                    question={q}
                    index={idx}
                    grade={grade}
                    partialStep={detail.grading_grid.partial_step || 0.25}
                    selectedIndices={ans?.selected_indices ?? []}
                    answerText={ans?.text ?? ""}
                    readOnlyMode={singleMode === "read"}
                    resolveAssetUrl={(assetId) =>
                      sessionAssetUrls[`${detail.submission.session_id}:${assetId}`]
                    }
                    onSaveGrade={async ({
                      questionId,
                      points,
                      criteria,
                      comment,
                    }) => {
                      const updated = await api.updateQuestionGrade({
                        submission_id: detail.submission.id,
                        question_id: questionId,
                        points_awarded: points,
                        criteria_breakdown: criteria,
                        comment,
                      });
                      setDetail(updated);
                      await loadSessionSubmissions(
                        detail.submission.session_id,
                        detail.submission.id
                      );
                      setStatusNote(`Salvato punteggio domanda D${idx + 1}.`);
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      <dialog
        ref={aiGradeDialogRef}
        className="modal-dialog modal-dialog--wide"
        aria-labelledby="ollama-modal-heading"
        onCancel={() => setAiGradeModalOpen(false)}
      >
        <div className="stack-md">
          <h2 id="ollama-modal-heading">Correzione automatica AI</h2>

          <AiProviderPicker
            providers={aiProviders}
            providerId={aiGradeProvider}
            model={selectedModel}
            idPrefix="grading-ai"
            onChangeProvider={(id, suggested) => {
              setAiGradeProvider(id);
              setSelectedModel(suggested);
            }}
            onChangeModel={setSelectedModel}
            onOpenSettings={
              onOpenSettings
                ? () => {
                    setAiGradeModalOpen(false);
                    onOpenSettings();
                  }
                : undefined
            }
          />

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={onlyUngraded}
              onChange={(e) => setOnlyUngraded(e.target.checked)}
            />
            <span>Correggi solo domande non ancora valutate</span>
          </label>

          <p className="field-helper">
            Le domande chiuse restano sempre tutto-o-niente. Le consegne già revisionate non vengono modificate. Nessun nome o PIN studente viene inviato ai motori AI.
          </p>

          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => setAiGradeModalOpen(false)}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void handleStartAiGrading()}
            >
              Avvia correzione AI
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={agExportDialogRef}
        className="modal-dialog modal-dialog--wide"
        aria-labelledby="ag-export-heading"
        onCancel={() => setAgSummary(null)}
      >
        {agSummary && (
          <div className="stack-md">
            <h2 id="ag-export-heading">Pacchetto AI esterno pronto</h2>
            <p className="view-subtitle">
              Esportate {agSummary.submission_count} consegne con{" "}
              {agSummary.open_code_question_count} domande aperte o codice.
            </p>
            <div className="panel-inset stack-sm">
              <p className="field-helper">Cartella: {agSummary.bundle_dir}</p>
              <div className="row-gap-xs">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void revealItemInDir(agSummary.bundle_dir)}
                >
                  <FolderOpen size={16} aria-hidden="true" />
                  Apri cartella
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    void navigator.clipboard.writeText(
                      agSummary.prompt_for_antigravity
                    );
                    setCopiedPrompt(true);
                  }}
                >
                  <Copy size={16} aria-hidden="true" />
                  {copiedPrompt ? "Prompt copiato" : "Copia Prompt"}
                </button>
              </div>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setAgSummary(null)}
              >
                Chiudi
              </button>
            </div>
          </div>
        )}
      </dialog>

      <dialog
        ref={agImportDialogRef}
        className="modal-dialog modal-dialog--wide"
        aria-labelledby="ag-import-heading"
        onCancel={() => setAgPreview(null)}
      >
        {agPreview && (
          <div className="stack-md">
            <h2 id="ag-import-heading">Anteprima import valutazioni.json</h2>

            <div className="panel-inset stack-sm">
              <div className="row-gap-xs">
                <span className="chip chip--ok measured">
                  Riconosciute: {agPreview.matched_submissions}
                </span>
                <span className="chip measured">
                  Mancanti: {agPreview.missing_submission_ids.length}
                </span>
                <span className="chip measured">
                  Extra: {agPreview.extra_submission_ids.length}
                </span>
              </div>
              {agPreview.warnings.length > 0 && (
                <ul className="warning-list">
                  {agPreview.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              )}
            </div>

            {agPreview.reviewed_submission_names.length > 0 && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={overwriteReviewed}
                  onChange={(e) => setOverwriteReviewed(e.target.checked)}
                />
                <span>
                  Sovrascrivi {agPreview.reviewed_submission_names.length}{" "}
                  consegne già revisionate
                </span>
              </label>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setAgPreview(null)}
              >
                Annulla
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => void handleConfirmAntigravityImport()}
              >
                Conferma import
              </button>
            </div>
          </div>
        )}
      </dialog>

      <dialog
        ref={deleteSessionDialogRef}
        className="modal-dialog"
        aria-labelledby="grading-delete-session-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingDeleteSession(null);
        }}
      >
        <div className="stack-md">
          <h2 id="grading-delete-session-title">Elimina sessione</h2>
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
    </section>
  );
}
