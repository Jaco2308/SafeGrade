import { useCallback, useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Bot,
  Copy,
  Download,
  FileText,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import { ExamEditor } from "./ExamEditor";
import { GenerateExamModal } from "./GenerateExamModal";
import { ImportModal } from "./ImportModal";
import {
  createDefaultGradingGrid,
  type ExamDetail,
  type ExamSummary,
  type SaveExamInput,
} from "../../shared/types";

type LoadState = "loading" | "ready" | "error";

function newBlankExam(): SaveExamInput {
  return {
    title: "Nuova verifica",
    subject: "Informatica",
    duration_minutes: 60,
    pass_threshold_pct: 60,
    grade_rounding: 0.25,
    shuffle_questions: false,
    shuffle_options: false,
    lock_sections: false,
    render_prompt_code_as_image: false,
    grading_grid: createDefaultGradingGrid(),
    questions: [],
  };
}

function detailToSaveInput(detail: ExamDetail): SaveExamInput {
  return {
    id: detail.id,
    title: detail.title,
    subject: detail.subject,
    duration_minutes: detail.duration_minutes,
    pass_threshold_pct: detail.pass_threshold_pct,
    grade_rounding: detail.grade_rounding,
    shuffle_questions: detail.shuffle_questions,
    shuffle_options: detail.shuffle_options,
    lock_sections: detail.lock_sections ?? false,
    render_prompt_code_as_image: detail.render_prompt_code_as_image ?? false,
    grading_grid: detail.grading_grid,
    questions: detail.questions,
  };
}

interface ExamsViewProps {
  onOpenSettings?: () => void;
  onEditorDirtyChange?: (dirty: boolean) => void;
  registerEditorSaveHandler?: (fn: (() => Promise<boolean>) | null) => void;
}

export function ExamsView({
  onOpenSettings,
  onEditorDirtyChange,
  registerEditorSaveHandler,
}: ExamsViewProps = {}) {
  const [exams, setExams] = useState<ExamSummary[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [editingExam, setEditingExam] = useState<SaveExamInput | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ExamSummary | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);

  const load = useCallback(async () => {
    setLoadState("loading");
    setErrorMessage("");
    try {
      const rows = await api.listExams();
      setExams(rows);
      setLoadState("ready");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile leggere le verifiche dal database.")
      );
      setLoadState("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (pendingDelete && !dialog.open) {
      dialog.showModal();
    } else if (!pendingDelete && dialog.open) {
      dialog.close();
    }
  }, [pendingDelete]);

  async function handleOpenExam(examId: string) {
    try {
      const detail = await api.getExam(examId);
      setEditingExam(detailToSaveInput(detail));
      setStatusNote("");
    } catch (err) {
      setErrorMessage(getErrorMessage(err, "Impossibile aprire la verifica."));
    }
  }

  async function handleDuplicate(examId: string) {
    try {
      const duplicated = await api.duplicateExam(examId);
      setStatusNote(`Creata copia “${duplicated.title}”.`);
      await load();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Duplicazione verifica non riuscita.")
      );
    }
  }

  async function handleExportMarkdown(exam: ExamSummary) {
    try {
      const target = await save({
        defaultPath: `${exam.title}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!target) return;
      await api.exportExamMarkdown(exam.id, target);
      setStatusNote(`Esportato file Markdown per “${exam.title}”.`);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Esportazione Markdown non riuscita.")
      );
    }
  }

  async function handleExportDocx(exam: ExamSummary) {
    try {
      const target = await save({
        defaultPath: `${exam.title}.docx`,
        filters: [{ name: "Documento Word", extensions: ["docx"] }],
      });
      if (!target) return;
      await api.exportExamDocx(exam.id, true, target);
      setStatusNote(`Esportato file Word (.docx) per “${exam.title}”.`);
    } catch (err) {
      setErrorMessage(getErrorMessage(err, "Esportazione Word non riuscita."));
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    const deletedTitle = pendingDelete.title;
    setErrorMessage("");
    try {
      await api.deleteExam(pendingDelete.id);
      setExams((prev) => prev.filter((item) => item.id !== pendingDelete.id));
      setStatusNote(`Verifica “${deletedTitle}” eliminata.`);
      setPendingDelete(null);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Eliminazione verifica non riuscita.")
      );
      setPendingDelete(null);
    }
  }

  if (editingExam) {
    return (
      <ExamEditor
        initialExam={editingExam}
        onDirtyChange={onEditorDirtyChange}
        registerSaveBeforeLeave={registerEditorSaveHandler}
        onSaved={() => {
          void load();
        }}
        onDeleted={(deletedTitle) => {
          onEditorDirtyChange?.(false);
          setEditingExam(null);
          setStatusNote(`Verifica “${deletedTitle}” eliminata.`);
          void load();
        }}
        onBack={() => {
          onEditorDirtyChange?.(false);
          setEditingExam(null);
          void load();
        }}
      />
    );
  }

  return (
    <section aria-labelledby="exams-heading" className="stack-lg">
      <div className="view-header">
        <div className="view-heading-group">
          <h1 id="exams-heading">Verifiche</h1>
          <p className="view-subtitle">
            Crea verifiche dal materiale del libro con AI, importa file Word/PDF/Markdown o componi manualmente.
          </p>
        </div>
        <div className="view-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void load()}
            disabled={loadState === "loading"}
          >
            <RefreshCw size={16} aria-hidden="true" />
            Aggiorna
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setImportOpen(true)}
          >
            <Upload size={16} aria-hidden="true" />
            Importa documento
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setGenerateOpen(true)}
          >
            <Bot size={16} aria-hidden="true" />
            Genera con AI
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => setEditingExam(newBlankExam())}
          >
            <Plus size={16} aria-hidden="true" />
            Nuova verifica
          </button>
        </div>
      </div>

      {statusNote && (
        <div className="chip chip--ok" role="status">
          {statusNote}
        </div>
      )}

      {loadState === "ready" && errorMessage && (
        <div className="state-panel state-panel--error" role="alert">
          <p>{errorMessage}</p>
        </div>
      )}

      {loadState === "loading" && (
        <div
          className="skeleton-stack"
          aria-busy="true"
          aria-label="Caricamento verifiche"
        >
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      )}

      {loadState === "error" && (
        <div className="state-panel state-panel--error" role="alert">
          <h2>Impossibile caricare le verifiche</h2>
          <p>{errorMessage}</p>
          <button type="button" className="btn" onClick={() => void load()}>
            Riprova
          </button>
        </div>
      )}

      {loadState === "ready" && exams.length === 0 && (
        <div className="state-panel">
          <h2>Nessuna verifica salvata</h2>
          <p>
            Genera una prova partendo da un capitolo del libro con l’AI, importa un file Word/PDF/Markdown oppure creala manualmente.
          </p>
          <div className="row-gap-xs">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => setGenerateOpen(true)}
            >
              <Bot size={16} aria-hidden="true" />
              Genera con AI
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setImportOpen(true)}
            >
              Importa documento
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setEditingExam(newBlankExam())}
            >
              Crea manualmente
            </button>
          </div>
        </div>
      )}

      {loadState === "ready" && exams.length > 0 && (
        <div className="table-wrap">
          <table className="ledger-table">
            <thead>
              <tr>
                <th scope="col">Titolo</th>
                <th scope="col">Materia</th>
                <th scope="col" className="num">
                  Durata (min)
                </th>
                <th scope="col" className="num">
                  Domande
                </th>
                <th scope="col" className="num">
                  Punteggio massimo
                </th>
                <th scope="col" className="num actions-col">
                  Azioni
                </th>
              </tr>
            </thead>
            <tbody>
              {exams.map((exam) => (
                <tr key={exam.id}>
                  <td>{exam.title}</td>
                  <td>{exam.subject || "Non indicata"}</td>
                  <td className="num measured">{exam.duration_minutes}</td>
                  <td className="num measured">{exam.question_count}</td>
                  <td className="num measured">
                    {exam.total_points.toFixed(2)}
                  </td>
                  <td className="num actions-col">
                    <div className="table-actions">
                      <button
                        type="button"
                        className="btn btn--quiet btn--compact"
                        onClick={() => void handleOpenExam(exam.id)}
                      >
                        Apri
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet icon-btn btn--compact"
                        title="Duplica verifica"
                        aria-label={`Duplica verifica ${exam.title}`}
                        onClick={() => void handleDuplicate(exam.id)}
                      >
                        <Copy size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet icon-btn btn--compact"
                        title="Esporta Word (.docx)"
                        aria-label={`Esporta Word ${exam.title}`}
                        onClick={() => void handleExportDocx(exam)}
                      >
                        <FileText size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet icon-btn btn--compact"
                        title="Esporta Markdown (.md)"
                        aria-label={`Esporta Markdown ${exam.title}`}
                        onClick={() => void handleExportMarkdown(exam)}
                      >
                        <Download size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn btn--danger btn--compact"
                        aria-label={`Elimina verifica ${exam.title}`}
                        onClick={() => setPendingDelete(exam)}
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
      )}

      <ImportModal
        isOpen={importOpen}
        onClose={() => setImportOpen(false)}
        onOpenSettings={onOpenSettings}
        onImported={(saved) => {
          setImportOpen(false);
          setEditingExam(detailToSaveInput(saved));
          void load();
        }}
      />

      <GenerateExamModal
        isOpen={generateOpen}
        onClose={() => setGenerateOpen(false)}
        onOpenSettings={onOpenSettings}
        onGenerated={(saved) => {
          setGenerateOpen(false);
          setEditingExam(detailToSaveInput(saved));
          void load();
        }}
      />

      <dialog
        ref={deleteDialogRef}
        className="modal-dialog"
        aria-labelledby="delete-exam-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingDelete(null);
        }}
      >
        <div className="stack-md">
          <h2 id="delete-exam-title">Elimina verifica</h2>
          <p>
            {pendingDelete
              ? `Vuoi eliminare la verifica “${pendingDelete.title}”? Le sessioni già svolte mantengono lo snapshot storico.`
              : ""}
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              onClick={() => setPendingDelete(null)}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void handleConfirmDelete()}
            >
              Elimina verifica
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
