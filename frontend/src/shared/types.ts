export type QuestionType = "closed" | "open" | "code";

export type CodeLanguage =
  | "python"
  | "c"
  | "c_posix"
  | "cpp"
  | "java"
  | "javascript"
  | "sql"
  | "php"
  | "html_css";

export const ALL_CODE_LANGUAGES: CodeLanguage[] = [
  "html_css",
  "javascript",
  "python",
  "sql",
  "php",
  "c",
  "cpp",
  "java",
  "c_posix",
];

export type RuntimePackId =
  | "quickjs"
  | "sqlite"
  | "php"
  | "python"
  | "clang"
  | "java"
  | "c_posix";

export interface RuntimePackStatus {
  id: RuntimePackId;
  label: string;
  languages: CodeLanguage[];
  bundled: boolean;
  installed: boolean;
  source: string;
  compressed_bytes: number;
  version: string;
  error: string | null;
}

export interface RuntimeInstallProgressEvent {
  pack_id: RuntimePackId;
  stage: string;
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
  message: string;
}

export type ScaleMode = "formula" | "bands";

export type NetworkMode = "tunnel" | "lan" | "localhost";
export type TunnelProvider = "auto" | "cloudflare" | "tunnelmole" | "localhost_run";

export type SessionStatus = "live" | "closed";

export type SubmissionStatus =
  | "not_started"
  | "in_progress"
  | "submitted"
  | "late"
  | "offline_imported"
  | "force_submitted";

export type GradingStatus = "ungraded" | "ai_graded" | "reviewed";

export type GradedBy = "auto" | "ollama" | "antigravity" | "ai" | "teacher";

export type AiProviderId =
  | "auto"
  | "gemini_api"
  | "openai_api"
  | "anthropic_api"
  | "openai_compat"
  | "ollama"
  | "agy"
  | "claude_cli"
  | "codex_cli"
  | "gemini_cli";

export interface SecretStatus {
  configured: boolean;
  hint: string | null;
}

export interface AiProviderStatusItem {
  id: string;
  display_name: string;
  category: "api" | "local" | "cli" | string;
  is_local: boolean;
  configured: boolean;
  ready: boolean;
  active_model: string;
  available_models: string[];
  key_hint: string | null;
  detail: string | null;
  error: string | null;
  binary_path: string | null;
}

export interface AiProviderTestResult {
  ok: boolean;
  provider_id: string;
  message: string;
  models: string[];
  latency_ms: number;
}

export interface OllamaSetupProgressEvent {
  stage: string;
  percent: number | null;
  completed_bytes: number;
  total_bytes: number | null;
  message: string;
}

export interface ClassRecord {
  id: string;
  name: string;
  academic_year: string;
  student_count: number;
  created_at: string;
}

export interface StudentRecord {
  id: string;
  class_id: string;
  last_name: string;
  first_name: string;
  pin_code: string;
  created_at: string;
}

export interface GradeBand {
  min_pct: number;
  grade: number;
  label: string;
}

export interface GridDescriptor {
  level: string;
  description: string;
}

export interface ExamGradingGrid {
  scale_mode: ScaleMode;
  pass_threshold_pct: number;
  grade_rounding: number;
  partial_step: number;
  closed_policy: "all_or_nothing";
  general_guidelines: string;
  bands: GradeBand[];
  descriptors: GridDescriptor[];
}

export interface RubricCriterion {
  id: string;
  label: string;
  max_points: number;
  description: string;
}

export interface CriterionBreakdown {
  criterion_id: string;
  label: string;
  points_awarded: number;
  max_points: number;
  comment: string;
}

export interface QuestionRecord {
  id: string;
  exam_id: string;
  position: number;
  q_type: QuestionType;
  prompt_md: string;
  options: string[];
  correct_option_indices: number[];
  code_language: CodeLanguage | null;
  starter_code: string | null;
  allow_code_run?: boolean;
  code_setup_script?: string;
  sample_stdin?: string;
  max_points: number;
  rubric: string;
  rubric_criteria: RubricCriterion[];
  reference_solution: string;
  variant_group_id?: string;
  variant_label?: string;
}

export interface SaveQuestionInput {
  id?: string | null;
  q_type: QuestionType;
  prompt_md: string;
  options: string[];
  correct_option_indices: number[];
  code_language: CodeLanguage | null;
  starter_code: string | null;
  allow_code_run?: boolean;
  code_setup_script?: string;
  sample_stdin?: string;
  max_points: number;
  rubric: string;
  rubric_criteria: RubricCriterion[];
  reference_solution: string;
  variant_group_id?: string;
  variant_label?: string;
}

export interface ExamAssetMeta {
  id: string;
  exam_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  created_at: string;
}

export interface AssetBinaryPayload {
  id: string;
  mime_type: string;
  data_base64: string;
}

export interface SaveExamInput {
  id?: string | null;
  title: string;
  subject: string;
  duration_minutes: number;
  pass_threshold_pct: number;
  grade_rounding: number;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  lock_sections?: boolean;
  render_prompt_code_as_image?: boolean;
  grading_grid: ExamGradingGrid;
  questions: SaveQuestionInput[];
}

export interface ExamSummary {
  id: string;
  title: string;
  subject: string;
  duration_minutes: number;
  pass_threshold_pct: number;
  grade_rounding: number;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  lock_sections?: boolean;
  render_prompt_code_as_image?: boolean;
  question_count: number;
  total_points: number;
  code_languages?: CodeLanguage[];
  created_at: string;
  updated_at: string;
}

export interface ExamDetail {
  id: string;
  title: string;
  subject: string;
  duration_minutes: number;
  pass_threshold_pct: number;
  grade_rounding: number;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  lock_sections?: boolean;
  render_prompt_code_as_image?: boolean;
  grading_grid: ExamGradingGrid;
  questions: QuestionRecord[];
  created_at: string;
  updated_at: string;
}

export interface ExamImportPreview {
  exam: SaveExamInput;
  warnings: string[];
  extracted_source?: string;
  used_ai?: boolean;
}

export interface GridImportPreview {
  grading_grid: ExamGradingGrid | null;
  question_criteria: Record<string, RubricCriterion[]>;
  warnings: string[];
}

export interface SessionRecord {
  id: string;
  exam_id: string | null;
  class_id: string | null;
  exam_title_snapshot: string;
  class_name_snapshot: string;
  session_token: string;
  seb_config_key: string;
  require_seb_header: boolean;
  allow_auto_reauth: boolean;
  allowed_run_languages: CodeLanguage[];
  auto_close_on_expiry?: boolean;
  seb_kiosk_mode?: "create_new_desktop" | "kill_explorer" | string;
  network_mode: NetworkMode;
  tunnel_provider?: string;
  access_url: string;
  status: SessionStatus;
  duration_minutes: number;
  started_at: string;
  ends_at: string;
  ended_at: string | null;
}

export interface SubmissionRecord {
  id: string;
  session_id: string;
  student_id: string | null;
  student_last_name: string;
  student_first_name: string;
  status: SubmissionStatus;
  reauth_pending: boolean;
  extra_minutes: number;
  started_at: string | null;
  last_saved_at: string | null;
  submitted_at: string | null;
  theory_locked_at?: string | null;
  closed_points: number;
  open_code_points: number;
  final_points: number;
  max_points: number;
  final_grade_tenths: number | null;
  feedback_summary: string;
  grading_status: GradingStatus;
}

export interface QuestionGradeRecord {
  id: string;
  submission_id: string;
  question_id: string;
  points_awarded: number;
  max_points: number;
  criteria_breakdown: CriterionBreakdown[];
  comment: string;
  graded_by: GradedBy;
  graded_by_detail?: string;
}

export interface AppSettings {
  ai_provider: string;
  agy_path: string;
  agy_model: string;
  gemini_api_model: string;
  openai_api_model: string;
  anthropic_api_model: string;
  openai_compat_preset: string;
  openai_compat_url: string;
  openai_compat_model: string;
  claude_cli_path: string;
  claude_cli_model: string;
  codex_cli_path: string;
  codex_cli_model: string;
  gemini_cli_path: string;
  gemini_cli_model: string;
  ollama_url: string;
  ollama_model: string;
  ollama_timeout_secs: string;
  cloudflared_path: string;
  cloudflared_protocol: string;
  tunnel_provider: TunnelProvider | string;
  default_pass_threshold: string;
  default_rounding: string;
  server_port: string;
  theme: "system" | "dark" | "light";
  onboarding_completed: string;
  backup_to_documents?: boolean;
}

export type PinPrintLayout = "roster" | "cards" | "cards_page";

/** Cross-platform filename extraction handling both POSIX `/` and Windows `\` separators. */
export function pathBasename(rawPath: string): string {
  const parts = rawPath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || rawPath;
}

export function createDefaultGradingGrid(): ExamGradingGrid {
  return {
    scale_mode: "formula",
    pass_threshold_pct: 60,
    grade_rounding: 0.25,
    partial_step: 0.25,
    closed_policy: "all_or_nothing",
    general_guidelines: "",
    bands: [
      { min_pct: 0, grade: 2.0, label: "Gravemente insufficiente" },
      { min_pct: 45, grade: 5.0, label: "Insufficiente" },
      { min_pct: 60, grade: 6.0, label: "Sufficiente" },
      { min_pct: 75, grade: 7.5, label: "Discreto / Buono" },
      { min_pct: 90, grade: 9.0, label: "Ottimo" },
    ],
    descriptors: [],
  };
}

export const CODE_LANGUAGE_LABELS: Record<CodeLanguage, string> = {
  html_css: "HTML / CSS",
  javascript: "JavaScript",
  python: "Python",
  sql: "SQL",
  php: "PHP",
  c: "C",
  cpp: "C++",
  java: "Java",
  c_posix: "C POSIX (Processi)",
};

export interface StudentAnswer {
  selected_indices: number[];
  text: string;
}

export interface ClientEvent {
  event: string;
  at: string;
  question_id?: string | null;
  chars?: number | null;
}

export interface NetworkInterfaceInfo {
  name: string;
  ip: string;
}

export interface StartSessionInput {
  exam_id: string;
  class_id: string;
  network_mode: NetworkMode;
  tunnel_provider?: TunnelProvider | string | null;
  lan_ip?: string | null;
  seb_quit_password: string;
  require_seb_header: boolean;
  allow_auto_reauth: boolean;
  allowed_run_languages: CodeLanguage[];
  auto_close_on_expiry?: boolean;
  seb_kiosk_mode?: "create_new_desktop" | "kill_explorer";
}

export type StudentConnectionState = "online" | "stale" | "offline" | "idle";

export interface LiveStudentRow {
  id: string;
  session_id: string;
  student_id: string | null;
  student_last_name: string;
  student_first_name: string;
  status: SubmissionStatus;
  reauth_pending: boolean;
  extra_minutes: number;
  started_at: string | null;
  last_saved_at: string | null;
  submitted_at: string | null;
  theory_locked_at?: string | null;
  answered_count: number;
  total_questions: number;
  client_events: ClientEvent[];
  pin_locked: boolean;
  connection_state?: StudentConnectionState;
  last_heartbeat_at?: string | null;
  seconds_since_heartbeat?: number | null;
  closed_points: number;
  open_code_points: number;
  final_points: number;
  max_points: number;
  final_grade_tenths: number | null;
  grading_status: GradingStatus;
  variant_summary?: string | null;
}

export interface LiveSessionOverview {
  session: SessionRecord;
  server_running: boolean;
  total_questions: number;
  submissions: LiveStudentRow[];
  startup_warning?: string | null;
  has_saved_quit_password?: boolean;
}

export interface OfflineAnswerDiff {
  question_id: string;
  question_number: number;
  q_type: QuestionType;
  change_kind: string;
  previous_preview: string;
  incoming_preview: string;
}

export interface OfflineImportPreview {
  session_id: string;
  submission_id: string;
  student_id: string;
  student_name: string;
  current_status: SubmissionStatus;
  client_created_at: string;
  effective_ends_at: string;
  is_after_deadline: boolean;
  minutes_from_deadline: number;
  diffs: OfflineAnswerDiff[];
  event_count: number;
}

export interface GradingProgressEvent {
  session_id: string;
  completed: number;
  total: number;
  current_student: string;
  status: string;
  error: string | null;
}

export interface SubmissionDetailRecord {
  submission: SubmissionRecord;
  exam_title: string;
  class_name: string;
  grading_grid: ExamGradingGrid;
  questions: QuestionRecord[];
  answers: Record<string, StudentAnswer>;
  client_events: ClientEvent[];
  grades: QuestionGradeRecord[];
}

export interface UpdateQuestionGradeInput {
  submission_id: string;
  question_id: string;
  points_awarded: number;
  criteria_breakdown: CriterionBreakdown[];
  comment: string;
}

export interface AntigravityExportSummary {
  bundle_dir: string;
  manifest_path: string;
  instructions_path: string;
  submission_count: number;
  open_code_question_count: number;
  prompt_for_antigravity: string;
}

export interface AntigravityImportPreview {
  session_id: string;
  matched_submissions: number;
  missing_submission_ids: string[];
  extra_submission_ids: string[];
  reviewed_submission_names: string[];
  closed_questions_ignored: number;
  clamped_count: number;
  warnings: string[];
}

export interface AntigravityImportResult {
  updated_submissions: number;
  skipped_reviewed: number;
  closed_questions_ignored: number;
  clamped_count: number;
}

export interface EnvironmentStatus {
  platform: string;
  cloudflared_found: boolean;
  cloudflared_path: string | null;
  cloudflared_source?: "bundled" | "custom" | "system" | null;
  ssh_available?: boolean;
  ssh_path?: string | null;
  agy_found: boolean;
  agy_path: string | null;
  agy_authenticated: boolean;
  agy_account: string | null;
  agy_models: string[];
  agy_error: string | null;
  ollama_installed: boolean;
  ollama_reachable: boolean;
  ollama_url: string;
  ollama_models: string[];
  ollama_error: string | null;
}

export interface AiImportProfile {
  custom_rules: string;
  bold_means_correct: boolean;
  prefer_ai_fallback: boolean;
  example_exam_ids: string[];
}

export interface GenerateExamRequest {
  context_prompt: string;
  source_file_paths: string[];
  pasted_material?: string | null;
  subject: string;
  duration_minutes: number;
  closed_count: number;
  open_count: number;
  code_count: number;
  variants_per_question?: number;
  code_language?: CodeLanguage | null;
  difficulty: "base" | "intermedio" | "avanzato";
  include_solutions: boolean;
  include_rubric_criteria: boolean;
  allow_web_search?: boolean;
  pass_threshold_pct?: number;
  grade_rounding?: number;
  shuffle_questions?: boolean;
  shuffle_options?: boolean;
  lock_sections?: boolean;
  render_prompt_code_as_image?: boolean;
  model_override?: string | null;
  provider?: string | null;
}

export interface DocumentExtractResult {
  markdown_text: string;
  source_kind: string;
  warnings: string[];
  truncated: boolean;
}

export interface ClassDocExportSummary {
  output_dir: string;
  exported_count: number;
  format: string;
}

export interface AiAuthorProgressEvent {
  tokens: number;
  tokens_per_sec?: number;
  model: string;
  status: string;
}
