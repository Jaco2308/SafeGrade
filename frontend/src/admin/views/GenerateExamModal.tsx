import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { Bot, ChevronDown, ChevronUp, FileUp, Square, Trash2 } from "lucide-react";
import { api, getErrorMessage } from "../api";
import {
  AiProviderPicker,
  pickInitialProvider,
} from "../components/AiProviderPicker";
import { NumericStepper } from "../../shared/NumericStepper";
import {
  CODE_LANGUAGE_LABELS,
  pathBasename,
  type AiAuthorProgressEvent,
  type AiProviderStatusItem,
  type CodeLanguage,
  type ExamDetail,
  type ExamImportPreview,
  type QuestionType,
} from "../../shared/types";

interface GenerateExamModalProps {
  isOpen: boolean;
  onClose: () => void;
  onGenerated: (saved: ExamDetail) => void;
  onOpenSettings?: () => void;
}

export function GenerateExamModal({
  isOpen,
  onClose,
  onGenerated,
  onOpenSettings,
}: GenerateExamModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [sourceFiles, setSourceFiles] = useState<string[]>([]);
  const [contextPrompt, setContextPrompt] = useState("");
  const [pastedMaterial, setPastedMaterial] = useState("");
  const [subject, setSubject] = useState("Informatica");
  const [durationMinutes, setDurationMinutes] = useState(60);
  const [closedCount, setClosedCount] = useState(3);
  const [openCount, setOpenCount] = useState(2);
  const [codeCount, setCodeCount] = useState(1);
  const [variantsPerQuestion, setVariantsPerQuestion] = useState(1);
  const [codeLanguage, setCodeLanguage] = useState<CodeLanguage>("python");
  const [difficulty, setDifficulty] = useState<
    "base" | "intermedio" | "avanzato"
  >("intermedio");
  const [includeSolutions, setIncludeSolutions] = useState(true);
  const [includeRubricCriteria, setIncludeRubricCriteria] = useState(true);
  const [pastedOpen, setPastedOpen] = useState(false);

  const [providers, setProviders] = useState<AiProviderStatusItem[]>([]);
  const [aiProvider, setAiProvider] = useState<string>("auto");
  const [selectedModel, setSelectedModel] = useState<string>("");

  const [generating, setGenerating] = useState(false);
  const [streamProgress, setStreamProgress] =
    useState<AiAuthorProgressEvent | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [preview, setPreview] = useState<ExamImportPreview | null>(null);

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
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (isOpen && !dlg.open) {
      dlg.showModal();
      void loadModels();
    } else if (!isOpen && dlg.open) {
      dlg.close();
    }
  }, [isOpen]);

  async function loadModels() {
    try {
      const [settings, loadedProviders] = await Promise.all([
        api.getSettings(),
        api.listAiProvidersStatus(),
      ]);
      setProviders(loadedProviders);
      const initial = pickInitialProvider(loadedProviders, settings.ai_provider);
      setAiProvider(initial.providerId);
      setSelectedModel(initial.model);
    } catch {
      // Keep defaults
    }
  }

  async function handleAddFiles() {
    try {
      const picked = await open({
        multiple: true,
        filters: [
          {
            name: "Materiale libro o appunti",
            extensions: ["pdf", "docx", "md", "txt"],
          },
        ],
      });
      if (!picked) return;
      const incoming = Array.isArray(picked) ? picked : [picked];
      setSourceFiles((prev) => Array.from(new Set([...prev, ...incoming])));
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Selezione file annullata."));
    }
  }

  async function handleGenerate() {
    setGenerating(true);
    setStreamProgress(null);
    setErrorMsg("");
    setPreview(null);
    try {
      const result = await api.generateExamWithAi({
        context_prompt: contextPrompt,
        source_file_paths: sourceFiles,
        pasted_material: pastedMaterial.trim() ? pastedMaterial : null,
        subject,
        duration_minutes: durationMinutes,
        closed_count: closedCount,
        open_count: openCount,
        code_count: codeCount,
        variants_per_question: variantsPerQuestion,
        code_language: codeCount > 0 ? codeLanguage : null,
        difficulty,
        include_solutions: includeSolutions,
        include_rubric_criteria: includeRubricCriteria,
        model_override:
          aiProvider === "auto" ? null : selectedModel.trim() || null,
        provider: aiProvider,
      });
      setPreview(result);
    } catch (err) {
      setErrorMsg(
        getErrorMessage(
          err,
          "Generazione non riuscita. Verifica il motore AI selezionato in Impostazioni."
        )
      );
    } finally {
      setGenerating(false);
      setStreamProgress(null);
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

  async function handleSaveAndOpen() {
    if (!preview) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const saved = await api.saveExam(preview.exam);
      setPreview(null);
      setSourceFiles([]);
      setContextPrompt("");
      setPastedMaterial("");
      onGenerated(saved);
    } catch (err) {
      setErrorMsg(
        getErrorMessage(err, "Salvataggio verifica generata non riuscito.")
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog modal-dialog--wide"
      aria-labelledby="gen-exam-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!generating) onClose();
      }}
    >
      <div className="stack-md">
        <div>
          <h2 id="gen-exam-title">Genera verifica con AI</h2>
          <p className="view-subtitle">
            Allega materiale del libro (.pdf, .docx, .md, .txt) o scrivi un breve contesto per generare una prova pronta.
          </p>
        </div>

        <AiProviderPicker
          providers={providers}
          providerId={aiProvider}
          model={selectedModel}
          disabled={generating}
          idPrefix="gen-ai"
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

        <div className="stack-sm">
          <div className="row-between">
            <span className="field-label">Materiale del libro (.pdf, .docx, .md, .txt)</span>
            <button
              type="button"
              className="btn btn--compact"
              disabled={generating}
              onClick={() => void handleAddFiles()}
            >
              <FileUp size={15} aria-hidden="true" />
              Allega file libro
            </button>
          </div>

          {sourceFiles.length > 0 && (
            <div className="panel-inset stack-sm">
              {sourceFiles.map((file) => {
                const name = pathBasename(file);
                return (
                  <div key={file} className="row-between">
                    <span className="field-helper">{name}</span>
                    <button
                      type="button"
                      className="btn btn--quiet icon-btn"
                      aria-label={`Rimuovi ${name}`}
                      onClick={() =>
                        setSourceFiles((prev) => prev.filter((f) => f !== file))
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="field">
          <label className="field-label" htmlFor="gen-context">
            Contesto e indicazioni didattiche
          </label>
          <textarea
            id="gen-context"
            className="textarea"
            rows={3}
            placeholder="Esempio: Verifica per la 4ª Informatica su SQL JOIN, GROUP BY e normalizzazione. Domande pratiche con difficoltà graduale."
            value={contextPrompt}
            onChange={(e) => setContextPrompt(e.target.value)}
          />
        </div>

        <div className="disclosure-section">
          <div className="disclosure-bar">
            <div className="row-gap-xs">
              <button
                type="button"
                className="disclosure-trigger"
                aria-expanded={pastedOpen}
                onClick={() => setPastedOpen((prev) => !prev)}
              >
                {pastedOpen ? (
                  <ChevronUp size={16} aria-hidden="true" />
                ) : (
                  <ChevronDown size={16} aria-hidden="true" />
                )}
                <span>Testo incollato</span>
              </button>
              <span className="disclosure-hint">
                {pastedOpen
                  ? "Nascondi"
                  : pastedMaterial.trim()
                    ? "Presente"
                    : "Mostra (opzionale)"}
              </span>
            </div>
          </div>
          {pastedOpen && (
            <textarea
              id="gen-pasted"
              aria-label="Appunti o testo del libro incollato"
              className="textarea"
              rows={4}
              placeholder="Incolla qui eventuali paragrafi del libro o dispense…"
              value={pastedMaterial}
              onChange={(e) => setPastedMaterial(e.target.value)}
            />
          )}
        </div>

        <div className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor="gen-subject">
              Materia
            </label>
            <input
              id="gen-subject"
              type="text"
              className="input"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="gen-duration">
              Durata e livello
            </label>
            <div className="input-action-row">
              <NumericStepper
                id="gen-duration"
                integer
                value={durationMinutes}
                min={5}
                max={600}
                step={5}
                suffix="min"
                ariaLabel="Durata in minuti"
                onChange={setDurationMinutes}
              />
              <select
                aria-label="Difficoltà verifica"
                className="select"
                value={difficulty}
                onChange={(e) =>
                  setDifficulty(
                    e.target.value as "base" | "intermedio" | "avanzato"
                  )
                }
              >
                <option value="base">Base</option>
                <option value="intermedio">Intermedio</option>
                <option value="avanzato">Avanzato</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="gen-lang">
              Linguaggio codice
            </label>
            <select
              id="gen-lang"
              className="select"
              disabled={codeCount === 0}
              value={codeLanguage}
              onChange={(e) =>
                setCodeLanguage(e.target.value as CodeLanguage)
              }
            >
              {(Object.keys(CODE_LANGUAGE_LABELS) as CodeLanguage[]).map(
                (lang) => (
                  <option key={lang} value={lang}>
                    {CODE_LANGUAGE_LABELS[lang]}
                  </option>
                )
              )}
            </select>
          </div>
        </div>

        <div className="field">
          <span className="field-label">
            Composizione domande (
            {closedCount + openCount + codeCount} domande
            {variantsPerQuestion > 1
              ? ` × ${variantsPerQuestion} varianti = ${(closedCount + openCount + codeCount) * variantsPerQuestion} tracce`
              : " totali"}
            )
          </span>
          <div className="stepper-quad">
            <div className="field">
              <label className="field-helper" htmlFor="gen-closed-count">
                Chiuse
              </label>
              <NumericStepper
                id="gen-closed-count"
                integer
                value={closedCount}
                min={0}
                max={50}
                step={1}
                ariaLabel="Domande chiuse"
                onChange={setClosedCount}
              />
            </div>
            <div className="field">
              <label className="field-helper" htmlFor="gen-open-count">
                Aperte
              </label>
              <NumericStepper
                id="gen-open-count"
                integer
                value={openCount}
                min={0}
                max={50}
                step={1}
                ariaLabel="Domande aperte"
                onChange={setOpenCount}
              />
            </div>
            <div className="field">
              <label className="field-helper" htmlFor="gen-code-count">
                Codice
              </label>
              <NumericStepper
                id="gen-code-count"
                integer
                value={codeCount}
                min={0}
                max={50}
                step={1}
                ariaLabel="Domande di codice"
                onChange={setCodeCount}
              />
            </div>
            <div className="field">
              <label className="field-helper" htmlFor="gen-variants-count">
                Varianti / domanda
              </label>
              <NumericStepper
                id="gen-variants-count"
                integer
                value={variantsPerQuestion}
                min={1}
                max={5}
                step={1}
                ariaLabel="Varianti equivalenti per ogni domanda"
                onChange={setVariantsPerQuestion}
              />
            </div>
          </div>
          {variantsPerQuestion > 1 && (
            <span className="field-helper">
              Ogni domanda verrà generata in {variantsPerQuestion} versioni equivalenti (A–
              {String.fromCharCode(64 + variantsPerQuestion)}) con criteri parziali e soluzioni dedicati per ciascuna variante.
            </span>
          )}
        </div>

        <div className="checkbox-group">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={includeRubricCriteria}
              onChange={(e) => setIncludeRubricCriteria(e.target.checked)}
            />
            Genera criteri parziali di griglia
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={includeSolutions}
              onChange={(e) => setIncludeSolutions(e.target.checked)}
            />
            Genera soluzioni di riferimento
          </label>
        </div>

        <div className="row-gap-xs">
          <button
            type="button"
            className={`btn btn--primary ${generating ? "is-loading" : ""}`}
            disabled={
              generating ||
              (sourceFiles.length === 0 &&
                !contextPrompt.trim() &&
                !pastedMaterial.trim())
            }
            onClick={() => void handleGenerate()}
          >
            <Bot size={16} aria-hidden="true" />
            {generating ? "Generazione in corso…" : "Genera bozza"}
          </button>
          {generating && (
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
                    : `${streamProgress.tokens} token generati…`
                  : "Elaborazione in corso…"}
              </span>
            </>
          )}
        </div>

        {errorMsg && (
          <div className="state-panel state-panel--error" role="alert">
            <p>{errorMsg}</p>
          </div>
        )}

        {preview && (() => {
          const slotNumbers: number[] = [];
          const groupToSlotNum = new Map<string, number>();
          let nextSlot = 1;
          for (const q of preview.exam.questions) {
            const gid = (q.variant_group_id ?? "").trim();
            if (gid) {
              const existing = groupToSlotNum.get(gid);
              if (existing !== undefined) {
                slotNumbers.push(existing);
              } else {
                groupToSlotNum.set(gid, nextSlot);
                slotNumbers.push(nextSlot);
                nextSlot += 1;
              }
            } else {
              slotNumbers.push(nextSlot);
              nextSlot += 1;
            }
          }
          const totalSlots = nextSlot - 1;
          const hasMultiVariants = preview.exam.questions.length > totalSlots;
          const nClosed = preview.exam.questions.filter(
            (q) => q.q_type === "closed"
          ).length;
          const nOpen = preview.exam.questions.filter(
            (q) => q.q_type === "open"
          ).length;
          const nCode = preview.exam.questions.filter(
            (q) => q.q_type === "code"
          ).length;
          return (
          <div className="panel-inset stack-sm">
            <div className="row-between">
              <h3>{preview.exam.title}</h3>
              <span className="measured">
                {hasMultiVariants
                  ? `${totalSlots} domande · ${preview.exam.questions.length} varianti (${nClosed} chiuse, ${nOpen} aperte, ${nCode} codice)`
                  : `${preview.exam.questions.length} domande · ${nClosed} chiuse, ${nOpen} aperte, ${nCode} codice`}
              </span>
            </div>

            {preview.warnings.length > 0 && (
              <ul className="warning-list">
                {preview.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}

            <div className="table-wrap">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Tipo</th>
                    <th scope="col">Traccia e criteri</th>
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
                    const slotNum = slotNumbers[idx];
                    const vLabel = (q.variant_label ?? "").trim();
                    const rowBadge = vLabel ? `D${slotNum} ${vLabel}` : `D${slotNum}`;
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
                      <td>
                        <div className="stack-xs">
                          <span>{q.prompt_md.slice(0, 90)}</span>
                          {q.q_type !== "closed" && q.rubric_criteria.length > 0 && (
                            <span className="field-helper measured">
                              {q.rubric_criteria.length}{" "}
                              {q.rubric_criteria.length === 1 ? "criterio" : "criteri"} di griglia
                            </span>
                          )}
                        </div>
                      </td>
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
                          aria-label={`Rimuovi domanda ${rowBadge}`}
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
          );
        })()}

        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={generating || saving}
            onClick={onClose}
          >
            Chiudi
          </button>
          <button
            type="button"
            className={`btn btn--primary ${saving ? "is-loading" : ""}`}
            disabled={!preview || preview.exam.questions.length === 0 || saving}
            onClick={() => void handleSaveAndOpen()}
          >
            Apri nell’editor
          </button>
        </div>
      </div>
    </dialog>
  );
}
