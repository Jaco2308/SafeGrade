import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bold,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  ImagePlus,
  List,
  Plus,
  Save,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import { GradingGridPanel } from "../components/GradingGridPanel";
import { CodeEditor } from "../../shared/CodeEditor";
import { RunnableCodeEditor } from "../../shared/RunnableCodeEditor";
import { MarkdownView } from "../../shared/MarkdownView";
import { NumericStepper } from "../../shared/NumericStepper";
import {
  CODE_LANGUAGE_LABELS,
  type CodeLanguage,
  type ExamAssetMeta,
  type ExamDetail,
  type GridImportPreview,
  type QuestionType,
  type RubricCriterion,
  type SaveExamInput,
  type SaveQuestionInput,
} from "../../shared/types";

interface ExamEditorProps {
  initialExam: SaveExamInput;
  onSaved: (saved: ExamDetail) => void;
  onDeleted: (deletedTitle: string) => void;
  onBack: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  registerSaveBeforeLeave?: (fn: (() => Promise<boolean>) | null) => void;
}

type EditorTab = "questions" | "grid";

interface SlotItem {
  question: SaveQuestionInput;
  flatIndex: number;
}

interface QuestionSlot {
  slotIndex: number;
  groupKey: string;
  items: SlotItem[];
}

const SG_ASSET_UUID_RE =
  /sg-asset:\/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;

function extractPromptAssetIds(markdown: string): string[] {
  const ids: string[] = [];
  for (const m of markdown.matchAll(SG_ASSET_UUID_RE)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function removeAssetRefFromMarkdown(markdown: string, assetId: string): string {
  const escaped = assetId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const imgRe = new RegExp(`!\\[[^\\]]*\\]\\(sg-asset://${escaped}\\)\\n?`, "g");
  return markdown.replace(imgRe, "").replace(/\n{3,}/g, "\n\n").trim();
}

function variantLetterForIndex(idx: number): string {
  return String.fromCharCode(65 + (idx % 26));
}

function generateVariantGroupId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `vg_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `vg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function groupQuestionsIntoSlots(questions: SaveQuestionInput[]): QuestionSlot[] {
  const slots: QuestionSlot[] = [];
  const groupToPos = new Map<string, number>();

  questions.forEach((question, flatIndex) => {
    const gid = (question.variant_group_id ?? "").trim();
    if (!gid) {
      slots.push({
        slotIndex: slots.length,
        groupKey: `single-${flatIndex}`,
        items: [{ question, flatIndex }],
      });
    } else {
      const existingPos = groupToPos.get(gid);
      if (existingPos !== undefined) {
        slots[existingPos].items.push({ question, flatIndex });
      } else {
        groupToPos.set(gid, slots.length);
        slots.push({
          slotIndex: slots.length,
          groupKey: gid,
          items: [{ question, flatIndex }],
        });
      }
    }
  });

  return slots;
}

interface QuestionCardEditorProps {
  slot: QuestionSlot;
  activeVariantOffset: number;
  totalSlots: number;
  isOpen: boolean;
  renderPromptCodeAsImage: boolean;
  assetUrls: Record<string, string>;
  examAssets: ExamAssetMeta[];
  uploadingImage: boolean;
  onToggleOpen: () => void;
  onSelectVariant: (offset: number) => void;
  onAddVariant: () => void;
  onRemoveActiveVariant: () => void;
  onUpdate: (patch: Partial<SaveQuestionInput>) => void;
  onChangeType: (nextType: QuestionType) => void;
  onMove: (dir: -1 | 1) => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onUploadImage: (file: File) => Promise<{ asset: ExamAssetMeta; snippet: string } | null>;
}

function createBlankQuestion(qType: QuestionType): SaveQuestionInput {
  if (qType === "closed") {
    return {
      q_type: "closed",
      prompt_md: "",
      options: ["", ""],
      correct_option_indices: [0],
      code_language: null,
      starter_code: null,
      max_points: 2,
      rubric: "",
      rubric_criteria: [],
      reference_solution: "",
    };
  }
  if (qType === "code") {
    return {
      q_type: "code",
      prompt_md: "",
      options: [],
      correct_option_indices: [],
      code_language: "python",
      starter_code: "",
      allow_code_run: true,
      code_setup_script: "",
      sample_stdin: "",
      max_points: 6,
      rubric: "",
      rubric_criteria: [
        {
          id: "crit_1",
          label: "Correttezza e logica",
          max_points: 4,
          description: "Risolve correttamente i casi richiesti",
        },
        {
          id: "crit_2",
          label: "Chiarezza e struttura",
          max_points: 2,
          description: "Codice leggibile, sintassi corretta e casi limite",
        },
      ],
      reference_solution: "",
    };
  }
  return {
    q_type: "open",
    prompt_md: "",
    options: [],
    correct_option_indices: [],
    code_language: null,
    starter_code: null,
    max_points: 4,
    rubric: "",
    rubric_criteria: [
      {
        id: "crit_1",
        label: "Completezza concettuale",
        max_points: 4,
        description: "Espone in modo corretto e pertinente i concetti richiesti",
      },
    ],
    reference_solution: "",
  };
}

function starterTemplateForLanguage(lang: CodeLanguage): string {
  switch (lang) {
    case "python":
      return "def risolvi(dati):\n    # Scrivi qui la tua soluzione\n    pass\n";
    case "c":
      return "#include <stdio.h>\n\nint main(void) {\n    return 0;\n}\n";
    case "c_posix":
      return "#include <stdio.h>\n#include <unistd.h>\n#include <sys/wait.h>\n\nint main(void) {\n    pid_t pid = fork();\n    if (pid == 0) {\n        printf(\"Figlio PID=%d, PPID=%d\\n\", (int)getpid(), (int)getppid());\n        return 0;\n    }\n    wait(NULL);\n    printf(\"Padre PID=%d, figlio=%d\\n\", (int)getpid(), (int)pid);\n    return 0;\n}\n";
    case "cpp":
      return "#include <iostream>\nusing namespace std;\n\nint main() {\n    return 0;\n}\n";
    case "java":
      return "public class Soluzione {\n    public static void main(String[] args) {\n        \n    }\n}\n";
    case "javascript":
      return "function risolvi(dati) {\n    // Scrivi qui la tua soluzione\n}\n";
    case "sql":
      return "SELECT *\nFROM tabella\nWHERE 1 = 1;\n";
    case "php":
      return "<?php\n// Scrivi qui la tua soluzione\n";
    case "html_css":
      return "<!DOCTYPE html>\n<html lang=\"it\">\n<head>\n  <meta charset=\"UTF-8\">\n  <style>\n  </style>\n</head>\n<body>\n</body>\n</html>\n";
  }
}

function QuestionAccordionCard({
  slot,
  activeVariantOffset,
  totalSlots,
  isOpen,
  renderPromptCodeAsImage,
  assetUrls,
  examAssets,
  uploadingImage,
  onToggleOpen,
  onSelectVariant,
  onAddVariant,
  onRemoveActiveVariant,
  onUpdate,
  onChangeType,
  onMove,
  onDuplicate,
  onRemove,
  onUploadImage,
}: QuestionCardEditorProps) {
  const safeOffset = Math.min(activeVariantOffset, Math.max(0, slot.items.length - 1));
  const activeItem = slot.items[safeOffset];
  const question = activeItem.question;
  const index = slot.slotIndex;
  const hasVariants = slot.items.length > 1;

  const [studentPreview, setStudentPreview] = useState(false);
  const [starterOpen, setStarterOpen] = useState(
    Boolean(question.starter_code && question.starter_code.trim().length > 0)
  );
  const [setupOpen, setSetupOpen] = useState(
    Boolean(
      (question.code_setup_script && question.code_setup_script.trim().length > 0) ||
        (question.sample_stdin && question.sample_stdin.trim().length > 0)
    )
  );
  const [criteriaOpen, setCriteriaOpen] = useState(true);
  const [solutionOpen, setSolutionOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);

  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const criteriaSum = question.rubric_criteria.reduce(
    (acc, c) => acc + c.max_points,
    0
  );
  const criteriaMismatch =
    question.q_type !== "closed" &&
    question.rubric_criteria.length > 0 &&
    Math.abs(criteriaSum - question.max_points) > 0.01;

  const typeLabel =
    question.q_type === "closed"
      ? "Chiusa"
      : question.q_type === "open"
        ? "Aperta"
        : CODE_LANGUAGE_LABELS[question.code_language ?? "python"];

  const previewText =
    question.prompt_md
      .replace(/!\[[^\]]*\]\(sg-asset:\/\/[^)]+\)/g, "[Immagine]")
      .replace(/\s+/g, " ")
      .trim() || "Domanda senza traccia";

  const attachedAssetIds = useMemo(
    () => extractPromptAssetIds(question.prompt_md),
    [question.prompt_md]
  );

  function insertPromptSnippet(before: string, after = "", fallback = "testo") {
    const ta = promptTextareaRef.current;
    const current = question.prompt_md;
    if (!ta) {
      onUpdate({ prompt_md: `${current}${before}${fallback}${after}` });
      return;
    }
    const start = ta.selectionStart ?? current.length;
    const end = ta.selectionEnd ?? current.length;
    const selected = current.slice(start, end) || fallback;
    const nextText =
      current.slice(0, start) + before + selected + after + current.slice(end);
    onUpdate({ prompt_md: nextText });
    window.requestAnimationFrame(() => {
      ta.focus();
      const cursorStart = start + before.length;
      ta.setSelectionRange(cursorStart, cursorStart + selected.length);
    });
  }

  async function handleImageFile(file: File | null | undefined) {
    if (!file) return;
    const result = await onUploadImage(file);
    if (!result) return;
    const ta = promptTextareaRef.current;
    const current = question.prompt_md;
    if (!ta) {
      onUpdate({ prompt_md: `${current}${result.snippet}` });
      return;
    }
    const start = ta.selectionStart ?? current.length;
    const end = ta.selectionEnd ?? current.length;
    const nextText = current.slice(0, start) + result.snippet + current.slice(end);
    onUpdate({ prompt_md: nextText });
    window.requestAnimationFrame(() => {
      ta.focus();
      const cursor = start + result.snippet.length;
      ta.setSelectionRange(cursor, cursor);
    });
  }

  if (!isOpen) {
    return (
      <article id={`question-card-${index}`} className="q-card">
        <button
          type="button"
          className="q-card-summary"
          aria-expanded="false"
          onClick={onToggleOpen}
        >
          <div className="q-card-summary-main">
            <ChevronRight size={17} aria-hidden="true" />
            <span className="measured">D{index + 1}</span>
            <span className={`chip ${criteriaMismatch ? "chip--bad" : ""}`}>
              {typeLabel}
            </span>
            {hasVariants && (
              <span className="chip chip--cool measured">
                {slot.items.length} varianti
              </span>
            )}
            <span className="q-card-preview">{previewText}</span>
          </div>
          <span className="measured">{question.max_points} pt</span>
        </button>
      </article>
    );
  }

  return (
    <article
      id={`question-card-${index}`}
      className="q-card q-card--open"
    >
      <div className="q-card-head">
        <div className="row-gap-xs">
          <button
            type="button"
            className="q-card-toggle"
            aria-expanded="true"
            onClick={onToggleOpen}
          >
            <ChevronDown size={18} aria-hidden="true" />
            <h2>Domanda {index + 1}</h2>
          </button>

          <div
            className="tab-strip"
            role="group"
            aria-label={`Tipo domanda ${index + 1}`}
          >
            {(
              [
                { id: "closed", label: "Chiusa" },
                { id: "open", label: "Aperta" },
                { id: "code", label: "Codice" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tab-btn"
                aria-selected={question.q_type === opt.id}
                onClick={() => onChangeType(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="row-gap-xs">
          <NumericStepper
            value={question.max_points}
            min={0.25}
            max={1000}
            step={0.25}
            suffix="pt"
            ariaLabel={`Punti domanda ${index + 1}`}
            onChange={(val) => onUpdate({ max_points: val })}
          />
          <button
            type="button"
            className="btn btn--quiet icon-btn"
            title="Sposta su"
            aria-label={`Sposta domanda ${index + 1} su`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn--quiet icon-btn"
            title="Sposta giù"
            aria-label={`Sposta domanda ${index + 1} giù`}
            disabled={index === totalSlots - 1}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn--quiet icon-btn"
            title="Duplica domanda"
            aria-label={`Duplica domanda ${index + 1}`}
            onClick={onDuplicate}
          >
            <Copy size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn--danger icon-btn"
            title="Elimina domanda"
            aria-label={`Elimina domanda ${index + 1}`}
            onClick={onRemove}
          >
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="variant-tabs-bar">
        <div
          className="variant-tabs-strip"
          role="tablist"
          aria-label={`Varianti domanda ${index + 1}`}
        >
          {slot.items.map((item, vIdx) => {
            const label =
              item.question.variant_label?.trim() ||
              variantLetterForIndex(vIdx);
            return (
              <button
                key={item.flatIndex}
                type="button"
                role="tab"
                className="tab-btn"
                aria-selected={safeOffset === vIdx}
                onClick={() => onSelectVariant(vIdx)}
              >
                Variante {label}
              </button>
            );
          })}
        </div>
        <div className="variant-tabs-actions">
          <button
            type="button"
            className="btn btn--compact"
            onClick={onAddVariant}
          >
            <Plus size={14} aria-hidden="true" />
            Aggiungi variante
          </button>
          <button
            type="button"
            className="btn btn--quiet btn--compact"
            disabled={!hasVariants}
            title={
              hasVariants
                ? "Elimina la variante selezionata"
                : "Serve almeno una variante; per eliminare la domanda usa il cestino in alto"
            }
            onClick={onRemoveActiveVariant}
          >
            <Trash2 size={14} aria-hidden="true" />
            Rimuovi variante
          </button>
        </div>
      </div>

      <div className="q-card-body">
        <div className="stack-sm">
          <div className="row-between">
            <div
              className="md-toolbar"
              role="toolbar"
              aria-label="Formattazione testo"
            >
              <button
                type="button"
                className="btn btn--quiet btn--compact"
                disabled={studentPreview}
                onClick={() => insertPromptSnippet("**", "**", "grassetto")}
              >
                <Bold size={14} aria-hidden="true" />
                Grassetto
              </button>
              <button
                type="button"
                className="btn btn--quiet btn--compact"
                disabled={studentPreview}
                onClick={() => insertPromptSnippet("`", "`", "variabile")}
              >
                <Code2 size={14} aria-hidden="true" />
                Codice inline
              </button>
              <button
                type="button"
                className="btn btn--quiet btn--compact"
                disabled={studentPreview}
                onClick={() =>
                  insertPromptSnippet(
                    `\n\`\`\`${question.code_language ?? "python"}\n`,
                    "\n```\n",
                    "# esempio nella traccia"
                  )
                }
              >
                <Terminal size={14} aria-hidden="true" />
                Blocco codice
              </button>
              <button
                type="button"
                className="btn btn--quiet btn--compact"
                disabled={studentPreview}
                onClick={() => insertPromptSnippet("\n- ", "", "voce elenco")}
              >
                <List size={14} aria-hidden="true" />
                Elenco
              </button>
              <button
                type="button"
                className={`btn btn--quiet btn--compact ${uploadingImage ? "is-loading" : ""}`}
                disabled={studentPreview || uploadingImage}
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus size={14} aria-hidden="true" />
                Immagine
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  void handleImageFile(file);
                }}
              />
            </div>

            <button
              type="button"
              className="btn btn--compact"
              aria-pressed={studentPreview}
              onClick={() => setStudentPreview((prev) => !prev)}
            >
              <Eye size={14} aria-hidden="true" />
              {studentPreview ? "Torna a modifica" : "Anteprima studente"}
            </button>
          </div>

          {studentPreview ? (
            <div className="panel-inset stack-md">
              <div className="row-between">
                <h3>
                  Domanda {index + 1}
                  {hasVariants && question.variant_label
                    ? ` (Variante ${question.variant_label})`
                    : ""}
                </h3>
                <span className="chip measured">{question.max_points} pt</span>
              </div>
              <MarkdownView
                markdown={
                  question.prompt_md || "*(Inserisci il testo della domanda)*"
                }
                resolveAssetUrl={(assetId) => assetUrls[assetId]}
                renderCodeAsImage={Boolean(
                  renderPromptCodeAsImage && question.q_type !== "code"
                )}
              />
              {question.q_type === "closed" && (
                <div className="stack-sm">
                  {question.options.map((opt, optIdx) => (
                    <label key={optIdx} className="checkbox-row">
                      <input
                        type={
                          question.correct_option_indices.length > 1
                            ? "checkbox"
                            : "radio"
                        }
                        disabled
                        checked={false}
                        readOnly
                      />
                      <MarkdownView
                        inline
                        markdown={opt || `Opzione ${optIdx + 1}`}
                        resolveAssetUrl={(assetId) => assetUrls[assetId]}
                      />
                    </label>
                  ))}
                </div>
              )}
              {question.q_type === "open" && (
                <textarea
                  className="textarea"
                  rows={4}
                  readOnly
                  value=""
                  placeholder="Area di risposta dello studente…"
                />
              )}
              {question.q_type === "code" && (
                <RunnableCodeEditor
                  value={question.starter_code ?? ""}
                  language={question.code_language ?? "python"}
                  readOnly
                  minHeight="12rem"
                  allowFullscreen={false}
                  canRun={question.allow_code_run ?? true}
                  surface={{ kind: "admin" }}
                  contextKey={`preview-${index}-${safeOffset}-${question.code_language ?? "python"}`}
                  setupSql={question.code_setup_script ?? ""}
                  sampleStdin={question.sample_stdin ?? ""}
                />
              )}
            </div>
          ) : (
            <div className="field">
              <label
                className="field-label"
                htmlFor={`q-prompt-${index}-${safeOffset}`}
              >
                Traccia della domanda (Markdown e immagini PNG/JPEG/WebP)
              </label>
              <textarea
                ref={promptTextareaRef}
                id={`q-prompt-${index}-${safeOffset}`}
                className="textarea textarea--prompt"
                rows={5}
                placeholder="Scrivi qui la traccia della domanda. Puoi incollare o trascinare immagini PNG/JPEG/WebP oppure usare Blocco codice."
                value={question.prompt_md}
                onChange={(e) => onUpdate({ prompt_md: e.target.value })}
                onPaste={(e) => {
                  const files = e.clipboardData?.files;
                  if (files && files.length > 0) {
                    const imgFile = Array.from(files).find((f) =>
                      f.type.startsWith("image/")
                    );
                    if (imgFile) {
                      e.preventDefault();
                      void handleImageFile(imgFile);
                    }
                  }
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer?.types?.includes("Files")) {
                    e.preventDefault();
                  }
                }}
                onDrop={(e) => {
                  const files = e.dataTransfer?.files;
                  if (files && files.length > 0) {
                    const imgFile = Array.from(files).find((f) =>
                      f.type.startsWith("image/")
                    );
                    if (imgFile) {
                      e.preventDefault();
                      void handleImageFile(imgFile);
                    }
                  }
                }}
              />
              {attachedAssetIds.length > 0 && (
                <div className="asset-thumb-strip" aria-label="Immagini nella traccia">
                  {attachedAssetIds.map((assetId) => {
                    const meta = examAssets.find((a) => a.id === assetId);
                    const dataUrl = assetUrls[assetId];
                    return (
                      <div key={assetId} className="asset-thumb-item">
                        {dataUrl ? (
                          <img
                            src={dataUrl}
                            alt={meta?.filename || "Immagine allegata"}
                            className="asset-thumb-img"
                          />
                        ) : (
                          <span className="asset-thumb-placeholder">IMG</span>
                        )}
                        <span className="asset-thumb-name">
                          {meta?.filename || "Immagine"}
                        </span>
                        <button
                          type="button"
                          className="btn btn--quiet icon-btn"
                          title="Rimuovi immagine dalla traccia"
                          aria-label={`Rimuovi ${meta?.filename || "immagine"} dalla traccia`}
                          onClick={() =>
                            onUpdate({
                              prompt_md: removeAssetRefFromMarkdown(
                                question.prompt_md,
                                assetId
                              ),
                            })
                          }
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {question.q_type === "closed" && (
          <div className="disclosure-section">
            <div className="row-between">
              <div className="row-gap-xs">
                <span className="field-label">Opzioni di risposta</span>
                <span className="chip">
                  {question.correct_option_indices.length > 1
                    ? "Scelta multipla"
                    : "Scelta singola"}
                </span>
              </div>
              <button
                type="button"
                className="btn btn--compact"
                onClick={() =>
                  onUpdate({ options: [...question.options, ""] })
                }
              >
                <Plus size={14} aria-hidden="true" />
                Aggiungi opzione
              </button>
            </div>
            <p className="field-helper">
              Valutazione automatica tutto-o-niente. Spunta la risposta esatta; premi Invio sull’ultima riga per aggiungerne una nuova.
            </p>
            <div className="stack-sm">
              {question.options.map((opt, optIdx) => {
                const checked =
                  question.correct_option_indices.includes(optIdx);
                const letter = String.fromCharCode(65 + (optIdx % 26));
                return (
                  <div key={optIdx} className="option-row">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        aria-label={`Segna opzione ${letter} come corretta`}
                        checked={checked}
                        onChange={(e) => {
                          const nextIndices = e.target.checked
                            ? [...question.correct_option_indices, optIdx]
                            : question.correct_option_indices.filter(
                                (x) => x !== optIdx
                              );
                          onUpdate({ correct_option_indices: nextIndices });
                        }}
                      />
                      <span className="measured">{letter})</span>
                    </label>
                    <input
                      type="text"
                      aria-label={`Testo opzione ${letter}`}
                      className="input"
                      placeholder={`Testo opzione ${letter}…`}
                      value={opt}
                      onChange={(e) => {
                        const nextOpts = question.options.map((o, i) =>
                          i === optIdx ? e.target.value : o
                        );
                        onUpdate({ options: nextOpts });
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.key === "Enter" &&
                          optIdx === question.options.length - 1
                        ) {
                          e.preventDefault();
                          onUpdate({ options: [...question.options, ""] });
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn--quiet icon-btn"
                      aria-label={`Rimuovi opzione ${letter}`}
                      disabled={question.options.length <= 2}
                      onClick={() => {
                        const nextOpts = question.options.filter(
                          (_, i) => i !== optIdx
                        );
                        const nextIdx = question.correct_option_indices
                          .filter((x) => x !== optIdx)
                          .map((x) => (x > optIdx ? x - 1 : x));
                        onUpdate({
                          options: nextOpts,
                          correct_option_indices: nextIdx,
                        });
                      }}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {question.q_type === "code" && (
          <div className="disclosure-section">
            <div className="disclosure-bar">
              <button
                type="button"
                className="disclosure-trigger"
                aria-expanded={starterOpen}
                onClick={() => setStarterOpen((prev) => !prev)}
              >
                {starterOpen ? (
                  <ChevronDown size={15} aria-hidden="true" />
                ) : (
                  <ChevronRight size={15} aria-hidden="true" />
                )}
                <span>
                  Codice iniziale ({CODE_LANGUAGE_LABELS[question.code_language ?? "python"]})
                </span>
                <span className="disclosure-hint">
                  {starterOpen
                    ? "Nascondi"
                    : question.starter_code?.trim()
                      ? "Mostra bozza"
                      : "Facoltativo"}
                </span>
              </button>

              <div className="row-gap-xs">
                <select
                  aria-label={`Linguaggio codice domanda ${index + 1}`}
                  className="select select--compact"
                  value={question.code_language ?? "python"}
                  onChange={(e) =>
                    onUpdate({ code_language: e.target.value as CodeLanguage })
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
                {starterOpen && (
                  <button
                    type="button"
                    className="btn btn--compact"
                    onClick={() =>
                      onUpdate({
                        starter_code: starterTemplateForLanguage(
                          question.code_language ?? "python"
                        ),
                      })
                    }
                  >
                    Inserisci bozza
                  </button>
                )}
              </div>
            </div>

            {starterOpen && (
              <div className="stack-sm">
                <p className="field-helper">
                  Codice precompilato nell’editor dello studente all’avvio della prova. Lascia vuoto per foglio bianco.
                </p>
                <CodeEditor
                  key={`starter-${index}-${question.code_language ?? "python"}`}
                  value={question.starter_code ?? ""}
                  language={question.code_language ?? "python"}
                  onLanguageChange={(nextLang) =>
                    onUpdate({ code_language: nextLang })
                  }
                  minHeight="13rem"
                  placeholder="Codice iniziale facoltativo per lo studente…"
                  ariaLabel={`Codice iniziale domanda ${index + 1}`}
                  onChange={(next) => onUpdate({ starter_code: next })}
                />
              </div>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={question.allow_code_run ?? true}
                onChange={(e) => onUpdate({ allow_code_run: e.target.checked })}
              />
              <span>
                Consenti esecuzione/compilazione in questa domanda (se il linguaggio è attivo nella sessione)
              </span>
            </label>

            {((question.code_language ?? "python") === "sql" ||
              (question.code_language ?? "python") === "php" ||
              (question.code_language ?? "python") === "python" ||
              (question.code_language ?? "python") === "c" ||
              (question.code_language ?? "python") === "c_posix" ||
              (question.code_language ?? "python") === "cpp" ||
              (question.code_language ?? "python") === "java" ||
              (question.code_language ?? "python") === "javascript") && (
              <div className="stack-sm">
                <div className="disclosure-bar">
                  <button
                    type="button"
                    className="disclosure-trigger"
                    aria-expanded={setupOpen}
                    onClick={() => setSetupOpen((prev) => !prev)}
                  >
                    {setupOpen ? (
                      <ChevronDown size={15} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={15} aria-hidden="true" />
                    )}
                    <span>
                      {(question.code_language ?? "python") === "sql" ||
                      (question.code_language ?? "python") === "php"
                        ? "Schema database iniziale (SQL)"
                        : "Dati di test (stdin / SQL)"}
                    </span>
                    <span className="disclosure-hint">
                      {setupOpen
                        ? "Nascondi"
                        : question.code_setup_script?.trim() ||
                            question.sample_stdin?.trim()
                          ? "Compilato"
                          : "Facoltativo"}
                    </span>
                  </button>
                </div>

                {setupOpen && (
                  <div className="stack-md">
                    {((question.code_language ?? "python") === "sql" ||
                      (question.code_language ?? "python") === "php" ||
                      (question.code_language ?? "python") === "python") && (
                      <div className="stack-xs">
                        <span className="field-label">
                          Schema e dati iniziali del database (MySQL / SQLite)
                        </span>
                        <p className="field-helper">
                          Questo script SQL viene precaricato nella sandbox locale dello studente (visibile nella scheda Schema DB) e usato per testare le query.
                        </p>
                        <CodeEditor
                          key={`setup-sql-${index}`}
                          value={question.code_setup_script ?? ""}
                          language="sql"
                          minHeight="9rem"
                          allowFullscreen={false}
                          placeholder="CREATE TABLE studenti (id INT AUTO_INCREMENT PRIMARY KEY, nome VARCHAR(50), voto INT);\nINSERT INTO studenti (nome, voto) VALUES ('Anna', 9);"
                          ariaLabel={`Schema SQL iniziale domanda ${index + 1}`}
                          onChange={(next) =>
                            onUpdate({ code_setup_script: next })
                          }
                        />
                      </div>
                    )}

                    {((question.code_language ?? "python") === "python" ||
                      (question.code_language ?? "python") === "c" ||
                      (question.code_language ?? "python") === "c_posix" ||
                      (question.code_language ?? "python") === "cpp" ||
                      (question.code_language ?? "python") === "java" ||
                      (question.code_language ?? "python") === "javascript") && (
                      <div className="field">
                        <label
                          className="field-label"
                          htmlFor={`sample-stdin-${index}`}
                        >
                          Input di esempio precompilato (stdin)
                        </label>
                        <textarea
                          id={`sample-stdin-${index}`}
                          className="textarea runner-stdin"
                          rows={3}
                          placeholder="Valori di input precompilati nella scheda Input dello studente (facoltativo)…"
                          value={question.sample_stdin ?? ""}
                          onChange={(e) =>
                            onUpdate({ sample_stdin: e.target.value })
                          }
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {question.q_type !== "closed" && (
          <div className="disclosure-section">
            <div className="disclosure-bar">
              <div className="row-gap-xs">
                <button
                  type="button"
                  className="disclosure-trigger"
                  aria-expanded={criteriaOpen}
                  onClick={() => setCriteriaOpen((prev) => !prev)}
                >
                  {criteriaOpen ? (
                    <ChevronDown size={15} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={15} aria-hidden="true" />
                  )}
                  <span>Criteri ({question.rubric_criteria.length})</span>
                </button>
                <span
                  className={`chip measured ${
                    criteriaMismatch ? "chip--bad" : "chip--ok"
                  }`}
                >
                  {criteriaSum.toFixed(2)} / {question.max_points.toFixed(2)} pt
                </span>
                <span className="disclosure-hint">
                  {criteriaOpen ? "Nascondi" : "Mostra"}
                </span>
              </div>

              {criteriaOpen && (
                <div className="row-gap-xs">
                  {criteriaMismatch && (
                    <button
                      type="button"
                      className="btn btn--compact"
                      onClick={() =>
                        onUpdate({
                          max_points: Number(criteriaSum.toFixed(2)),
                        })
                      }
                    >
                      Allinea punteggio
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn--compact"
                    onClick={() => {
                      const nextCrit: RubricCriterion = {
                        id: `crit_${question.rubric_criteria.length + 1}`,
                        label: "",
                        max_points: 1,
                        description: "",
                      };
                      onUpdate({
                        rubric_criteria: [
                          ...question.rubric_criteria,
                          nextCrit,
                        ],
                      });
                    }}
                  >
                    <Plus size={14} aria-hidden="true" />
                    Aggiungi criterio
                  </button>
                </div>
              )}
            </div>

            {criteriaOpen && (
              <div className="criterion-stack">
                {criteriaMismatch && (
                  <p className="field-helper field-helper--error">
                    La somma dei criteri ({criteriaSum.toFixed(2)} pt) differisce dal punteggio della domanda ({question.max_points} pt).
                  </p>
                )}

                {question.rubric_criteria.length === 0 ? (
                  <p className="field-helper">
                    Nessun criterio parziale definito. Usa “Aggiungi criterio” per scomporre il punteggio.
                  </p>
                ) : (
                  question.rubric_criteria.map((crit, critIdx) => (
                    <div key={critIdx} className="criterion-entry">
                      <div className="criterion-entry-top">
                        <input
                          type="text"
                          aria-label={`Titolo criterio ${critIdx + 1}`}
                          placeholder="Titolo criterio (es. Struttura HTML)"
                          className="input"
                          value={crit.label}
                          onChange={(e) => {
                            const next = question.rubric_criteria.map((c, i) =>
                              i === critIdx
                                ? { ...c, label: e.target.value }
                                : c
                            );
                            onUpdate({ rubric_criteria: next });
                          }}
                        />
                        <NumericStepper
                          compact
                          value={crit.max_points}
                          min={0}
                          max={1000}
                          step={0.25}
                          suffix="pt"
                          ariaLabel={`Punti criterio ${critIdx + 1}`}
                          onChange={(val) => {
                            const next = question.rubric_criteria.map((c, i) =>
                              i === critIdx ? { ...c, max_points: val } : c
                            );
                            onUpdate({ rubric_criteria: next });
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn--quiet icon-btn"
                          aria-label={`Elimina criterio ${critIdx + 1}`}
                          onClick={() =>
                            onUpdate({
                              rubric_criteria: question.rubric_criteria.filter(
                                (_, i) => i !== critIdx
                              ),
                            })
                          }
                        >
                          <Trash2 size={15} aria-hidden="true" />
                        </button>
                      </div>

                      <textarea
                        rows={2}
                        aria-label={`Descrizione criterio ${critIdx + 1}`}
                        placeholder="Descrizione chiara e completa di ciò che viene valutato…"
                        className="textarea textarea--compact"
                        value={crit.description}
                        onChange={(e) => {
                          const next = question.rubric_criteria.map((c, i) =>
                            i === critIdx
                              ? { ...c, description: e.target.value }
                              : c
                          );
                          onUpdate({ rubric_criteria: next });
                        }}
                      />
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        <div className="disclosure-section">
          <div className="disclosure-bar">
            <button
              type="button"
              className="disclosure-trigger"
              aria-expanded={solutionOpen}
              onClick={() => setSolutionOpen((prev) => !prev)}
            >
              {solutionOpen ? (
                <ChevronDown size={15} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} aria-hidden="true" />
              )}
              <span>Soluzione di riferimento</span>
              <span className="disclosure-hint">
                {solutionOpen
                  ? "Nascondi"
                  : question.reference_solution.trim()
                    ? "Mostra (compilata)"
                    : "Mostra (vuota)"}
              </span>
            </button>
          </div>

          {solutionOpen &&
            (question.q_type === "code" ? (
              <RunnableCodeEditor
                key={`sol-${index}-${question.code_language ?? "python"}`}
                value={question.reference_solution}
                language={question.code_language ?? "python"}
                onLanguageChange={(nextLang) =>
                  onUpdate({ code_language: nextLang })
                }
                minHeight="13rem"
                placeholder="Scrivi la soluzione di riferimento…"
                ariaLabel={`Soluzione domanda ${index + 1}`}
                canRun
                surface={{ kind: "admin" }}
                contextKey={`sol-${index}-${question.code_language ?? "python"}`}
                setupSql={question.code_setup_script ?? ""}
                sampleStdin={question.sample_stdin ?? ""}
                onChange={(next) => onUpdate({ reference_solution: next })}
              />
            ) : (
              <textarea
                aria-label={`Soluzione domanda ${index + 1}`}
                className="textarea"
                rows={5}
                placeholder="Risposta modello visibile solo al docente e al correttore AI…"
                value={question.reference_solution}
                onChange={(e) =>
                  onUpdate({ reference_solution: e.target.value })
                }
              />
            ))}
        </div>

        {question.q_type !== "closed" && (
          <div className="disclosure-section">
            <div className="disclosure-bar">
              <button
                type="button"
                className="disclosure-trigger"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((prev) => !prev)}
              >
                {notesOpen ? (
                  <ChevronDown size={15} aria-hidden="true" />
                ) : (
                  <ChevronRight size={15} aria-hidden="true" />
                )}
                <span>Note per correzione AI</span>
                <span className="disclosure-hint">
                  {notesOpen
                    ? "Nascondi"
                    : question.rubric.trim()
                      ? "Mostra (compilate)"
                      : "Mostra (opzionali)"}
                </span>
              </button>
            </div>

            {notesOpen && (
              <textarea
                aria-label={`Note correzione AI domanda ${index + 1}`}
                className="textarea textarea--compact"
                rows={3}
                placeholder="Indicazioni su errori gravi, varianti accettabili o priorità di valutazione…"
                value={question.rubric}
                onChange={(e) => onUpdate({ rubric: e.target.value })}
              />
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export function ExamEditor({
  initialExam,
  onSaved,
  onDeleted,
  onBack,
  onDirtyChange,
  registerSaveBeforeLeave,
}: ExamEditorProps) {
  const [draft, setDraft] = useState<SaveExamInput>(initialExam);
  const [savedSnapshot, setSavedSnapshot] = useState<string>(() =>
    JSON.stringify(initialExam)
  );
  const [activeTab, setActiveTab] = useState<EditorTab>("questions");
  const [expandedIndices, setExpandedIndices] = useState<number[]>(() =>
    initialExam.questions.length > 0 ? [0] : []
  );
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [activeVariantBySlot, setActiveVariantBySlot] = useState<
    Record<string, number>
  >({});
  const [metaOpen, setMetaOpen] = useState(!initialExam.id);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  const [examAssets, setExamAssets] = useState<ExamAssetMeta[]>([]);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({});
  const [uploadingImage, setUploadingImage] = useState(false);

  const [saving, setSaving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [statusMsg, setStatusMsg] = useState("");

  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);
  const leaveDialogRef = useRef<HTMLDialogElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const saveRef = useRef<() => Promise<boolean>>(async () => false);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== savedSnapshot,
    [draft, savedSnapshot]
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  useEffect(() => {
    if (!registerSaveBeforeLeave) return;
    registerSaveBeforeLeave(() => saveRef.current());
    return () => registerSaveBeforeLeave(null);
  }, [registerSaveBeforeLeave]);

  useEffect(() => {
    const dlg = leaveDialogRef.current;
    if (!dlg) return;
    if (confirmLeaveOpen && !dlg.open) dlg.showModal();
    else if (!confirmLeaveOpen && dlg.open) dlg.close();
  }, [confirmLeaveOpen]);

  const slots = useMemo(
    () => groupQuestionsIntoSlots(draft.questions),
    [draft.questions]
  );

  useEffect(() => {
    const examId = draft.id;
    if (!examId) {
      setExamAssets([]);
      return;
    }
    let cancelled = false;
    void api
      .listExamAssets(examId)
      .then(async (list) => {
        if (cancelled) return;
        setExamAssets(list);
        const missing = list.filter((a) => !assetUrls[a.id]);
        if (missing.length === 0) return;
        const loaded = await Promise.all(
          missing.map(async (meta) => {
            try {
              const payload = await api.readExamAsset(meta.id);
              return [
                meta.id,
                `data:${payload.mime_type};base64,${payload.data_base64}`,
              ] as const;
            } catch {
              return null;
            }
          })
        );
        if (cancelled) return;
        const patch: Record<string, string> = {};
        for (const item of loaded) {
          if (item) patch[item[0]] = item[1];
        }
        if (Object.keys(patch).length > 0) {
          setAssetUrls((prev) => ({ ...prev, ...patch }));
        }
      })
      .catch(() => {
        // Non-blocking: assets will reload on next save
      });
    return () => {
      cancelled = true;
    };
  }, [draft.id]);

  useEffect(() => {
    const dlg = deleteDialogRef.current;
    if (!dlg) return;
    if (confirmDeleteOpen && !dlg.open) dlg.showModal();
    else if (!confirmDeleteOpen && dlg.open) dlg.close();
  }, [confirmDeleteOpen]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    function onPointer(e: MouseEvent) {
      if (
        exportMenuRef.current &&
        e.target instanceof Node &&
        !exportMenuRef.current.contains(e.target)
      ) {
        setExportMenuOpen(false);
      }
    }
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [exportMenuOpen]);

  function scrollToQuestion(idx: number) {
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`question-card-${idx}`);
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function jumpToQuestion(idx: number) {
    setFocusedIndex(idx);
    setExpandedIndices((prev) =>
      prev.includes(idx) ? prev : [...prev, idx]
    );
    scrollToQuestion(idx);
  }

  function toggleQuestionExpanded(idx: number) {
    setFocusedIndex(idx);
    setExpandedIndices((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx]
    );
  }

  const allExpanded =
    slots.length > 0 && expandedIndices.length >= slots.length;

  function handleToggleAllQuestions() {
    if (allExpanded) {
      setExpandedIndices([]);
    } else {
      setExpandedIndices(slots.map((_, i) => i));
    }
  }

  function updateQuestion(flatIdx: number, patch: Partial<SaveQuestionInput>) {
    setDraft((prev) => {
      const target = prev.questions[flatIdx];
      if (!target) return prev;
      const gid = (target.variant_group_id ?? "").trim();
      const syncMaxPoints = gid.length > 0 && patch.max_points !== undefined;
      return {
        ...prev,
        questions: prev.questions.map((q, i) => {
          if (i === flatIdx) return { ...q, ...patch };
          if (syncMaxPoints && (q.variant_group_id ?? "").trim() === gid) {
            return { ...q, max_points: patch.max_points! };
          }
          return q;
        }),
      };
    });
  }

  function changeQuestionType(flatIdx: number, nextType: QuestionType) {
    const current = draft.questions[flatIdx];
    if (!current || current.q_type === nextType) return;

    if (nextType === "closed") {
      updateQuestion(flatIdx, {
        q_type: "closed",
        options: current.options.length >= 2 ? current.options : ["", ""],
        correct_option_indices:
          current.correct_option_indices.length > 0
            ? current.correct_option_indices
            : [0],
        code_language: null,
        starter_code: null,
        rubric: "",
        rubric_criteria: [],
      });
    } else if (nextType === "code") {
      updateQuestion(flatIdx, {
        q_type: "code",
        options: [],
        correct_option_indices: [],
        code_language: current.code_language ?? "python",
        starter_code: current.starter_code ?? "",
        allow_code_run: current.allow_code_run ?? true,
        code_setup_script: current.code_setup_script ?? "",
        sample_stdin: current.sample_stdin ?? "",
      });
    } else {
      updateQuestion(flatIdx, {
        q_type: "open",
        options: [],
        correct_option_indices: [],
        code_language: null,
        starter_code: null,
      });
    }
  }

  function addQuestion(qType: QuestionType) {
    const q = createBlankQuestion(qType);
    const nextSlotIdx = slots.length;
    setDraft((prev) => ({ ...prev, questions: [...prev.questions, q] }));
    setFocusedIndex(nextSlotIdx);
    setExpandedIndices((prev) => [...prev, nextSlotIdx]);
    scrollToQuestion(nextSlotIdx);
  }

  function addVariantToSlot(slotIdx: number) {
    const slot = slots[slotIdx];
    if (!slot || slot.items.length === 0) return;
    const currentOffset = Math.min(
      activeVariantBySlot[slot.groupKey] ?? 0,
      slot.items.length - 1
    );
    const source = slot.items[currentOffset].question;
    const existingGid = (source.variant_group_id ?? "").trim();
    const gid = existingGid || generateVariantGroupId();
    const nextVariantOffset = slot.items.length;
    const nextLabel = variantLetterForIndex(nextVariantOffset);
    const lastFlatIdx = slot.items[slot.items.length - 1].flatIndex;

    const cloned: SaveQuestionInput = {
      ...source,
      id: null,
      options: [...source.options],
      correct_option_indices: [...source.correct_option_indices],
      rubric_criteria: source.rubric_criteria.map((c) => ({ ...c })),
      variant_group_id: gid,
      variant_label: nextLabel,
    };

    setDraft((prev) => {
      const next = prev.questions.map((q, i) => {
        if (!existingGid && i === slot.items[0].flatIndex) {
          return {
            ...q,
            variant_group_id: gid,
            variant_label: q.variant_label?.trim() || "A",
          };
        }
        return q;
      });
      next.splice(lastFlatIdx + 1, 0, cloned);
      return { ...prev, questions: next };
    });
    setActiveVariantBySlot((prev) => ({ ...prev, [gid]: nextVariantOffset }));
    setExpandedIndices((prev) =>
      prev.includes(slotIdx) ? prev : [...prev, slotIdx]
    );
  }

  function removeActiveVariantFromSlot(slotIdx: number) {
    const slot = slots[slotIdx];
    if (!slot || slot.items.length <= 1) return;
    const currentOffset = Math.min(
      activeVariantBySlot[slot.groupKey] ?? 0,
      slot.items.length - 1
    );
    const removeFlatIdx = slot.items[currentOffset].flatIndex;
    const gid = slot.groupKey;

    setDraft((prev) => {
      const remaining = prev.questions.filter((_, i) => i !== removeFlatIdx);
      const groupIndices: number[] = [];
      remaining.forEach((q, i) => {
        if ((q.variant_group_id ?? "").trim() === gid) {
          groupIndices.push(i);
        }
      });
      if (groupIndices.length === 1) {
        const onlyIdx = groupIndices[0];
        remaining[onlyIdx] = {
          ...remaining[onlyIdx],
          variant_group_id: "",
          variant_label: "",
        };
      } else {
        groupIndices.forEach((gi, order) => {
          remaining[gi] = {
            ...remaining[gi],
            variant_label: variantLetterForIndex(order),
          };
        });
      }
      return { ...prev, questions: remaining };
    });

    setActiveVariantBySlot((prev) => ({
      ...prev,
      [gid]: Math.max(0, currentOffset - 1),
    }));
  }

  function duplicateSlot(slotIdx: number) {
    const slot = slots[slotIdx];
    if (!slot || slot.items.length === 0) return;
    const isMulti = slot.items.length > 1;
    const newGid = isMulti ? generateVariantGroupId() : "";
    const clones: SaveQuestionInput[] = slot.items.map((item, vIdx) => ({
      ...item.question,
      id: null,
      options: [...item.question.options],
      correct_option_indices: [...item.question.correct_option_indices],
      rubric_criteria: item.question.rubric_criteria.map((c) => ({ ...c })),
      variant_group_id: newGid,
      variant_label: isMulti ? variantLetterForIndex(vIdx) : "",
    }));

    const insertAfter = slot.items[slot.items.length - 1].flatIndex + 1;
    const nextSlotIdx = slotIdx + 1;
    setDraft((prev) => {
      const next = [...prev.questions];
      next.splice(insertAfter, 0, ...clones);
      return { ...prev, questions: next };
    });
    setFocusedIndex(nextSlotIdx);
    setExpandedIndices((prev) => [
      ...prev.map((i) => (i >= nextSlotIdx ? i + 1 : i)),
      nextSlotIdx,
    ]);
    scrollToQuestion(nextSlotIdx);
  }

  function removeSlot(slotIdx: number) {
    const slot = slots[slotIdx];
    if (!slot) return;
    const toRemove = new Set(slot.items.map((item) => item.flatIndex));
    setDraft((prev) => ({
      ...prev,
      questions: prev.questions.filter((_, i) => !toRemove.has(i)),
    }));
    setExpandedIndices((prev) =>
      prev
        .filter((i) => i !== slotIdx)
        .map((i) => (i > slotIdx ? i - 1 : i))
    );
    setFocusedIndex((curr) =>
      Math.max(0, Math.min(curr, slots.length - 2))
    );
  }

  function moveSlot(slotIdx: number, dir: -1 | 1) {
    const targetSlotIdx = slotIdx + dir;
    if (targetSlotIdx < 0 || targetSlotIdx >= slots.length) return;
    setDraft((prev) => {
      const currentSlots = groupQuestionsIntoSlots(prev.questions);
      const reordered = [...currentSlots];
      const [moved] = reordered.splice(slotIdx, 1);
      reordered.splice(targetSlotIdx, 0, moved);
      return {
        ...prev,
        questions: reordered.flatMap((s) => s.items.map((it) => it.question)),
      };
    });
    setExpandedIndices((prev) =>
      prev.map((i) =>
        i === slotIdx ? targetSlotIdx : i === targetSlotIdx ? slotIdx : i
      )
    );
    setFocusedIndex(targetSlotIdx);
    scrollToQuestion(targetSlotIdx);
  }

  async function handleUploadImage(
    file: File
  ): Promise<{ asset: ExamAssetMeta; snippet: string } | null> {
    setErrorMsg("");
    const allowedMime = ["image/png", "image/jpeg", "image/webp"];
    if (file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")) {
      setErrorMsg(
        "I file SVG non sono ammessi per sicurezza. Usa PNG, JPEG o WebP."
      );
      return null;
    }
    if (file.type && !allowedMime.includes(file.type)) {
      setErrorMsg(
        "Formato immagine non supportato. Carica un file PNG, JPEG o WebP."
      );
      return null;
    }
    if (file.size > 2 * 1024 * 1024) {
      setErrorMsg("L’immagine supera il limite massimo di 2 MB.");
      return null;
    }

    setUploadingImage(true);
    try {
      let examId = draft.id;
      let autoSavedTitle: string | null = null;
      if (!examId) {
        const normalized: SaveExamInput = {
          ...draft,
          title: draft.title.trim() || "Nuova verifica",
          grading_grid: {
            ...draft.grading_grid,
            pass_threshold_pct: draft.pass_threshold_pct,
            grade_rounding: draft.grade_rounding,
          },
        };
        const saved = await api.saveExam(normalized);
        examId = saved.id;
        autoSavedTitle = saved.title;
        setDraft((prev) => ({
          ...prev,
          id: saved.id,
        }));
        onSaved(saved);
      }

      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string") resolve(reader.result);
          else reject(new Error("Lettura immagine non riuscita."));
        };
        reader.onerror = () => reject(new Error("Lettura immagine non riuscita."));
        reader.readAsDataURL(file);
      });

      const meta = await api.uploadExamAsset(
        examId,
        file.name || "immagine.png",
        dataUrl
      );
      setExamAssets((prev) => [...prev, meta]);
      setAssetUrls((prev) => ({ ...prev, [meta.id]: dataUrl }));
      const altClean = meta.filename.replace(/[\[\]()]/g, "").trim() || "immagine";
      setStatusMsg(
        autoSavedTitle
          ? `Bozza “${autoSavedTitle}” creata per allegare “${meta.filename}”. Ricorda di salvare al termine.`
          : `Immagine “${meta.filename}” allegata alla verifica.`
      );
      return {
        asset: meta,
        snippet: `\n![${altClean}](sg-asset://${meta.id})\n`,
      };
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Caricamento immagine non riuscito."));
      return null;
    } finally {
      setUploadingImage(false);
    }
  }

  function handleApplyImportedGrid(preview: GridImportPreview) {
    setDraft((prev) => {
      const nextGrid = preview.grading_grid ?? prev.grading_grid;
      const nextQuestions = prev.questions.map((q, idx) => {
        const key = String(idx + 1);
        const importedCriteria = preview.question_criteria[key];
        if (!importedCriteria || q.q_type === "closed") {
          return q;
        }
        return { ...q, rubric_criteria: importedCriteria };
      });
      return {
        ...prev,
        pass_threshold_pct: nextGrid.pass_threshold_pct,
        grade_rounding: nextGrid.grade_rounding,
        grading_grid: nextGrid,
        questions: nextQuestions,
      };
    });
  }

  async function handleSave(): Promise<boolean> {
    setSaving(true);
    setErrorMsg("");
    setStatusMsg("");
    try {
      const normalized: SaveExamInput = {
        ...draft,
        grading_grid: {
          ...draft.grading_grid,
          pass_threshold_pct: draft.pass_threshold_pct,
          grade_rounding: draft.grade_rounding,
        },
      };
      const saved = await api.saveExam(normalized);
      const nextDraft: SaveExamInput = {
        id: saved.id,
        title: saved.title,
        subject: saved.subject,
        duration_minutes: saved.duration_minutes,
        pass_threshold_pct: saved.pass_threshold_pct,
        grade_rounding: saved.grade_rounding,
        shuffle_questions: saved.shuffle_questions,
        shuffle_options: saved.shuffle_options,
        lock_sections: saved.lock_sections ?? false,
        render_prompt_code_as_image: saved.render_prompt_code_as_image ?? false,
        grading_grid: saved.grading_grid,
        questions: saved.questions,
      };
      setDraft(nextDraft);
      setSavedSnapshot(JSON.stringify(nextDraft));
      setStatusMsg("Verifica salvata nel database.");
      onSaved(saved);
      return true;
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Salvataggio verifica non riuscito."));
      return false;
    } finally {
      setSaving(false);
    }
  }

  saveRef.current = handleSave;

  function handleRequestBack() {
    if (isDirty) {
      setConfirmLeaveOpen(true);
    } else {
      onBack();
    }
  }

  async function handleExportMarkdown() {
    setExportMenuOpen(false);
    if (!draft.id) {
      setErrorMsg("Salva prima la verifica per poterla esportare.");
      return;
    }
    try {
      const target = await save({
        defaultPath: `${draft.title || "verifica"}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!target) return;
      await api.exportExamMarkdown(draft.id, target);
      setStatusMsg("Verifica e griglia esportate in Markdown.");
    } catch (err) {
      setErrorMsg(
        getErrorMessage(err, "Esportazione Markdown non riuscita.")
      );
    }
  }

  async function handleExportDocx(includeSolutions: boolean) {
    setExportMenuOpen(false);
    if (!draft.id) {
      setErrorMsg("Salva prima la verifica per poterla esportare in Word.");
      return;
    }
    const suffix = includeSolutions ? "docente" : "studente";
    try {
      const target = await save({
        defaultPath: `${draft.title || "verifica"}_${suffix}.docx`,
        filters: [{ name: "Documento Word", extensions: ["docx"] }],
      });
      if (!target) return;
      await api.exportExamDocx(draft.id, includeSolutions, target);
      setStatusMsg(
        includeSolutions
          ? "Copia docente (.docx) con soluzioni esportata."
          : "Copia studente (.docx) esportata."
      );
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Esportazione Word non riuscita."));
    }
  }

  async function handleConfirmDelete() {
    if (!draft.id) return;
    setDeleting(true);
    setErrorMsg("");
    try {
      await api.deleteExam(draft.id);
      setConfirmDeleteOpen(false);
      onDeleted(draft.title || "Verifica");
    } catch (err) {
      setErrorMsg(getErrorMessage(err, "Eliminazione verifica non riuscita."));
      setConfirmDeleteOpen(false);
    } finally {
      setDeleting(false);
    }
  }

  const totalPoints = slots.reduce(
    (acc, slot) => acc + (slot.items[0]?.question.max_points ?? 0),
    0
  );
  const hasAnyVariants = slots.some((s) => s.items.length > 1);

  return (
    <section aria-labelledby="editor-heading" className="exam-doc-shell">
      <div className="editor-header-stack">
        <div className="view-heading-group">
          <div className="row-gap-xs">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={handleRequestBack}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              Verifiche
            </button>
            <h1 id="editor-heading">{draft.title || "Nuova verifica"}</h1>
          </div>
          <div className="row-gap-xs">
            <span className="chip">{draft.subject || "Materia"}</span>
            <span className="chip measured">{draft.duration_minutes} min</span>
            <span className="chip measured">
              {slots.length} domande · {totalPoints.toFixed(2)} pt
            </span>
            {hasAnyVariants && (
              <span className="chip chip--cool">Varianti attive</span>
            )}
            {isDirty && (
              <span className="chip chip--accent">Modifiche non salvate</span>
            )}
            <button
              type="button"
              className="btn btn--quiet btn--compact"
              aria-expanded={metaOpen}
              onClick={() => setMetaOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              Dettagli verifica
              {metaOpen ? (
                <ChevronUp size={14} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        <div className="editor-toolbar-row">
          <div className="tab-strip" role="tablist" aria-label="Sezioni editor">
            <button
              type="button"
              role="tab"
              className="tab-btn"
              aria-selected={activeTab === "questions"}
              onClick={() => setActiveTab("questions")}
            >
              Domande
            </button>
            <button
              type="button"
              role="tab"
              className="tab-btn"
              aria-selected={activeTab === "grid"}
              onClick={() => setActiveTab("grid")}
            >
              Griglia
            </button>
          </div>

          <div className="editor-toolbar-actions">
            {activeTab === "questions" && slots.length > 0 && (
              <button
                type="button"
                className="btn"
                onClick={handleToggleAllQuestions}
              >
                {allExpanded ? "Comprimi tutte" : "Espandi tutte"}
              </button>
            )}

            {draft.id && (
              <div ref={exportMenuRef} className="popover-menu">
                <button
                  type="button"
                  className="btn"
                  aria-expanded={exportMenuOpen}
                  onClick={() => setExportMenuOpen((prev) => !prev)}
                >
                  <Download size={16} aria-hidden="true" />
                  Esporta
                </button>
                {exportMenuOpen && (
                  <div className="popover-panel" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="popover-item"
                      onClick={() => void handleExportDocx(false)}
                    >
                      <FileText size={15} aria-hidden="true" />
                      Word (.docx) studente
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="popover-item"
                      onClick={() => void handleExportDocx(true)}
                    >
                      <FileText size={15} aria-hidden="true" />
                      Word (.docx) docente
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="popover-item"
                      onClick={() => void handleExportMarkdown()}
                    >
                      <Download size={15} aria-hidden="true" />
                      Markdown (.md)
                    </button>
                  </div>
                )}
              </div>
            )}

            {draft.id && (
              <button
                type="button"
                className="btn btn--danger"
                disabled={saving || deleting}
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2 size={16} aria-hidden="true" />
                Elimina
              </button>
            )}

            <button
              type="button"
              className={`btn btn--primary ${saving ? "is-loading" : ""}`}
              disabled={saving || deleting}
              onClick={() => void handleSave()}
            >
              <Save size={16} aria-hidden="true" />
              Salva verifica
            </button>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="state-panel state-panel--error" role="alert">
          <p>{errorMsg}</p>
        </div>
      )}
      {statusMsg && (
        <div className="chip chip--ok" role="status">
          {statusMsg}
        </div>
      )}

      {metaOpen && (
        <div className="panel-surface stack-md">
          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="exam-title">
                Titolo verifica
              </label>
              <input
                id="exam-title"
                type="text"
                className="input"
                value={draft.title}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, title: e.target.value }))
                }
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="exam-subject">
                Materia
              </label>
              <input
                id="exam-subject"
                type="text"
                className="input"
                value={draft.subject}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, subject: e.target.value }))
                }
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="exam-duration">
                Durata (minuti)
              </label>
              <NumericStepper
                id="exam-duration"
                integer
                min={5}
                max={600}
                step={5}
                suffix="min"
                value={draft.duration_minutes}
                ariaLabel="Durata verifica in minuti"
                onChange={(val) =>
                  setDraft((prev) => ({ ...prev, duration_minutes: val }))
                }
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="exam-threshold">
                Sufficienza (%) e arrotondamento
              </label>
              <div className="input-action-row">
                <NumericStepper
                  id="exam-threshold"
                  integer
                  min={1}
                  max={99}
                  step={5}
                  suffix="%"
                  value={draft.pass_threshold_pct}
                  ariaLabel="Soglia sufficienza percentuale"
                  onChange={(pct) =>
                    setDraft((prev) => ({
                      ...prev,
                      pass_threshold_pct: pct,
                      grading_grid: {
                        ...prev.grading_grid,
                        pass_threshold_pct: pct,
                      },
                    }))
                  }
                />
                <select
                  aria-label="Arrotondamento voto"
                  className="select measured"
                  value={draft.grade_rounding}
                  onChange={(e) => {
                    const step = Number(e.target.value) || 0.25;
                    setDraft((prev) => ({
                      ...prev,
                      grade_rounding: step,
                      grading_grid: {
                        ...prev.grading_grid,
                        grade_rounding: step,
                      },
                    }));
                  }}
                >
                  <option value={0.25}>0.25</option>
                  <option value={0.5}>0.50</option>
                  <option value={0.1}>0.10</option>
                </select>
              </div>
            </div>
          </div>

          <div className="checkbox-group">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={draft.shuffle_questions}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    shuffle_questions: e.target.checked,
                  }))
                }
              />
              Mescola ordine domande
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={draft.shuffle_options}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    shuffle_options: e.target.checked,
                  }))
                }
              />
              Mescola opzioni risposte chiuse
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={Boolean(draft.lock_sections)}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    lock_sections: e.target.checked,
                  }))
                }
              />
              Dividi e blocca teoria prima del codice (opzionale)
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={Boolean(draft.render_prompt_code_as_image)}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    render_prompt_code_as_image: e.target.checked,
                  }))
                }
              />
              Mostra codice nei testi come immagine
            </label>
          </div>
          {draft.lock_sections && (
            <p className="field-helper">
              Se la verifica contiene sia domande di teoria sia codice, gli studenti svolgeranno prima tutta la teoria e, una volta sbloccato il codice, non potranno più modificare la teoria.
            </p>
          )}
          {draft.render_prompt_code_as_image && (
            <p className="field-helper">
              I blocchi di codice nelle tracce di domande chiuse e aperte vengono disegnati su Canvas non selezionabile lato studente.
            </p>
          )}
        </div>
      )}

      {activeTab === "grid" && (
        <GradingGridPanel
          grid={draft.grading_grid}
          onChange={(nextGrid) =>
            setDraft((prev) => ({
              ...prev,
              pass_threshold_pct: nextGrid.pass_threshold_pct,
              grade_rounding: nextGrid.grade_rounding,
              grading_grid: nextGrid,
            }))
          }
          onApplyImportedGrid={handleApplyImportedGrid}
        />
      )}

      {activeTab === "questions" && (
        <div className="stack-lg">
          {slots.length > 0 && (
            <div className="exam-ribbon-dock">
              <div className="exam-ribbon" aria-label="Navigazione rapida domande">
                <div className="jump-pills">
                  {slots.map((slot, slotIdx) => {
                    const isOpen = expandedIndices.includes(slotIdx);
                    const warn = slot.items.some(({ question: q }) => {
                      const sum = q.rubric_criteria.reduce(
                        (acc, c) => acc + c.max_points,
                        0
                      );
                      return (
                        q.q_type !== "closed" &&
                        q.rubric_criteria.length > 0 &&
                        Math.abs(sum - q.max_points) > 0.01
                      );
                    });
                    return (
                      <button
                        key={slot.groupKey}
                        type="button"
                        className={`jump-pill ${
                          slotIdx === focusedIndex && isOpen
                            ? "jump-pill--active"
                            : ""
                        } ${warn ? "jump-pill--warn" : ""}`}
                        aria-current={slotIdx === focusedIndex ? "true" : undefined}
                        onClick={() => jumpToQuestion(slotIdx)}
                      >
                        {slot.items.length > 1
                          ? `D${slotIdx + 1} · ${slot.items.length}v`
                          : `D${slotIdx + 1}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {slots.length === 0 ? (
            <div className="state-panel">
              <h2>Nessuna domanda nella verifica</h2>
              <p>
                Aggiungi una domanda chiusa, aperta o di codice per iniziare a comporre la prova.
              </p>
              <div className="row-gap-xs">
                <button
                  type="button"
                  className="btn"
                  onClick={() => addQuestion("closed")}
                >
                  <Plus size={15} aria-hidden="true" />
                  Domanda chiusa
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => addQuestion("open")}
                >
                  <Plus size={15} aria-hidden="true" />
                  Domanda aperta
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => addQuestion("code")}
                >
                  <Plus size={15} aria-hidden="true" />
                  Domanda codice
                </button>
              </div>
            </div>
          ) : (
            <div className="q-list">
              {slots.map((slot) => {
                const activeOffset = Math.min(
                  activeVariantBySlot[slot.groupKey] ?? 0,
                  slot.items.length - 1
                );
                const activeFlatIdx = slot.items[activeOffset].flatIndex;
                return (
                  <QuestionAccordionCard
                    key={slot.groupKey}
                    slot={slot}
                    activeVariantOffset={activeOffset}
                    totalSlots={slots.length}
                    isOpen={expandedIndices.includes(slot.slotIndex)}
                    renderPromptCodeAsImage={Boolean(
                      draft.render_prompt_code_as_image
                    )}
                    assetUrls={assetUrls}
                    examAssets={examAssets}
                    uploadingImage={uploadingImage}
                    onToggleOpen={() => toggleQuestionExpanded(slot.slotIndex)}
                    onSelectVariant={(nextOffset) =>
                      setActiveVariantBySlot((prev) => ({
                        ...prev,
                        [slot.groupKey]: nextOffset,
                      }))
                    }
                    onAddVariant={() => addVariantToSlot(slot.slotIndex)}
                    onRemoveActiveVariant={() =>
                      removeActiveVariantFromSlot(slot.slotIndex)
                    }
                    onUpdate={(patch) => updateQuestion(activeFlatIdx, patch)}
                    onChangeType={(nextType) =>
                      changeQuestionType(activeFlatIdx, nextType)
                    }
                    onMove={(dir) => moveSlot(slot.slotIndex, dir)}
                    onDuplicate={() => duplicateSlot(slot.slotIndex)}
                    onRemove={() => removeSlot(slot.slotIndex)}
                    onUploadImage={handleUploadImage}
                  />
                );
              })}
            </div>
          )}

          {draft.questions.length > 0 && (
            <div className="add-question-footer">
              <button
                type="button"
                className="btn"
                onClick={() => addQuestion("closed")}
              >
                <Plus size={15} aria-hidden="true" />
                Aggiungi chiusa
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => addQuestion("open")}
              >
                <Plus size={15} aria-hidden="true" />
                Aggiungi aperta
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => addQuestion("code")}
              >
                <Plus size={15} aria-hidden="true" />
                Aggiungi codice
              </button>
            </div>
          )}
        </div>
      )}

      <dialog
        ref={deleteDialogRef}
        className="modal-dialog"
        aria-labelledby="editor-delete-exam-title"
        onCancel={(e) => {
          e.preventDefault();
          setConfirmDeleteOpen(false);
        }}
      >
        <div className="stack-md">
          <h2 id="editor-delete-exam-title">Elimina verifica</h2>
          <p>
            Vuoi eliminare la verifica “{draft.title || "Nuova verifica"}”? Le sessioni già svolte mantengono lo snapshot storico.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              disabled={deleting}
              onClick={() => setConfirmDeleteOpen(false)}
            >
              Annulla
            </button>
            <button
              type="button"
              className={`btn btn--danger ${deleting ? "is-loading" : ""}`}
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              Elimina verifica
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={leaveDialogRef}
        className="modal-dialog"
        aria-labelledby="editor-unsaved-title"
        onCancel={(e) => {
          e.preventDefault();
          setConfirmLeaveOpen(false);
        }}
      >
        <div className="stack-md">
          <h2 id="editor-unsaved-title">Modifiche non salvate</h2>
          <p>
            Hai apportato modifiche alla verifica “{draft.title || "Nuova verifica"}” non ancora salvate. Vuoi salvarle prima di tornare all’elenco?
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => setConfirmLeaveOpen(false)}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={saving}
              onClick={() => {
                setConfirmLeaveOpen(false);
                onDirtyChange?.(false);
                onBack();
              }}
            >
              Scarta modifiche
            </button>
            <button
              type="button"
              className={`btn btn--primary ${saving ? "is-loading" : ""}`}
              disabled={saving}
              onClick={async () => {
                const ok = await handleSave();
                if (ok) {
                  setConfirmLeaveOpen(false);
                  onBack();
                } else {
                  setConfirmLeaveOpen(false);
                }
              }}
            >
              Salva ed esci
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
