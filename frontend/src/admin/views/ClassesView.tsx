import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Eye,
  EyeOff,
  FileText,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Trash2,
  Upload,
  UserPlus,
} from "lucide-react";
import { api, getErrorMessage } from "../api";
import type {
  ClassRecord,
  PinPrintLayout,
  StudentRecord,
} from "../../shared/types";

type LoadState = "loading" | "ready" | "error";
type PinPrintMode = "all_roster" | "all_cards" | "selected";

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

  const [pendingDeleteStudent, setPendingDeleteStudent] =
    useState<StudentRecord | null>(null);
  const deleteStudentDialogRef = useRef<HTMLDialogElement | null>(null);

  const [editingStudent, setEditingStudent] = useState<StudentRecord | null>(
    null
  );
  const [editLastName, setEditLastName] = useState("");
  const [editFirstName, setEditFirstName] = useState("");
  const [editStudentError, setEditStudentError] = useState("");
  const [savingEditStudent, setSavingEditStudent] = useState(false);
  const editStudentDialogRef = useRef<HTMLDialogElement | null>(null);

  const [studentSearch, setStudentSearch] = useState("");
  const [revealAllPins, setRevealAllPins] = useState(false);
  const [revealedPinIds, setRevealedPinIds] = useState<Set<string>>(
    () => new Set()
  );

  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printMode, setPrintMode] = useState<PinPrintMode>("all_roster");
  const [allCardsStyle, setAllCardsStyle] = useState<"cards" | "cards_page">(
    "cards"
  );
  const [selectedLayout, setSelectedLayout] = useState<PinPrintLayout>("cards");
  const [printSearch, setPrintSearch] = useState("");
  const [selectedPrintIds, setSelectedPrintIds] = useState<Set<string>>(
    () => new Set()
  );
  const [printingBusy, setPrintingBusy] = useState(false);
  const [printModalError, setPrintModalError] = useState("");
  const printDialogRef = useRef<HTMLDialogElement | null>(null);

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
    setRevealAllPins(false);
    setRevealedPinIds(new Set());
    setStudentSearch("");
    if (selectedClassId) {
      void loadStudents(selectedClassId);
    } else {
      setStudents([]);
    }
  }, [selectedClassId, loadStudents]);

  useEffect(() => {
    if (!revealAllPins) return;
    const timer = window.setTimeout(() => {
      setRevealAllPins(false);
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [revealAllPins]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pendingDelete && !dialog.open) {
      dialog.showModal();
    } else if (!pendingDelete && dialog.open) {
      dialog.close();
    }
  }, [pendingDelete]);

  useEffect(() => {
    const dialog = deleteStudentDialogRef.current;
    if (!dialog) return;
    if (pendingDeleteStudent && !dialog.open) {
      dialog.showModal();
    } else if (!pendingDeleteStudent && dialog.open) {
      dialog.close();
    }
  }, [pendingDeleteStudent]);

  useEffect(() => {
    const dialog = editStudentDialogRef.current;
    if (!dialog) return;
    if (editingStudent && !dialog.open) {
      dialog.showModal();
    } else if (!editingStudent && dialog.open) {
      dialog.close();
    }
  }, [editingStudent]);

  useEffect(() => {
    const dialog = printDialogRef.current;
    if (!dialog) return;
    if (printModalOpen && !dialog.open) {
      dialog.showModal();
    } else if (!printModalOpen && dialog.open) {
      dialog.close();
    }
  }, [printModalOpen]);

  const selectedClass = classes.find((c) => c.id === selectedClassId) ?? null;

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((st) =>
      `${st.last_name} ${st.first_name}`.toLowerCase().includes(q)
    );
  }, [students, studentSearch]);

  const filteredPrintStudents = useMemo(() => {
    const q = printSearch.trim().toLowerCase();
    if (!q) return students;
    return students.filter((st) =>
      `${st.last_name} ${st.first_name}`.toLowerCase().includes(q)
    );
  }, [students, printSearch]);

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

  async function handleConfirmDeleteStudent() {
    if (!selectedClassId || !pendingDeleteStudent) return;
    const target = pendingDeleteStudent;
    try {
      await api.deleteStudent(target.id);
      setStudents((prev) => prev.filter((item) => item.id !== target.id));
      setRevealedPinIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      setPendingDeleteStudent(null);
      setStatusNote(`Rimosso ${target.last_name} ${target.first_name}.`);
      await loadClasses();
    } catch (err) {
      setErrorMessage(
        getErrorMessage(err, "Rimozione studente non riuscita.")
      );
      setPendingDeleteStudent(null);
    }
  }

  function openEditStudentModal(student: StudentRecord) {
    setEditingStudent(student);
    setEditLastName(student.last_name);
    setEditFirstName(student.first_name);
    setEditStudentError("");
  }

  async function handleSaveStudentEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingStudent) return;
    const trimmedLast = editLastName.trim();
    const trimmedFirst = editFirstName.trim();
    if (!trimmedLast || !trimmedFirst) {
      setEditStudentError("Inserisci sia il cognome sia il nome dello studente.");
      return;
    }
    setSavingEditStudent(true);
    setEditStudentError("");
    try {
      const updated = await api.updateStudent(
        editingStudent.id,
        trimmedLast,
        trimmedFirst
      );
      setStudents((prev) =>
        prev
          .map((item) => (item.id === updated.id ? updated : item))
          .sort((a, b) =>
            `${a.last_name} ${a.first_name}`.localeCompare(
              `${b.last_name} ${b.first_name}`,
              "it",
              { sensitivity: "base" }
            )
          )
      );
      setEditingStudent(null);
      setStatusNote(
        `Nominativo aggiornato: ${updated.last_name} ${updated.first_name} (PIN invariato).`
      );
    } catch (err) {
      setEditStudentError(
        getErrorMessage(err, "Aggiornamento studente non riuscito.")
      );
    } finally {
      setSavingEditStudent(false);
    }
  }

  function toggleStudentPinVisibility(studentId: string) {
    setRevealedPinIds((prev) => {
      const next = new Set(prev);
      if (next.has(studentId)) next.delete(studentId);
      else next.add(studentId);
      return next;
    });
  }

  function openPrintPinsModal() {
    setPrintMode("all_roster");
    setAllCardsStyle("cards");
    setSelectedLayout("cards");
    setPrintSearch("");
    setPrintModalError("");
    setSelectedPrintIds(new Set(students.map((st) => st.id)));
    setPrintModalOpen(true);
  }

  function resolvePrintParams(): {
    layout: PinPrintLayout;
    studentIds?: string[];
  } | null {
    if (printMode === "all_roster") {
      return { layout: "roster" };
    }
    if (printMode === "all_cards") {
      return { layout: allCardsStyle };
    }
    const ids = Array.from(selectedPrintIds);
    if (ids.length === 0) {
      setPrintModalError("Seleziona almeno uno studente da stampare.");
      return null;
    }
    return { layout: selectedLayout, studentIds: ids };
  }

  async function handleOpenPinPrintSheet() {
    if (!selectedClass) return;
    const params = resolvePrintParams();
    if (!params) return;
    setPrintingBusy(true);
    setPrintModalError("");
    try {
      await api.openClassPinsPrintSheet({
        classId: selectedClass.id,
        layoutMode: params.layout,
        studentIds: params.studentIds,
      });
      setPrintModalOpen(false);
      setStatusNote(
        "Foglio PIN aperto nel browser: usa Stampa (⌘P / Ctrl+P) per stampare o salvare in PDF."
      );
    } catch (err) {
      setPrintModalError(
        getErrorMessage(err, "Apertura foglio di stampa non riuscita.")
      );
    } finally {
      setPrintingBusy(false);
    }
  }

  async function handleExportPinDocx() {
    if (!selectedClass) return;
    const params = resolvePrintParams();
    if (!params) return;
    setPrintModalError("");
    try {
      const safeName = selectedClass.name
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const outputPath = await save({
        defaultPath: `PIN_${safeName || "classe"}.docx`,
        filters: [{ name: "Documento Word", extensions: ["docx"] }],
      });
      if (!outputPath) return;
      setPrintingBusy(true);
      await api.exportClassPinsDocx({
        classId: selectedClass.id,
        layoutMode: params.layout,
        studentIds: params.studentIds,
        targetPath: outputPath,
      });
      setPrintModalOpen(false);
      setStatusNote("Documento Word (.docx) con i PIN esportato.");
    } catch (err) {
      setPrintModalError(
        getErrorMessage(err, "Esportazione Word dei PIN non riuscita.")
      );
    } finally {
      setPrintingBusy(false);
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
                        onClick={openPrintPinsModal}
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
                <div className="stack-sm">
                  <div className="row-between no-print">
                    <div className="input-action-row">
                      <input
                        type="search"
                        className="input"
                        aria-label="Cerca studente nella classe"
                        placeholder="Filtra per cognome o nome…"
                        value={studentSearch}
                        onChange={(e) => setStudentSearch(e.target.value)}
                      />
                    </div>
                    <div className="row-gap-xs">
                      {studentSearch.trim() && (
                        <span className="field-helper">
                          {filteredStudents.length} di {students.length}
                        </span>
                      )}
                      <button
                        type="button"
                        className="btn"
                        aria-pressed={revealAllPins}
                        title="I PIN vengono nascosti di default per la LIM e si oscurano dopo 30 secondi"
                        onClick={() => setRevealAllPins((prev) => !prev)}
                      >
                        {revealAllPins ? (
                          <EyeOff size={15} aria-hidden="true" />
                        ) : (
                          <Eye size={15} aria-hidden="true" />
                        )}
                        {revealAllPins ? "Nascondi PIN" : "Mostra PIN"}
                      </button>
                    </div>
                  </div>

                  {filteredStudents.length === 0 ? (
                    <div className="state-panel">
                      <p>Nessuno studente corrisponde alla ricerca.</p>
                    </div>
                  ) : (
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
                          {filteredStudents.map((st) => {
                            const pinVisible =
                              revealAllPins || revealedPinIds.has(st.id);
                            return (
                              <tr key={st.id}>
                                <td>{st.last_name}</td>
                                <td>{st.first_name}</td>
                                <td className="num">
                                  <div className="pin-cell-inline">
                                    <span className="measured">
                                      {pinVisible ? st.pin_code : "••••"}
                                    </span>
                                    <button
                                      type="button"
                                      className="btn btn--quiet icon-btn btn--compact no-print"
                                      aria-label={
                                        pinVisible
                                          ? `Nascondi PIN di ${st.last_name} ${st.first_name}`
                                          : `Mostra PIN di ${st.last_name} ${st.first_name}`
                                      }
                                      onClick={() =>
                                        toggleStudentPinVisibility(st.id)
                                      }
                                    >
                                      {pinVisible ? (
                                        <EyeOff size={14} aria-hidden="true" />
                                      ) : (
                                        <Eye size={14} aria-hidden="true" />
                                      )}
                                    </button>
                                  </div>
                                </td>
                                <td className="num actions-col no-print">
                                  <div className="table-actions">
                                    <button
                                      type="button"
                                      className="btn btn--quiet btn--compact"
                                      onClick={() =>
                                        void handleRegenerateStudentPin(st.id)
                                      }
                                    >
                                      Nuovo PIN
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn--quiet icon-btn btn--compact"
                                      aria-label={`Modifica ${st.last_name} ${st.first_name}`}
                                      onClick={() => openEditStudentModal(st)}
                                    >
                                      <Pencil size={15} aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn--quiet icon-btn btn--compact"
                                      aria-label={`Rimuovi ${st.last_name} ${st.first_name}`}
                                      onClick={() => setPendingDeleteStudent(st)}
                                    >
                                      <Trash2 size={15} aria-hidden="true" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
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

      <dialog
        ref={deleteStudentDialogRef}
        className="modal-dialog"
        aria-labelledby="delete-student-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingDeleteStudent(null);
        }}
      >
        <h2 id="delete-student-title">Rimuovi studente</h2>
        <p>
          {pendingDeleteStudent
            ? `Vuoi rimuovere “${pendingDeleteStudent.last_name} ${pendingDeleteStudent.first_name}” dalla classe? Le verifiche già consegnate conservano comunque il nominativo nello snapshot.`
            : ""}
        </p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setPendingDeleteStudent(null)}
          >
            Annulla
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => void handleConfirmDeleteStudent()}
          >
            Rimuovi studente
          </button>
        </div>
      </dialog>

      <dialog
        ref={editStudentDialogRef}
        className="modal-dialog"
        aria-labelledby="edit-student-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!savingEditStudent) setEditingStudent(null);
        }}
      >
        <form
          className="stack-md"
          onSubmit={(e) => void handleSaveStudentEdit(e)}
        >
          <h2 id="edit-student-title">Modifica studente</h2>
          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="edit-student-last">
                Cognome
              </label>
              <input
                id="edit-student-last"
                type="text"
                className="input"
                value={editLastName}
                onChange={(e) => setEditLastName(e.target.value)}
                aria-invalid={Boolean(editStudentError)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="edit-student-first">
                Nome
              </label>
              <input
                id="edit-student-first"
                type="text"
                className="input"
                value={editFirstName}
                onChange={(e) => setEditFirstName(e.target.value)}
              />
            </div>
          </div>
          <span
            className={
              editStudentError
                ? "field-helper field-helper--error"
                : "field-helper"
            }
          >
            {editStudentError ||
              "La correzione del nominativo mantiene invariato il PIN personale."}
          </span>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn--quiet"
              disabled={savingEditStudent}
              onClick={() => setEditingStudent(null)}
            >
              Annulla
            </button>
            <button
              type="submit"
              className={`btn btn--primary ${savingEditStudent ? "is-loading" : ""}`}
              disabled={savingEditStudent}
            >
              Salva modifiche
            </button>
          </div>
        </form>
      </dialog>

      <dialog
        ref={printDialogRef}
        className="modal-dialog modal-dialog--wide"
        aria-labelledby="print-pins-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!printingBusy) setPrintModalOpen(false);
        }}
      >
        <div className="stack-md">
          <div className="stack-xs">
            <h2 id="print-pins-title">Stampa PIN classe</h2>
            <p className="view-subtitle">
              {selectedClass
                ? `Scegli quali PIN di ${selectedClass.name} preparare e in quale formato di stampa.`
                : ""}
            </p>
          </div>

          <div className="field">
            <span className="field-label">Modalità di selezione</span>
            <div className="mode-picker" role="group" aria-label="Modalità stampa PIN">
              <button
                type="button"
                className="mode-option"
                aria-pressed={printMode === "all_roster"}
                onClick={() => {
                  setPrintMode("all_roster");
                  setPrintModalError("");
                }}
              >
                Tutti in elenco
              </button>
              <button
                type="button"
                className="mode-option"
                aria-pressed={printMode === "all_cards"}
                onClick={() => {
                  setPrintMode("all_cards");
                  setPrintModalError("");
                }}
              >
                Tutti singolarmente
              </button>
              <button
                type="button"
                className="mode-option"
                aria-pressed={printMode === "selected"}
                onClick={() => {
                  setPrintMode("selected");
                  setPrintModalError("");
                }}
              >
                Solo alcuni
              </button>
            </div>
          </div>

          {printMode === "all_roster" && (
            <p className="field-helper">
              Genera una tabella compatta A4 con tutti i {students.length} studenti della classe e i rispettivi PIN.
            </p>
          )}

          {printMode === "all_cards" && (
            <div className="field">
              <span className="field-label">Formato schede singole</span>
              <div className="mode-picker" role="group" aria-label="Formato schede singole">
                <button
                  type="button"
                  className="mode-option"
                  aria-pressed={allCardsStyle === "cards"}
                  onClick={() => setAllCardsStyle("cards")}
                >
                  Biglietti ritagliabili
                </button>
                <button
                  type="button"
                  className="mode-option"
                  aria-pressed={allCardsStyle === "cards_page"}
                  onClick={() => setAllCardsStyle("cards_page")}
                >
                  Uno per pagina
                </button>
              </div>
              <span className="field-helper">
                {allCardsStyle === "cards"
                  ? "Griglia A4 a due colonne con bordo tratteggiato, pronta da ritagliare e consegnare sui banchi."
                  : "Un foglio A4 dedicato a ogni studente con PIN ingrandito."}
              </span>
            </div>
          )}

          {printMode === "selected" && (
            <div className="stack-sm">
              <div className="field">
                <span className="field-label">Formato per gli studenti scelti</span>
                <div className="mode-picker" role="group" aria-label="Formato studenti selezionati">
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={selectedLayout === "cards"}
                    onClick={() => setSelectedLayout("cards")}
                  >
                    Biglietti ritagliabili
                  </button>
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={selectedLayout === "cards_page"}
                    onClick={() => setSelectedLayout("cards_page")}
                  >
                    Uno per pagina
                  </button>
                  <button
                    type="button"
                    className="mode-option"
                    aria-pressed={selectedLayout === "roster"}
                    onClick={() => setSelectedLayout("roster")}
                  >
                    Elenco tabellare
                  </button>
                </div>
              </div>

              <div className="row-between">
                <input
                  type="search"
                  className="input"
                  aria-label="Cerca studenti da selezionare"
                  placeholder="Cerca cognome o nome…"
                  value={printSearch}
                  onChange={(e) => setPrintSearch(e.target.value)}
                />
                <div className="row-gap-xs">
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() =>
                      setSelectedPrintIds(
                        new Set(filteredPrintStudents.map((st) => st.id))
                      )
                    }
                  >
                    Seleziona tutti
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--compact"
                    onClick={() => setSelectedPrintIds(new Set())}
                  >
                    Deseleziona
                  </button>
                </div>
              </div>

              <div
                className="pin-print-checklist"
                role="group"
                aria-label="Elenco studenti da stampare"
              >
                {filteredPrintStudents.map((st) => {
                  const checked = selectedPrintIds.has(st.id);
                  return (
                    <label key={st.id} className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setPrintModalError("");
                          setSelectedPrintIds((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(st.id);
                            else next.delete(st.id);
                            return next;
                          });
                        }}
                      />
                      <span>
                        {st.last_name} {st.first_name}
                      </span>
                    </label>
                  );
                })}
                {filteredPrintStudents.length === 0 && (
                  <span className="field-helper">
                    Nessuno studente trovato con questo filtro.
                  </span>
                )}
              </div>

              <span className="field-helper">
                Selezionati {selectedPrintIds.size} di {students.length} studenti.
              </span>
            </div>
          )}

          {printModalError && (
            <div className="field-helper field-helper--error" role="alert">
              {printModalError}
            </div>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn--quiet"
              disabled={printingBusy}
              onClick={() => setPrintModalOpen(false)}
            >
              Annulla
            </button>
            <button
              type="button"
              className="btn"
              disabled={printingBusy}
              onClick={() => void handleExportPinDocx()}
            >
              <FileText size={15} aria-hidden="true" />
              Esporta Word (.docx)
            </button>
            <button
              type="button"
              className={`btn btn--primary ${printingBusy ? "is-loading" : ""}`}
              disabled={printingBusy}
              onClick={() => void handleOpenPinPrintSheet()}
            >
              <Printer size={15} aria-hidden="true" />
              Apri stampa
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
