import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import {
  AiProviderPicker,
  pickInitialProvider,
} from "../components/AiProviderPicker";
import { NumericStepper } from "../../shared/NumericStepper";
import {
  pathBasename,
  type AiAuthorProgressEvent,
  type AiImportProfile,
  type AiProviderStatusItem,
  type ExamDetail,
  type ExamImportPreview,
  type QuestionType,
} from "../../shared/types";

interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImported: (saved: ExamDetail) => void;
  onOpenSettings?: () => void;
}

export function ImportModal({
  isOpen,
  onClose,
  onImported,
  onOpenSettings,
}: ImportModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [rawMarkdown, setRawMarkdown] = useState("");
  const [examFilePath, setExamFilePath] = useState("");
  const [gridFilePath, setGridFilePath] = useState("");
  const [useAi, setUseAi] = useState(false);
  const [providers, setProviders] = useState<AiProviderStatusItem[]>([]);
  const [aiProvider, setAiProvider] = useState<string>("auto");
  const [selectedModel, setSelectedModel] = useState<string>("");

  const [prefsOpen, setPrefsOpen] = useState(false);
  const [profile, setProfile] = useState<AiImportProfile>({
    custom_rules: "",
    bold_means_correct: true,
    prefer_ai_fallback: true,
    example_exam_ids: [],
  });
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [preview, setPreview] = useState<ExamImportPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [streamProgress, setStreamProgress] =
    useState<AiAuthorProgressEvent | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [promptCopied, setPromptCopied] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<AiAuthorProgressEvent>("ai-author-progress", (ev) => {
      if (!disposed) setStreamProgress(ev.payload);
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
  }, [isOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
      void bootstrapModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  async function bootstrapModal() {
    try {
      const [loadedProfile, loadedProviders, settings] = await Promise.all([
        api.getAiImportProfile(),
        api.listAiProvidersStatus(),
        api.getSettings(),
      ]);
      setProfile(loadedProfile);
      setProviders(loadedProviders);
      const initial = pickInitialProvider(loadedProviders, settings.ai_provider);
      setAiProvider(initial.providerId);
      setSelectedModel(initial.model);
    } catch {
      // Non-fatal
    }
  }

  async function runPreview(params: {
    filePath?: string;
    markdown?: string;
    gridPath?: string;
    aiMode?: boolean;
  }) {
    const activeAi = params.aiMode ?? useAi;
    setLoading(true);
    setErrorMsg("");
    try {
      const res = await api.previewExamImport({
        filePath: params.filePath || undefined,
        rawMarkdown: params.markdown || undefined,
        gridFilePath: params.gridPath || undefined,
        useAi: activeAi,
        aiProvider: activeAi ? aiProvider : undefined,
        modelOverride:
          activeAi && aiProvider !== "auto"
            ? selectedModel.trim() || undefined
            : undefined,
      });
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setErrorMsg(getErrorMessage(err, "Impossibile analizzare il documento."));
    } finally {
      setLoading(false);
      setStreamProgress(null);
    }
  }

  async function handlePickExamFile() {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Verifica Word, Markdown o PDF",
            extensions: ["docx", "md", "pdf", "txt"],
          },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      setExamFilePath(selected);
      const isPdf = selected.toLowerCase().endsWith(".pdf");
      const nextAi = isPdf ? true : useAi;
      if (isPdf) setUseAi(true);
      await runPreview({
        filePath: selected,
        markdown: rawMarkdown,
        gridPath: gridFilePath,
        aiMode: nextAi,
      });
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Selezione file annullata."));
    }
  }

  async function handlePickGridFile() {
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Griglia Word o Markdown", extensions: ["docx", "md"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      setGridFilePath(selected);
      if (examFilePath || rawMarkdown.trim()) {
        await runPreview({
          filePath: examFilePath,
          markdown: rawMarkdown,
          gridPath: selected,
        });
      }
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Selezione file griglia annullata."));
    }
  }

  async function handleSavePrefs() {
    setSavingPrefs(true);
    try {
      const saved = await api.saveAiImportProfile(profile);
      setProfile(saved);
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Salvataggio preferenze non riuscito."));
    } finally {
      setSavingPrefs(false);
    }
  }

  async function handleCopyPrompt() {
    try {
      const prompt = await api.getAiPromptTemplate();
      await navigator.clipboard.writeText(prompt);
      setPromptCopied(true);
      window.setTimeout(() => setPromptCopied(false), 3000);
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Copia negli appunti non riuscita."));
    }
  }

  function updatePreviewQuestion(
    idx: number,
    patch: { q_type?: QuestionType; max_points?: number }
  ) {
    setPreview((prev) => {
      if (!prev) return null;
      const target = prev.exam.questions[idx];
      const gid = (target?.variant_group_id ?? "").trim();
      const syncPoints = gid.length > 0 && patch.max_points !== undefined;
      return {
        ...prev,
        exam: {
          ...prev.exam,
          questions: prev.exam.questions.map((q, i) => {
            if (i === idx) return { ...q, ...patch };
            if (syncPoints && (q.variant_group_id ?? "").trim() === gid) {
              return { ...q, max_points: patch.max_points! };
            }
            return q;
          }),
        },
      };
    });
  }

  function removePreviewQuestion(idx: number) {
    setPreview((prev) => {
      if (!prev) return null;
      const target = prev.exam.questions[idx];
      const gid = (target?.variant_group_id ?? "").trim();
      const remaining = prev.exam.questions.filter((_, i) => i !== idx);
      if (gid) {
        const siblings = remaining.reduce<number[]>((acc, q, i) => {
          if ((q.variant_group_id ?? "").trim() === gid) acc.push(i);
          return acc;
        }, []);
        if (siblings.length === 1) {
          remaining[siblings[0]] = {
            ...remaining[siblings[0]],
            variant_group_id: "",
            variant_label: "",
          };
        } else {
          siblings.forEach((si, order) => {
            remaining[si] = {
              ...remaining[si],
              variant_label: String.fromCharCode(65 + (order % 26)),
            };
          });
        }
      }
      return {
        ...prev,
        exam: {
          ...prev.exam,
          questions: remaining,
        },
      };
    });
  }

  async function handleSaveImported() {
    if (!preview) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const saved = await api.saveExam(preview.exam);
      setPreview(null);
      setRawMarkdown("");
      setExamFilePath("");
      setGridFilePath("");
      onImported(saved);
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Salvataggio verifica non riuscito."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog modal-dialog--wide"
      aria-labelledby="import-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!loading) onClose();
      }}
    >
      <div className="stack-md">
        <div className="row-between">
          <div>
            <h2 id="import-modal-title">Importa verifica (.docx / .md / .pdf)</h2>
            <p className="view-subtitle">
              Lettore nativo Word, PDF e Markdown con parser tollerante e interpretazione AI opzionale.
            </p>
          </div>
          <button
            type="button"
            className="btn btn--compact"
            onClick={() => void handleCopyPrompt()}
          >
            <Copy size={14} aria-hidden="true" />
            {promptCopied ? "Prompt copiato" : "Copia Prompt AI"}
          </button>
        </div>

        <div className="row-between">
          <div className="row-gap-xs">
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={() => void handlePickExamFile()}
            >
              <Upload size={16} aria-hidden="true" />
              Scegli file verifica
            </button>
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={() => void handlePickGridFile()}
            >
              <FileText size={16} aria-hidden="true" />
              Allega file griglia
            </button>
          </div>

          <div className="row-gap-xs">
            <div className="tab-strip" role="group" aria-label="Motore analisi">
              <button
                type="button"
                className="tab-btn"
                aria-selected={!useAi}
                onClick={() => setUseAi(false)}
              >
                Parser rapido
              </button>
              <button
                type="button"
                className="tab-btn"
                aria-selected={useAi}
                onClick={() => setUseAi(true)}
              >
                Interpreta con AI
              </button>
            </div>
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              aria-expanded={prefsOpen}
              onClick={() => setPrefsOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              Regole
              {prefsOpen ? (
                <ChevronUp size={14} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {useAi && (
          <AiProviderPicker
            providers={providers}
            providerId={aiProvider}
            model={selectedModel}
            disabled={loading}
            idPrefix="import-ai"
            onChangeProvider={(id, suggested) => {
              setAiProvider(id);
              setSelectedModel(suggested);
            }}
            onChangeModel={setSelectedModel}
            onOpenSettings={
              onOpenSettings
                ? () => {
                    onClose();
                    onOpenSettings();
                  }
                : undefined
            }
          />
        )}

        {prefsOpen && (
          <div className="panel-inset stack-sm">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={profile.bold_means_correct}
                onChange={(e) =>
                  setProfile((prev) => ({
                    ...prev,
                    bold_means_correct: e.target.checked,
                  }))
                }
              />
              Nei miei file Word/Markdown le opzioni in grassetto sono risposte corrette
            </label>
            <div className="field">
              <label className="field-label" htmlFor="import-custom-rules">
                Regole personali di riconoscimento (usate da safegrade-docente)
              </label>
              <textarea
                id="import-custom-rules"
                className="textarea"
                rows={2}
                placeholder="Esempio: Le domande iniziano con Esercizio N; i punti sono sempre tra parentesi tonde."
                value={profile.custom_rules}
                onChange={(e) =>
                  setProfile((prev) => ({
                    ...prev,
                    custom_rules: e.target.value,
                  }))
                }
              />
            </div>
            <div className="row-gap-xs">
              <button
                type="button"
                className={`btn btn--compact ${savingPrefs ? "is-loading" : ""}`}
                disabled={savingPrefs}
                onClick={() => void handleSavePrefs()}
              >
                Salva preferenze
              </button>
            </div>
          </div>
        )}

        {(examFilePath || gridFilePath) && (
          <div className="panel-inset stack-sm">
            {examFilePath && (
              <p className="field-helper">
                File verifica: {pathBasename(examFilePath)}
              </p>
            )}
            {gridFilePath && (
              <p className="field-helper">
                File griglia: {pathBasename(gridFilePath)}
              </p>
            )}
          </div>
        )}

        <div className="field">
          <label className="field-label" htmlFor="import-md-textarea">
            Oppure incolla direttamente il testo o Markdown della verifica
          </label>
          <textarea
            id="import-md-textarea"
            className="textarea"
            rows={4}
            placeholder="Incolla qui qualsiasi verifica (anche generata da un’AI o copiata da Word)…"
            value={rawMarkdown}
            onChange={(e) => setRawMarkdown(e.target.value)}
          />
        </div>

        <div className="row-gap-xs">
          <button
            type="button"
            className={`btn btn--primary ${loading ? "is-loading" : ""}`}
            disabled={loading || (!examFilePath && !rawMarkdown.trim())}
            onClick={() =>
              void runPreview({
                filePath: examFilePath,
                markdown: rawMarkdown,
                gridPath: gridFilePath,
              })
            }
          >
            {useAi && <Bot size={16} aria-hidden="true" />}
            {loading ? "Analisi in corso…" : "Analizza documento"}
          </button>
          {loading && useAi && (
            <>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void api.cancelAiAuthoring()}
              >
                <Square size={14} aria-hidden="true" />
                Annulla
              </button>
              <span className="field-helper measured" role="status">
                {streamProgress && streamProgress.tokens > 0
                  ? streamProgress.tokens_per_sec &&
                    streamProgress.tokens_per_sec > 0
                    ? `${streamProgress.tokens} token · ${streamProgress.tokens_per_sec.toFixed(1)} tok/s`
                    : `${streamProgress.tokens} token elaborati…`
                  : "Caricamento modello…"}
              </span>
            </>
          )}
        </div>

        {errorMsg && (
          <div className="state-panel state-panel--error" role="alert">
            <p>{errorMsg}</p>
            {!useAi && (examFilePath || rawMarkdown.trim()) && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setUseAi(true);
                  void runPreview({
                    filePath: examFilePath,
                    markdown: rawMarkdown,
                    gridPath: gridFilePath,
                    aiMode: true,
                  });
                }}
              >
                <Bot size={15} aria-hidden="true" />
                Riprova con AI
              </button>
            )}
          </div>
        )}

        {preview && (
          <div className="stack-sm">
            <div className="row-between">
              <div className="row-gap-xs">
                <h3>{preview.exam.title}</h3>
                {preview.used_ai && (
                  <span className="chip chip--cool">Interpretata con AI</span>
                )}
              </div>
              <span className="measured">
                {preview.exam.questions.length} domande ·{" "}
                {preview.exam.duration_minutes} min
              </span>
            </div>

            {preview.warnings.length > 0 && (
              <div className="panel-inset stack-sm">
                <span className="chip chip--accent">
                  {preview.warnings.length} avvisi rilevati
                </span>
                <ul className="warning-list">
                  {preview.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="import-split">
              <div className="panel-inset stack-sm">
                <span className="field-label">Testo estratto dal documento</span>
                <pre className="source-preview-pre">
                  {(preview.extracted_source || rawMarkdown).slice(0, 8000)}
                </pre>
              </div>

              <div className="table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Tipo</th>
                      <th scope="col">Testo</th>
                      <th scope="col" className="num">
                        Punti
                      </th>
                      <th scope="col" className="num">
                        Azioni
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.exam.questions.map((q, idx) => {
                      const vLabel = (q.variant_label ?? "").trim();
                      const rowBadge = vLabel ? `${idx + 1} (${vLabel})` : `${idx + 1}`;
                      return (
                      <tr key={idx}>
                        <td className="measured">{rowBadge}</td>
                        <td>
                          <select
                            aria-label={`Tipo domanda ${rowBadge}`}
                            className="select select--compact"
                            value={q.q_type}
                            onChange={(e) =>
                              updatePreviewQuestion(idx, {
                                q_type: e.target.value as QuestionType,
                              })
                            }
                          >
                            <option value="closed">Chiusa</option>
                            <option value="open">Aperta</option>
                            <option value="code">Codice</option>
                          </select>
                        </td>
                        <td>{q.prompt_md.slice(0, 68)}</td>
                        <td className="num">
                          <NumericStepper
                            compact
                            value={q.max_points}
                            min={0.25}
                            max={100}
                            step={0.25}
                            ariaLabel={`Punti domanda ${rowBadge}`}
                            onChange={(next) =>
                              updatePreviewQuestion(idx, { max_points: next })
                            }
                          />
                        </td>
                        <td className="num">
                          <button
                            type="button"
                            className="btn btn--quiet icon-btn"
                            aria-label={`Elimina domanda ${rowBadge}`}
                            onClick={() => removePreviewQuestion(idx)}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={loading || saving}
            onClick={onClose}
          >
            Chiudi
          </button>
          <button
            type="button"
            className={`btn btn--primary ${saving ? "is-loading" : ""}`}
            disabled={!preview || preview.exam.questions.length === 0 || saving}
            onClick={() => void handleSaveImported()}
          >
            Importa e modifica
          </button>
        </div>
      </div>
    </dialog>
  );
}
