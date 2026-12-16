import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Plus, Printer, RefreshCw, Trash2, Upload, UserPlus } from "lucide-react";
import { api, getErrorMessage } from "../api";
import type { ClassRecord, StudentRecord } from "../../shared/types";

type LoadState = "loading" | "ready" | "error";

export function ClassesView() {
  const [classes, setClasses] = useState<ClassRecord[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [students, setStudents] = useState<StudentRecord[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [studentsLoading, setStudentsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [statusNote, setStatusNote] = useState("");

  const [showClassForm, setShowClassForm] = useState(false);
  const [className, setClassName] = useState("");
  const [academicYear, setAcademicYear] = useState("2026/2027");
  const [classFormError, setClassFormError] = useState("");
  const [submittingClass, setSubmittingClass] = useState(false);

  const [showStudentForm, setShowStudentForm] = useState(false);
  const [lastName, setLastName] = useState("");
  const [firstName, setFirstName] = useState("");
  const [studentFormError, setStudentFormError] = useState("");
  const [submittingStudent, setSubmittingStudent] = useState(false);

  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);

  const [pendingDelete, setPendingDelete] = useState<ClassRecord | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const loadStudents = useCallback(async (classId: string) => {
    setStudentsLoading(true);
    try {
      const list = await api.listStudents(classId);
      setStudents(list);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile caricare gli studenti.")
      );
    } finally {
      setStudentsLoading(false);
    }
  }, []);

  const loadClasses = useCallback(async () => {
    setLoadState("loading");
    setErrorMessage("");
    try {
      const rows = await api.listClasses();
      setClasses(rows);
      setLoadState("ready");
      setSelectedClassId((prev) => {
        if (prev && rows.some((c) => c.id === prev)) return prev;
        return rows[0]?.id ?? null;
      });
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Impossibile leggere le classi dal database.")
      );
      setLoadState("error");
    }
  }, []);

  useEffect(() => {
    void loadClasses();
  }, [loadClasses]);

  useEffect(() => {
    if (selectedClassId) {
      void loadStudents(selectedClassId);
    } else {
      setStudents([]);
    }
  }, [selectedClassId, loadStudents]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pendingDelete && !dialog.open) {
      dialog.showModal();
    } else if (!pendingDelete && dialog.open) {
      dialog.close();
    }
  }, [pendingDelete]);

  const selectedClass = classes.find((c) => c.id === selectedClassId) ?? null;

  async function handleCreateClass(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = className.trim();
    if (!trimmed) {
      setClassFormError("Inserisci il nome della classe, ad esempio 3A Informatica.");
      return;
    }
    setSubmittingClass(true);
    setClassFormError("");
    try {
      const created = await api.createClass(trimmed, academicYear.trim());
      setClasses((prev) => [...prev, created]);
      setSelectedClassId(created.id);
      setClassName("");
      setShowClassForm(false);
    } catch (err) {
      setClassFormError(
        getErrorMessage(err, "Salvataggio classe non riuscito.")
      );
    } finally {
      setSubmittingClass(false);
    }
  }

  async function handleConfirmDeleteClass() {
    if (!pendingDelete) return;
    const deletedId = pendingDelete.id;
    try {
      await api.deleteClass(deletedId);
      const next = classes.filter((item) => item.id !== deletedId);
      setClasses(next);
      if (selectedClassId === deletedId) {
        setSelectedClassId(next[0]?.id ?? null);
      }
      setPendingDelete(null);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Eliminazione classe non riuscita.")
      );
      setPendingDelete(null);
    }
  }

  async function handleCreateStudent(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedClassId) return;
    if (!lastName.trim() || !firstName.trim()) {
      setStudentFormError("Inserisci sia il cognome sia il nome dello studente.");
      return;
    }
    setSubmittingStudent(true);
    setStudentFormError("");
    try {
      await api.createStudent(selectedClassId, lastName, firstName);
      setLastName("");
      setFirstName("");
      setShowStudentForm(false);
      await loadStudents(selectedClassId);
      await loadClasses();
    } catch (err) {
      setStudentFormError(
        getErrorMessage(err, "Inserimento studente non riuscito.")
      );
    } finally {
      setSubmittingStudent(false);
    }
  }

  async function handleImportPaste(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedClassId) return;
    if (!importText.trim()) {
      setImportError("Incolla almeno una riga nel formato Cognome, Nome.");
      return;
    }
    setImporting(true);
    setImportError("");
    try {
      const imported = await api.importStudents({
        classId: selectedClassId,
        rawText: importText,
      });
      setImportText("");
      setShowImport(false);
      setStatusNote(`Importati ${imported.length} studenti con PIN a 4 cifre.`);
      await loadStudents(selectedClassId);
      await loadClasses();
    } catch (err) {
      setImportError(
        getErrorMessage(err, "Importazione elenco non riuscita.")
      );
    } finally {
      setImporting(false);
    }
  }

  async function handleImportFromFile() {
    if (!selectedClassId) return;
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Elenchi CSV o testo", extensions: ["csv", "txt"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      setImporting(true);
      setImportError("");
      const imported = await api.importStudents({
        classId: selectedClassId,
        filePath: selected,
      });
      setShowImport(false);
      setStatusNote(`Importati ${imported.length} studenti dal file selezionato.`);
      await loadStudents(selectedClassId);
      await loadClasses();
    } catch (err) {
      setImportError(
        getErrorMessage(err, "Lettura file CSV non riuscita.")
      );
    } finally {
      setImporting(false);
    }
  }

  async function handleRegenerateStudentPin(studentId: string) {
    try {
      const updated = await api.regenerateStudentPin(studentId);
      setStudents((prev) =>
        prev.map((item) => (item.id === studentId ? updated : item))
      );
      setStatusNote(`Nuovo PIN generato per ${updated.last_name} ${updated.first_name}.`);
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Rigenerazione PIN non riuscita.")
      );
    }
  }

  async function handleRegenerateAllPins() {
    if (!selectedClassId) return;
    try {
      const updated = await api.regenerateClassPins(selectedClassId);
      setStudents(updated);
      setStatusNote("Rigenerati tutti i PIN della classe.");
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Rigenerazione PIN classe non riuscita.")
      );
    }
  }

  async function handleDeleteStudent(studentId: string) {
    if (!selectedClassId) return;
    try {
      await api.deleteStudent(studentId);
      setStudents((prev) => prev.filter((item) => item.id !== studentId));
      await loadClasses();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Rimozione studente non riuscita.")
      );
    }
  }

  return (
    <section aria-labelledby="classes-heading" className="stack-lg">
      <div className="view-header no-print">
        <div className="view-heading-group">
          <h1 id="classes-heading">Classi</h1>
          <p className="view-subtitle">
            Archivio classi, importazione studenti da CSV o testo e PIN di accesso a quattro cifre.
          </p>
        </div>
        <div className="view-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void loadClasses()}
            disabled={loadState === "loading"}
          >
            <RefreshCw size={16} aria-hidden="true" />
            Aggiorna
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setShowClassForm((prev) => !prev);
              setClassFormError("");
            }}
          >
            <Plus size={16} aria-hidden="true" />
            Nuova classe
          </button>
        </div>
      </div>

      {showClassForm && (
        <form
          className="panel-surface stack-md no-print"
          onSubmit={(e) => void handleCreateClass(e)}
        >
          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="class-name-input">
                Nome classe
              </label>
              <input
                id="class-name-input"
                name="class_name"
                type="text"
                className="input"
                placeholder="3A Informatica"
                value={className}
                onChange={(e) => setClassName(e.target.value)}
                aria-invalid={Boolean(classFormError)}
                aria-describedby="class-name-helper"
              />
              <span
                id="class-name-helper"
                className={
                  classFormError ? "field-helper field-helper--error" : "field-helper"
                }
              >
                {classFormError || "Usa la sigla della sezione usata all’appello."}
              </span>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="class-year-input">
                Anno scolastico
              </label>
              <input
                id="class-year-input"
                name="academic_year"
                type="text"
                className="input"
                placeholder="2026/2027"
                value={academicYear}
                onChange={(e) => setAcademicYear(e.target.value)}
              />
              <span className="field-helper">Opzionale</span>
            </div>
          </div>

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => setShowClassForm(false)}
            >
              Annulla
            </button>
            <button
              type="submit"
              className={`btn btn--primary ${submittingClass ? "is-loading" : ""}`}
              disabled={submittingClass}
            >
              Salva classe
            </button>
          </div>
        </form>
      )}

      {loadState === "loading" && (
        <div className="skeleton-stack" aria-busy="true" aria-label="Caricamento classi">
          <div className="skeleton-line skeleton-line--short" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      )}

      {loadState === "error" && (
        <div className="state-panel state-panel--error" role="alert">
          <h2>Impossibile caricare le classi</h2>
          <p>{errorMessage}</p>
          <button type="button" className="btn" onClick={() => void loadClasses()}>
            Riprova
          </button>
        </div>
      )}

      {loadState === "ready" && classes.length === 0 && (
        <div className="state-panel">
          <h2>Nessuna classe registrata</h2>
          <p>
            Aggiungi una classe per importare l’elenco studenti e generare i PIN di accesso in Safe Exam Browser.
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => setShowClassForm(true)}
          >
            Crea la prima classe
          </button>
        </div>
      )}

      {loadState === "ready" && classes.length > 0 && (
        <div className="master-detail">
          <div className="stack-sm no-print">
            <div className="list-panel" role="list" aria-label="Elenco classi">
              {classes.map((cls) => (
                <button
                  key={cls.id}
                  type="button"
                  role="listitem"
                  className="list-item"
                  aria-current={selectedClassId === cls.id ? "true" : undefined}
                  onClick={() => {
                    setSelectedClassId(cls.id);
                    setStatusNote("");
                  }}
                >
                  <span>
                    {cls.name}
                    {cls.academic_year ? ` (${cls.academic_year})` : ""}
                  </span>
                  <span className="measured">{cls.student_count}</span>
                </button>
              ))}
            </div>
            {selectedClass && (
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => setPendingDelete(selectedClass)}
              >
                <Trash2 size={16} aria-hidden="true" />
                Elimina classe
              </button>
            )}
          </div>

          {selectedClass && (
            <div className="stack-md">
              <div className="row-between">
                <div className="view-heading-group">
                  <h2>
                    {selectedClass.name}
                    {selectedClass.academic_year
                      ? ` (${selectedClass.academic_year})`
                      : ""}
                  </h2>
                  <p className="view-subtitle">
                    Elenco appello con PIN personali per evitare scambi di postazione in SEB.
                  </p>
                </div>

                <div className="view-actions no-print">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setShowStudentForm((prev) => !prev);
                      setShowImport(false);
                    }}
                  >
                    <UserPlus size={16} aria-hidden="true" />
                    Aggiungi studente
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setShowImport((prev) => !prev);
                      setShowStudentForm(false);
                    }}
                  >
                    <Upload size={16} aria-hidden="true" />
                    Importa elenco
                  </button>
                  {students.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleRegenerateAllPins()}
                      >
                        Rigenera tutti i PIN
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => window.print()}
                      >
                        <Printer size={16} aria-hidden="true" />
                        Stampa PIN
                      </button>
                    </>
                  )}
                </div>
              </div>

              {statusNote && (
                <div className="chip chip--ok no-print" role="status">
                  {statusNote}
                </div>
              )}

              {showStudentForm && (
                <form
                  className="panel-surface stack-md no-print"
                  onSubmit={(e) => void handleCreateStudent(e)}
                >
                  <div className="form-grid">
                    <div className="field">
                      <label className="field-label" htmlFor="student-last-input">
                        Cognome
                      </label>
                      <input
                        id="student-last-input"
                        type="text"
                        className="input"
                        placeholder="Rossi"
                        value={lastName}
                        onChange={(e) => setLastName(e.target.value)}
                        aria-invalid={Boolean(studentFormError)}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="student-first-input">
                        Nome
                      </label>
                      <input
                        id="student-first-input"
                        type="text"
                        className="input"
                        placeholder="Mario"
                        value={firstName}
                        onChange={(e) => setFirstName(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="row-between">
                    <span
                      className={
                        studentFormError
                          ? "field-helper field-helper--error"
                          : "field-helper"
                      }
                    >
                      {studentFormError || "Il PIN a quattro cifre viene generato automaticamente."}
                    </span>
                    <div className="row-gap-xs">
                      <button
                        type="button"
                        className="btn btn--quiet"
                        onClick={() => setShowStudentForm(false)}
                      >
                        Annulla
                      </button>
                      <button
                        type="submit"
                        className={`btn btn--primary ${submittingStudent ? "is-loading" : ""}`}
                        disabled={submittingStudent}
                      >
                        Salva studente
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {showImport && (
                <form
                  className="panel-surface stack-sm no-print"
                  onSubmit={(e) => void handleImportPaste(e)}
                >
                  <div className="field">
                    <label className="field-label" htmlFor="import-students-text">
                      Elenco studenti (uno per riga: Cognome, Nome oppure Cognome Nome)
                    </label>
                    <textarea
                      id="import-students-text"
                      className="textarea"
                      placeholder={"Rossi, Mario\nBianchi, Lucia\nVerdi Anna"}
                      value={importText}
                      onChange={(e) => setImportText(e.target.value)}
                      aria-invalid={Boolean(importError)}
                    />
                    <span
                      className={
                        importError
                          ? "field-helper field-helper--error"
                          : "field-helper"
                      }
                    >
                      {importError || "Supporta separatori virgola, punto e virgola, tabulazione o spazio."}
                    </span>
                  </div>
                  <div className="row-between">
                    <button
                      type="button"
                      className="btn"
                      disabled={importing}
                      onClick={() => void handleImportFromFile()}
                    >
                      <Upload size={16} aria-hidden="true" />
                      Carica file CSV / TXT
                    </button>
                    <div className="row-gap-xs">
                      <button
                        type="button"
                        className="btn btn--quiet"
                        onClick={() => setShowImport(false)}
                      >
                        Annulla
                      </button>
                      <button
                        type="submit"
                        className={`btn ${importing ? "is-loading" : ""}`}
                        disabled={importing}
                      >
                        Importa studenti
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {studentsLoading && (
                <div className="skeleton-stack" aria-busy="true">
                  <div className="skeleton-line skeleton-line--short" />
                  <div className="skeleton-line" />
                  <div className="skeleton-line" />
                </div>
              )}

              {!studentsLoading && students.length === 0 && (
                <div className="state-panel">
                  <h3>Nessuno studente in questa classe</h3>
                  <p>
                    Importa un file CSV del registro o incolla i nominativi per generare i PIN individuali.
                  </p>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowImport(true)}
                  >
                    Importa elenco studenti
                  </button>
                </div>
              )}

              {!studentsLoading && students.length > 0 && (
                <div className="table-wrap">
                  <table className="ledger-table">
                    <thead>
                      <tr>
                        <th scope="col">Cognome</th>
                        <th scope="col">Nome</th>
                        <th scope="col" className="num">
                          PIN
                        </th>
                        <th scope="col" className="num actions-col no-print">
                          Azioni
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {students.map((st) => (
                        <tr key={st.id}>
                          <td>{st.last_name}</td>
                          <td>{st.first_name}</td>
                          <td className="num measured">{st.pin_code}</td>
                          <td className="num actions-col no-print">
                            <div className="table-actions">
                              <button
                                type="button"
                                className="btn btn--quiet btn--compact"
                                onClick={() => void handleRegenerateStudentPin(st.id)}
                              >
                                Nuovo PIN
                              </button>
                              <button
                                type="button"
                                className="btn btn--quiet icon-btn btn--compact"
                                aria-label={`Rimuovi ${st.last_name} ${st.first_name}`}
                                onClick={() => void handleDeleteStudent(st.id)}
                              >
                                <Trash2 size={15} aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="modal-dialog"
        aria-labelledby="delete-class-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingDelete(null);
        }}
      >
        <h2 id="delete-class-title">Elimina classe</h2>
        <p>
          {pendingDelete
            ? `Vuoi eliminare la classe “${pendingDelete.name}” e i suoi studenti? Le sessioni di verifica già concluse mantengono i nomi storici nello snapshot.`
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
            onClick={() => void handleConfirmDeleteClass()}
          >
            Elimina classe
          </button>
        </div>
      </dialog>
    </section>
  );
}
