import { invoke } from "@tauri-apps/api/core";
import type {
  AiImportProfile,
  AiProviderStatusItem,
  AiProviderTestResult,
  AntigravityExportSummary,
  AntigravityImportPreview,
  AntigravityImportResult,
  AppSettings,
  AssetBinaryPayload,
  ClassDocExportSummary,
  ClassRecord,
  CodeLanguage,
  DocumentExtractResult,
  EnvironmentStatus,
  ExamAssetMeta,
  ExamDetail,
  ExamImportPreview,
  ExamSummary,
  GenerateExamRequest,
  GridImportPreview,
  LiveSessionOverview,
  NetworkInterfaceInfo,
  OfflineImportPreview,
  PinPrintLayout,
  RuntimePackId,
  RuntimePackStatus,
  SaveExamInput,
  SecretStatus,
  SessionRecord,
  StartSessionInput,
  StudentRecord,
  SubmissionDetailRecord,
  SubmissionRecord,
  UpdateQuestionGradeInput,
} from "../shared/types";

function assertTauriRuntime(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    throw new Error(
      "Runtime Tauri non rilevato. Avvia l’app tramite Tauri per usare il database locale."
    );
  }
}

async function callIpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  assertTauriRuntime();
  return invoke<T>(cmd, args);
}

export function getErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message.trim()) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message: unknown }).message === "string" &&
    (err as { message: string }).message.trim()
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}

export const api = {
  listClasses: () => callIpc<ClassRecord[]>("list_classes"),
  createClass: (name: string, academicYear: string) =>
    callIpc<ClassRecord>("create_class", { name, academicYear }),
  deleteClass: (classId: string) => callIpc<void>("delete_class", { classId }),

  listStudents: (classId: string) =>
    callIpc<StudentRecord[]>("list_students", { classId }),
  createStudent: (classId: string, lastName: string, firstName: string) =>
    callIpc<StudentRecord>("create_student", { classId, lastName, firstName }),
  updateStudent: (studentId: string, lastName: string, firstName: string) =>
    callIpc<StudentRecord>("update_student", { studentId, lastName, firstName }),
  importStudents: (params: {
    classId: string;
    rawText?: string;
    filePath?: string;
  }) => callIpc<StudentRecord[]>("import_students", params),
  regenerateStudentPin: (studentId: string) =>
    callIpc<StudentRecord>("regenerate_student_pin", { studentId }),
  regenerateClassPins: (classId: string) =>
    callIpc<StudentRecord[]>("regenerate_class_pins", { classId }),
  deleteStudent: (studentId: string) =>
    callIpc<void>("delete_student", { studentId }),
  openClassPinsPrintSheet: (params: {
    classId: string;
    studentIds?: string[];
    layoutMode: PinPrintLayout;
  }) => callIpc<string>("open_class_pins_print_sheet", params),
  exportClassPinsDocx: (params: {
    classId: string;
    studentIds?: string[];
    layoutMode: PinPrintLayout;
    targetPath: string;
  }) => callIpc<void>("export_class_pins_docx", params),

  listExams: () => callIpc<ExamSummary[]>("list_exams"),
  getExam: (examId: string) => callIpc<ExamDetail>("get_exam", { examId }),
  saveExam: (input: SaveExamInput) => callIpc<ExamDetail>("save_exam", { input }),
  duplicateExam: (examId: string) =>
    callIpc<ExamDetail>("duplicate_exam", { examId }),
  deleteExam: (examId: string) => callIpc<void>("delete_exam", { examId }),
  uploadExamAsset: (examId: string, filename: string, bytesBase64: string) =>
    callIpc<ExamAssetMeta>("upload_exam_asset", {
      examId,
      filename,
      bytesBase64,
    }),
  listExamAssets: (examId: string) =>
    callIpc<ExamAssetMeta[]>("list_exam_assets", { examId }),
  readExamAsset: (assetId: string) =>
    callIpc<AssetBinaryPayload>("read_exam_asset", { assetId }),
  readSessionAsset: (sessionId: string, assetId: string) =>
    callIpc<AssetBinaryPayload>("read_session_asset", { sessionId, assetId }),
  deleteExamAsset: (examId: string, assetId: string) =>
    callIpc<void>("delete_exam_asset", { examId, assetId }),
  exportExamMarkdown: (examId: string, targetPath?: string) =>
    callIpc<string>("export_exam_markdown", { examId, targetPath }),
  exportExamDocx: (examId: string, includeSolutions: boolean, targetPath: string) =>
    callIpc<void>("export_exam_docx", { examId, includeSolutions, targetPath }),
  extractDocumentText: (filePath: string) =>
    callIpc<DocumentExtractResult>("extract_document_text", { filePath }),
  previewExamImport: (params: {
    filePath?: string;
    rawMarkdown?: string;
    gridFilePath?: string;
    useAi?: boolean;
    aiProvider?: string;
    modelOverride?: string;
  }) => callIpc<ExamImportPreview>("preview_exam_import", params),
  generateExamWithAi: (request: GenerateExamRequest) =>
    callIpc<ExamImportPreview>("generate_exam_with_ai", { request }),
  cancelAiAuthoring: () => callIpc<void>("cancel_ai_authoring"),
  unloadOllamaModels: () => callIpc<number>("unload_ollama_models"),
  getAiImportProfile: () => callIpc<AiImportProfile>("get_ai_import_profile"),
  saveAiImportProfile: (profile: AiImportProfile) =>
    callIpc<AiImportProfile>("save_ai_import_profile", { profile }),
  exportAiTrainingDataset: (examIds: string[], targetPath: string) =>
    callIpc<number>("export_ai_training_dataset", { examIds, targetPath }),
  previewGridImport: (params: { filePath?: string; rawMarkdown?: string }) =>
    callIpc<GridImportPreview>("preview_grid_import", params),
  getAiPromptTemplate: () => callIpc<string>("get_ai_prompt_template"),

  listSessions: () => callIpc<SessionRecord[]>("list_sessions"),
  getActiveSession: () => callIpc<SessionRecord | null>("get_active_session"),
  getNetworkInterfaces: () =>
    callIpc<NetworkInterfaceInfo[]>("get_network_interfaces"),
  startSession: (input: StartSessionInput) =>
    callIpc<LiveSessionOverview>("start_session", { input }),
  getLiveSessionOverview: (sessionId: string) =>
    callIpc<LiveSessionOverview>("get_live_session_overview", { sessionId }),
  getSessionSubmissions: (sessionId: string) =>
    callIpc<SubmissionRecord[]>("get_session_submissions", { sessionId }),
  stopSession: (sessionId: string) =>
    callIpc<SessionRecord>("stop_session", { sessionId }),
  deleteSession: (sessionId: string) =>
    callIpc<void>("delete_session", { sessionId }),
  getSessionQuitPassword: (sessionId: string) =>
    callIpc<string | null>("get_session_quit_password", { sessionId }),
  clearSessionQuitPassword: (sessionId: string) =>
    callIpc<void>("clear_session_quit_password", { sessionId }),
  generateSebFile: (sessionId: string, targetPath: string) =>
    callIpc<void>("generate_seb_file", { sessionId, targetPath }),
  setSessionSecurityFlags: (
    sessionId: string,
    requireSebHeader: boolean,
    allowAutoReauth: boolean
  ) =>
    callIpc<SessionRecord>("set_session_security_flags", {
      sessionId,
      requireSebHeader,
      allowAutoReauth,
    }),
  setSessionAllowedRunLanguages: (
    sessionId: string,
    allowedRunLanguages: CodeLanguage[]
  ) =>
    callIpc<SessionRecord>("set_session_allowed_run_languages", {
      sessionId,
      allowedRunLanguages,
    }),
  listRuntimePacksStatus: () =>
    callIpc<RuntimePackStatus[]>("list_runtime_packs_status"),
  installRuntimePack: (packId: RuntimePackId) =>
    callIpc<RuntimePackStatus>("install_runtime_pack", { packId }),
  removeRuntimePack: (packId: RuntimePackId) =>
    callIpc<RuntimePackStatus[]>("remove_runtime_pack", { packId }),
  addSessionTime: (sessionId: string, addMinutes: number) =>
    callIpc<SessionRecord>("add_session_time", { sessionId, addMinutes }),
  setStudentExtraTime: (
    sessionId: string,
    submissionId: string,
    extraMinutes: number
  ) =>
    callIpc<void>("set_student_extra_time", {
      sessionId,
      submissionId,
      extraMinutes,
    }),
  approveStudentReauth: (sessionId: string, submissionId: string) =>
    callIpc<void>("approve_student_reauth", { sessionId, submissionId }),
  forceSubmitStudent: (sessionId: string, submissionId: string) =>
    callIpc<void>("force_submit_student", { sessionId, submissionId }),
  forceSubmitAll: (sessionId: string) =>
    callIpc<number>("force_submit_all", { sessionId }),
  reopenSubmission: (sessionId: string, submissionId: string) =>
    callIpc<void>("reopen_submission", { sessionId, submissionId }),
  previewOfflineSubmission: (params: {
    sessionId: string;
    filePath?: string;
    rawJson?: string;
  }) => callIpc<OfflineImportPreview>("preview_offline_submission", params),
  importOfflineSubmission: (params: {
    sessionId: string;
    filePath?: string;
    rawJson?: string;
  }) => callIpc<SubmissionRecord>("import_offline_submission", params),

  getSubmissionDetail: (submissionId: string) =>
    callIpc<SubmissionDetailRecord>("get_submission_detail", { submissionId }),
  updateQuestionGrade: (input: UpdateQuestionGradeInput) =>
    callIpc<SubmissionDetailRecord>("update_question_grade", { input }),
  finalizeSubmissionReview: (submissionId: string, feedbackSummary: string) =>
    callIpc<SubmissionDetailRecord>("finalize_submission_review", {
      submissionId,
      feedbackSummary,
    }),
  runAiGrading: (params: {
    sessionId: string;
    provider?: string;
    model?: string;
    onlyUngraded: boolean;
  }) => callIpc<void>("run_ai_grading", params),
  runOllamaGrading: (params: {
    sessionId: string;
    model?: string;
    onlyUngraded: boolean;
  }) => callIpc<void>("run_ollama_grading", params),
  runAgyGrading: (params: {
    sessionId: string;
    model?: string;
    onlyUngraded: boolean;
  }) => callIpc<void>("run_agy_grading", params),
  listAiProvidersStatus: () =>
    callIpc<AiProviderStatusItem[]>("list_ai_providers_status"),
  saveAiApiKey: (providerId: string, apiKey: string) =>
    callIpc<SecretStatus>("save_ai_api_key", { providerId, apiKey }),
  deleteAiApiKey: (providerId: string) =>
    callIpc<SecretStatus>("delete_ai_api_key", { providerId }),
  testAiProvider: (providerId: string) =>
    callIpc<AiProviderTestResult>("test_ai_provider", { providerId }),
  setupOllamaProfile: (tier: "light" | "balanced") =>
    callIpc<string>("setup_ollama_profile", { tier }),
  cancelOllamaSetup: () => callIpc<void>("cancel_ollama_setup"),
  completeOnboarding: (completed: boolean) =>
    callIpc<void>("complete_onboarding", { completed }),
  launchAgyLogin: () => callIpc<string>("launch_agy_login"),
  cancelOllamaGrading: () => callIpc<void>("cancel_ollama_grading"),
  exportAntigravityBundle: (sessionId: string, targetDir: string) =>
    callIpc<AntigravityExportSummary>("export_antigravity_bundle", {
      sessionId,
      targetDir,
    }),
  previewAntigravityGrades: (sessionId: string, jsonPath: string) =>
    callIpc<AntigravityImportPreview>("preview_antigravity_grades", {
      sessionId,
      jsonPath,
    }),
  importAntigravityGrades: (
    sessionId: string,
    jsonPath: string,
    overwriteReviewed: boolean
  ) =>
    callIpc<AntigravityImportResult>("import_antigravity_grades", {
      sessionId,
      jsonPath,
      overwriteReviewed,
    }),
  exportExcel: (sessionId: string, targetPath: string) =>
    callIpc<void>("export_excel", { sessionId, targetPath }),
  exportFeedbackHtml: (sessionId: string, targetPath: string) =>
    callIpc<void>("export_feedback_html", { sessionId, targetPath }),
  exportSubmissionDocx: (submissionId: string, targetPath: string) =>
    callIpc<void>("export_submission_docx", { submissionId, targetPath }),
  exportSubmissionMarkdown: (submissionId: string, targetPath?: string) =>
    callIpc<string>("export_submission_markdown", { submissionId, targetPath }),
  exportSessionSubmissionsBatch: (
    sessionId: string,
    targetDir: string,
    format: "docx" | "md"
  ) =>
    callIpc<ClassDocExportSummary>("export_session_submissions_batch", {
      sessionId,
      targetDir,
      format,
    }),
  checkEnvironmentStatus: () =>
    callIpc<EnvironmentStatus>("check_environment_status"),

  getSettings: () => callIpc<AppSettings>("get_settings"),
  updateSettings: (settings: AppSettings) =>
    callIpc<AppSettings>("update_settings", { settings }),
};
