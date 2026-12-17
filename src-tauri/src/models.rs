use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuestionType {
    Closed,
    Open,
    Code,
}

impl QuestionType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Open => "open",
            Self::Code => "code",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "closed" => Some(Self::Closed),
            "open" => Some(Self::Open),
            "code" => Some(Self::Code),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CodeLanguage {
    Python,
    C,
    CPosix,
    Cpp,
    Java,
    Javascript,
    Sql,
    Php,
    HtmlCss,
}

impl CodeLanguage {
    pub const ALL: [Self; 9] = [
        Self::Python,
        Self::C,
        Self::CPosix,
        Self::Cpp,
        Self::Java,
        Self::Javascript,
        Self::Sql,
        Self::Php,
        Self::HtmlCss,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Python => "python",
            Self::C => "c",
            Self::CPosix => "c_posix",
            Self::Cpp => "cpp",
            Self::Java => "java",
            Self::Javascript => "javascript",
            Self::Sql => "sql",
            Self::Php => "php",
            Self::HtmlCss => "html_css",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "python" => Some(Self::Python),
            "c" => Some(Self::C),
            "c_posix" => Some(Self::CPosix),
            "cpp" => Some(Self::Cpp),
            "java" => Some(Self::Java),
            "javascript" => Some(Self::Javascript),
            "sql" => Some(Self::Sql),
            "php" => Some(Self::Php),
            "html_css" => Some(Self::HtmlCss),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum RuntimePackId {
    Quickjs,
    Sqlite,
    Php,
    Python,
    Clang,
    Java,
    CPosix,
}

impl RuntimePackId {
    pub const ALL: [Self; 7] = [
        Self::Quickjs,
        Self::Sqlite,
        Self::Php,
        Self::Python,
        Self::Clang,
        Self::Java,
        Self::CPosix,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Quickjs => "quickjs",
            Self::Sqlite => "sqlite",
            Self::Php => "php",
            Self::Python => "python",
            Self::Clang => "clang",
            Self::Java => "java",
            Self::CPosix => "c_posix",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "quickjs" => Some(Self::Quickjs),
            "sqlite" => Some(Self::Sqlite),
            "php" => Some(Self::Php),
            "python" => Some(Self::Python),
            "clang" => Some(Self::Clang),
            "java" => Some(Self::Java),
            "c_posix" => Some(Self::CPosix),
            _ => None,
        }
    }

    pub fn languages(self) -> &'static [CodeLanguage] {
        match self {
            Self::Quickjs => &[CodeLanguage::Javascript],
            Self::Sqlite => &[CodeLanguage::Sql],
            Self::Php => &[CodeLanguage::Php, CodeLanguage::Sql],
            Self::Python => &[CodeLanguage::Python],
            Self::Clang => &[CodeLanguage::C, CodeLanguage::Cpp],
            Self::Java => &[CodeLanguage::Java],
            Self::CPosix => &[CodeLanguage::CPosix],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimePackStatus {
    pub id: RuntimePackId,
    pub label: String,
    pub languages: Vec<CodeLanguage>,
    pub bundled: bool,
    pub installed: bool,
    pub source: String,
    pub compressed_bytes: u64,
    pub version: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeInstallProgressEvent {
    pub pack_id: RuntimePackId,
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScaleMode {
    Formula,
    Bands,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NetworkMode {
    Tunnel,
    Lan,
    Localhost,
}

impl NetworkMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Tunnel => "tunnel",
            Self::Lan => "lan",
            Self::Localhost => "localhost",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "tunnel" => Some(Self::Tunnel),
            "lan" => Some(Self::Lan),
            "localhost" => Some(Self::Localhost),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Live,
    Closed,
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Closed => "closed",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "live" => Some(Self::Live),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SubmissionStatus {
    NotStarted,
    InProgress,
    Submitted,
    Late,
    OfflineImported,
    ForceSubmitted,
}

impl SubmissionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotStarted => "not_started",
            Self::InProgress => "in_progress",
            Self::Submitted => "submitted",
            Self::Late => "late",
            Self::OfflineImported => "offline_imported",
            Self::ForceSubmitted => "force_submitted",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "not_started" => Some(Self::NotStarted),
            "in_progress" => Some(Self::InProgress),
            "submitted" => Some(Self::Submitted),
            "late" => Some(Self::Late),
            "offline_imported" => Some(Self::OfflineImported),
            "force_submitted" => Some(Self::ForceSubmitted),
            _ => None,
        }
    }

    pub fn is_final(&self) -> bool {
        matches!(
            self,
            Self::Submitted | Self::Late | Self::OfflineImported | Self::ForceSubmitted
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GradingStatus {
    Ungraded,
    AiGraded,
    Reviewed,
}

impl GradingStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ungraded => "ungraded",
            Self::AiGraded => "ai_graded",
            Self::Reviewed => "reviewed",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "ungraded" => Some(Self::Ungraded),
            "ai_graded" => Some(Self::AiGraded),
            "reviewed" => Some(Self::Reviewed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GradedBy {
    Auto,
    Ollama,
    Antigravity,
    Ai,
    Teacher,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassRecord {
    pub id: String,
    pub name: String,
    pub academic_year: String,
    pub student_count: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudentRecord {
    pub id: String,
    pub class_id: String,
    pub last_name: String,
    pub first_name: String,
    pub pin_code: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GradeBand {
    pub min_pct: f64,
    pub grade: f64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridDescriptor {
    pub level: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExamGradingGrid {
    pub scale_mode: ScaleMode,
    pub pass_threshold_pct: f64,
    pub grade_rounding: f64,
    pub partial_step: f64,
    pub closed_policy: String,
    pub general_guidelines: String,
    pub bands: Vec<GradeBand>,
    pub descriptors: Vec<GridDescriptor>,
}

impl Default for ExamGradingGrid {
    fn default() -> Self {
        Self {
            scale_mode: ScaleMode::Formula,
            pass_threshold_pct: 60.0,
            grade_rounding: 0.25,
            partial_step: 0.25,
            closed_policy: "all_or_nothing".to_string(),
            general_guidelines: String::new(),
            bands: vec![
                GradeBand {
                    min_pct: 0.0,
                    grade: 2.0,
                    label: "Gravemente insufficiente".to_string(),
                },
                GradeBand {
                    min_pct: 45.0,
                    grade: 5.0,
                    label: "Insufficiente".to_string(),
                },
                GradeBand {
                    min_pct: 60.0,
                    grade: 6.0,
                    label: "Sufficiente".to_string(),
                },
                GradeBand {
                    min_pct: 75.0,
                    grade: 7.5,
                    label: "Discreto / Buono".to_string(),
                },
                GradeBand {
                    min_pct: 90.0,
                    grade: 9.0,
                    label: "Ottimo".to_string(),
                },
            ],
            descriptors: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RubricCriterion {
    pub id: String,
    pub label: String,
    pub max_points: f64,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CriterionBreakdown {
    pub criterion_id: String,
    pub label: String,
    pub points_awarded: f64,
    pub max_points: f64,
    pub comment: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionRecord {
    pub id: String,
    pub exam_id: String,
    pub position: i64,
    pub q_type: QuestionType,
    pub prompt_md: String,
    pub options: Vec<String>,
    pub correct_option_indices: Vec<usize>,
    pub code_language: Option<CodeLanguage>,
    pub starter_code: Option<String>,
    #[serde(default = "default_true")]
    pub allow_code_run: bool,
    #[serde(default)]
    pub code_setup_script: String,
    #[serde(default)]
    pub sample_stdin: String,
    pub max_points: f64,
    pub rubric: String,
    pub rubric_criteria: Vec<RubricCriterion>,
    pub reference_solution: String,
    #[serde(default)]
    pub variant_group_id: String,
    #[serde(default)]
    pub variant_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveQuestionInput {
    pub id: Option<String>,
    pub q_type: QuestionType,
    pub prompt_md: String,
    pub options: Vec<String>,
    pub correct_option_indices: Vec<usize>,
    pub code_language: Option<CodeLanguage>,
    pub starter_code: Option<String>,
    #[serde(default = "default_true")]
    pub allow_code_run: bool,
    #[serde(default)]
    pub code_setup_script: String,
    #[serde(default)]
    pub sample_stdin: String,
    pub max_points: f64,
    pub rubric: String,
    pub rubric_criteria: Vec<RubricCriterion>,
    pub reference_solution: String,
    #[serde(default)]
    pub variant_group_id: String,
    #[serde(default)]
    pub variant_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamAssetMeta {
    pub id: String,
    pub exam_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub width: u32,
    pub height: u32,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetBinaryPayload {
    pub id: String,
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveExamInput {
    pub id: Option<String>,
    pub title: String,
    pub subject: String,
    pub duration_minutes: i64,
    pub pass_threshold_pct: f64,
    pub grade_rounding: f64,
    pub shuffle_questions: bool,
    pub shuffle_options: bool,
    #[serde(default)]
    pub lock_sections: bool,
    #[serde(default)]
    pub render_prompt_code_as_image: bool,
    pub grading_grid: ExamGradingGrid,
    pub questions: Vec<SaveQuestionInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamSummary {
    pub id: String,
    pub title: String,
    pub subject: String,
    pub duration_minutes: i64,
    pub pass_threshold_pct: f64,
    pub grade_rounding: f64,
    pub shuffle_questions: bool,
    pub shuffle_options: bool,
    #[serde(default)]
    pub lock_sections: bool,
    #[serde(default)]
    pub render_prompt_code_as_image: bool,
    pub question_count: i64,
    pub total_points: f64,
    #[serde(default)]
    pub code_languages: Vec<CodeLanguage>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamDetail {
    pub id: String,
    pub title: String,
    pub subject: String,
    pub duration_minutes: i64,
    pub pass_threshold_pct: f64,
    pub grade_rounding: f64,
    pub shuffle_questions: bool,
    pub shuffle_options: bool,
    #[serde(default)]
    pub lock_sections: bool,
    #[serde(default)]
    pub render_prompt_code_as_image: bool,
    pub grading_grid: ExamGradingGrid,
    pub questions: Vec<QuestionRecord>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamSnapshot {
    pub exam_id: String,
    pub title: String,
    pub subject: String,
    pub duration_minutes: i64,
    pub pass_threshold_pct: f64,
    pub grade_rounding: f64,
    pub shuffle_questions: bool,
    pub shuffle_options: bool,
    #[serde(default)]
    pub lock_sections: bool,
    #[serde(default)]
    pub render_prompt_code_as_image: bool,
    pub grading_grid: ExamGradingGrid,
    pub questions: Vec<QuestionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRecord {
    pub id: String,
    pub exam_id: Option<String>,
    pub class_id: Option<String>,
    pub exam_title_snapshot: String,
    pub class_name_snapshot: String,
    pub session_token: String,
    pub seb_config_key: String,
    pub require_seb_header: bool,
    pub allow_auto_reauth: bool,
    #[serde(default)]
    pub allowed_run_languages: Vec<CodeLanguage>,
    #[serde(default = "default_true")]
    pub auto_close_on_expiry: bool,
    #[serde(default = "default_seb_kiosk_mode")]
    pub seb_kiosk_mode: String,
    pub network_mode: NetworkMode,
    #[serde(default)]
    pub tunnel_provider: String,
    pub access_url: String,
    pub status: SessionStatus,
    pub duration_minutes: i64,
    pub started_at: String,
    pub ends_at: String,
    pub ended_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmissionRecord {
    pub id: String,
    pub session_id: String,
    pub student_id: Option<String>,
    pub student_last_name: String,
    pub student_first_name: String,
    pub status: SubmissionStatus,
    pub reauth_pending: bool,
    pub extra_minutes: i64,
    pub started_at: Option<String>,
    pub last_saved_at: Option<String>,
    pub submitted_at: Option<String>,
    #[serde(default)]
    pub theory_locked_at: Option<String>,
    pub closed_points: f64,
    pub open_code_points: f64,
    pub final_points: f64,
    pub max_points: f64,
    pub final_grade_tenths: Option<f64>,
    pub feedback_summary: String,
    pub grading_status: GradingStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionGradeRecord {
    pub id: String,
    pub submission_id: String,
    pub question_id: String,
    pub points_awarded: f64,
    pub max_points: f64,
    pub criteria_breakdown: Vec<CriterionBreakdown>,
    pub comment: String,
    pub graded_by: GradedBy,
    #[serde(default)]
    pub graded_by_detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppSettings {
    pub ai_provider: String,
    #[serde(default)]
    pub agy_path: String,
    #[serde(default = "default_agy_model")]
    pub agy_model: String,
    #[serde(default = "default_gemini_api_model")]
    pub gemini_api_model: String,
    #[serde(default = "default_openai_api_model")]
    pub openai_api_model: String,
    #[serde(default = "default_anthropic_api_model")]
    pub anthropic_api_model: String,
    #[serde(default = "default_openai_compat_preset")]
    pub openai_compat_preset: String,
    #[serde(default = "default_openai_compat_url")]
    pub openai_compat_url: String,
    #[serde(default)]
    pub openai_compat_model: String,
    #[serde(default)]
    pub claude_cli_path: String,
    #[serde(default = "default_claude_cli_model")]
    pub claude_cli_model: String,
    #[serde(default)]
    pub codex_cli_path: String,
    #[serde(default = "default_codex_cli_model")]
    pub codex_cli_model: String,
    #[serde(default)]
    pub gemini_cli_path: String,
    #[serde(default = "default_gemini_cli_model")]
    pub gemini_cli_model: String,
    pub ollama_url: String,
    pub ollama_model: String,
    pub ollama_timeout_secs: String,
    pub cloudflared_path: String,
    pub cloudflared_protocol: String,
    #[serde(default = "default_tunnel_provider")]
    pub tunnel_provider: String,
    pub default_pass_threshold: String,
    pub default_rounding: String,
    pub server_port: String,
    pub theme: String,
    #[serde(default = "default_onboarding_completed")]
    pub onboarding_completed: String,
    #[serde(default)]
    pub backup_to_documents: bool,
}

fn default_agy_model() -> String {
    crate::agy::DEFAULT_AGY_MODEL.to_string()
}

fn default_gemini_api_model() -> String {
    crate::ai::http_providers::DEFAULT_GEMINI_API_MODEL.to_string()
}

fn default_openai_api_model() -> String {
    crate::ai::http_providers::DEFAULT_OPENAI_API_MODEL.to_string()
}

fn default_anthropic_api_model() -> String {
    crate::ai::http_providers::DEFAULT_ANTHROPIC_API_MODEL.to_string()
}

fn default_openai_compat_preset() -> String {
    "colibri".to_string()
}

fn default_openai_compat_url() -> String {
    "http://127.0.0.1:8080/v1".to_string()
}

fn default_claude_cli_model() -> String {
    "sonnet".to_string()
}

fn default_codex_cli_model() -> String {
    "o4-mini".to_string()
}

fn default_gemini_cli_model() -> String {
    "gemini-2.5-pro".to_string()
}

fn default_onboarding_completed() -> String {
    "0".to_string()
}

fn default_tunnel_provider() -> String {
    "auto".to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            ai_provider: "auto".to_string(),
            agy_path: String::new(),
            agy_model: default_agy_model(),
            gemini_api_model: default_gemini_api_model(),
            openai_api_model: default_openai_api_model(),
            anthropic_api_model: default_anthropic_api_model(),
            openai_compat_preset: default_openai_compat_preset(),
            openai_compat_url: default_openai_compat_url(),
            openai_compat_model: String::new(),
            claude_cli_path: String::new(),
            claude_cli_model: default_claude_cli_model(),
            codex_cli_path: String::new(),
            codex_cli_model: default_codex_cli_model(),
            gemini_cli_path: String::new(),
            gemini_cli_model: default_gemini_cli_model(),
            ollama_url: "http://localhost:11434".to_string(),
            ollama_model: "safegrade-docente:latest".to_string(),
            ollama_timeout_secs: "120".to_string(),
            cloudflared_path: String::new(),
            cloudflared_protocol: "http2".to_string(),
            tunnel_provider: default_tunnel_provider(),
            default_pass_threshold: "60".to_string(),
            default_rounding: "0.25".to_string(),
            server_port: "3847".to_string(),
            theme: "system".to_string(),
            onboarding_completed: default_onboarding_completed(),
            backup_to_documents: false,
        }
    }
}

/// Sanitizes a user-supplied filename segment using an allowlist (`[A-Za-z0-9_-]`),
/// blocking path traversal, hidden leading dots, and reserved Windows device names.
pub fn sanitize_filename_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    let mut prev_underscore = false;

    for ch in raw.chars() {
        let mapped = if ch.is_ascii_alphanumeric() || ch == '-' {
            prev_underscore = false;
            ch
        } else {
            if prev_underscore {
                continue;
            }
            prev_underscore = true;
            '_'
        };
        out.push(mapped);
        if out.len() >= 48 {
            break;
        }
    }

    let trimmed = out.trim_matches(|c| c == '_' || c == '-').to_string();
    if trimmed.is_empty() {
        return "item".to_string();
    }

    let lower = trimmed.to_ascii_lowercase();
    let is_reserved = matches!(
        lower.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    );
    if is_reserved {
        format!("item_{trimmed}")
    } else {
        trimmed
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct StudentAnswer {
    #[serde(default)]
    pub selected_indices: Vec<usize>,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClientEvent {
    pub event: String,
    pub at: String,
    #[serde(default)]
    pub question_id: Option<String>,
    #[serde(default)]
    pub chars: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetworkInterfaceInfo {
    pub name: String,
    pub ip: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartSessionInput {
    pub exam_id: String,
    pub class_id: String,
    pub network_mode: NetworkMode,
    #[serde(default)]
    pub tunnel_provider: Option<String>,
    pub lan_ip: Option<String>,
    pub seb_quit_password: String,
    pub require_seb_header: bool,
    pub allow_auto_reauth: bool,
    #[serde(default)]
    pub allowed_run_languages: Vec<CodeLanguage>,
    #[serde(default = "default_true")]
    pub auto_close_on_expiry: bool,
    #[serde(default = "default_seb_kiosk_mode")]
    pub seb_kiosk_mode: String,
}

fn default_seb_kiosk_mode() -> String {
    "create_new_desktop".to_string()
}

fn default_connection_idle() -> String {
    "idle".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveStudentRow {
    pub id: String,
    pub session_id: String,
    pub student_id: Option<String>,
    pub student_last_name: String,
    pub student_first_name: String,
    pub status: SubmissionStatus,
    pub reauth_pending: bool,
    pub extra_minutes: i64,
    pub started_at: Option<String>,
    pub last_saved_at: Option<String>,
    pub submitted_at: Option<String>,
    #[serde(default)]
    pub theory_locked_at: Option<String>,
    pub answered_count: usize,
    pub total_questions: usize,
    pub client_events: Vec<ClientEvent>,
    pub pin_locked: bool,
    #[serde(default = "default_connection_idle")]
    pub connection_state: String,
    #[serde(default)]
    pub last_heartbeat_at: Option<String>,
    #[serde(default)]
    pub seconds_since_heartbeat: Option<i64>,
    pub closed_points: f64,
    pub open_code_points: f64,
    pub final_points: f64,
    pub max_points: f64,
    pub final_grade_tenths: Option<f64>,
    pub grading_status: GradingStatus,
    #[serde(default)]
    pub variant_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveSessionOverview {
    pub session: SessionRecord,
    pub server_running: bool,
    pub total_questions: usize,
    pub submissions: Vec<LiveStudentRow>,
    #[serde(default)]
    pub startup_warning: Option<String>,
    #[serde(default)]
    pub has_saved_quit_password: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OfflineAnswerDiff {
    pub question_id: String,
    pub question_number: usize,
    pub q_type: QuestionType,
    pub change_kind: String,
    pub previous_preview: String,
    pub incoming_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineImportPreview {
    pub session_id: String,
    pub submission_id: String,
    pub student_id: String,
    pub student_name: String,
    pub current_status: SubmissionStatus,
    pub client_created_at: String,
    pub effective_ends_at: String,
    pub is_after_deadline: bool,
    pub minutes_from_deadline: i64,
    pub diffs: Vec<OfflineAnswerDiff>,
    pub event_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradingProgressEvent {
    pub session_id: String,
    pub completed: usize,
    pub total: usize,
    pub current_student: String,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmissionDetailRecord {
    pub submission: SubmissionRecord,
    pub exam_title: String,
    pub class_name: String,
    pub grading_grid: ExamGradingGrid,
    pub questions: Vec<QuestionRecord>,
    pub answers: std::collections::HashMap<String, StudentAnswer>,
    pub client_events: Vec<ClientEvent>,
    pub grades: Vec<QuestionGradeRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateQuestionGradeInput {
    pub submission_id: String,
    pub question_id: String,
    pub points_awarded: f64,
    #[serde(default)]
    pub criteria_breakdown: Vec<CriterionBreakdown>,
    #[serde(default)]
    pub comment: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityExportSummary {
    pub bundle_dir: String,
    pub manifest_path: String,
    pub instructions_path: String,
    pub submission_count: usize,
    pub open_code_question_count: usize,
    pub prompt_for_antigravity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityImportPreview {
    pub session_id: String,
    pub matched_submissions: usize,
    pub missing_submission_ids: Vec<String>,
    pub extra_submission_ids: Vec<String>,
    pub reviewed_submission_names: Vec<String>,
    pub closed_questions_ignored: usize,
    pub clamped_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityImportResult {
    pub updated_submissions: usize,
    pub skipped_reviewed: usize,
    pub closed_questions_ignored: usize,
    pub clamped_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvironmentStatus {
    pub platform: String,
    pub cloudflared_found: bool,
    pub cloudflared_path: Option<String>,
    #[serde(default)]
    pub cloudflared_source: Option<String>,
    #[serde(default)]
    pub ssh_available: bool,
    #[serde(default)]
    pub ssh_path: Option<String>,
    pub agy_found: bool,
    pub agy_path: Option<String>,
    pub agy_authenticated: bool,
    pub agy_account: Option<String>,
    pub agy_models: Vec<String>,
    pub agy_error: Option<String>,
    pub ollama_installed: bool,
    pub ollama_reachable: bool,
    pub ollama_url: String,
    pub ollama_models: Vec<String>,
    pub ollama_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiImportProfile {
    #[serde(default)]
    pub custom_rules: String,
    #[serde(default = "default_true")]
    pub bold_means_correct: bool,
    #[serde(default = "default_true")]
    pub prefer_ai_fallback: bool,
    #[serde(default)]
    pub example_exam_ids: Vec<String>,
}

fn default_true() -> bool {
    true
}

impl Default for AiImportProfile {
    fn default() -> Self {
        Self {
            custom_rules: String::new(),
            bold_means_correct: true,
            prefer_ai_fallback: true,
            example_exam_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerateExamRequest {
    #[serde(default)]
    pub context_prompt: String,
    #[serde(default)]
    pub source_file_paths: Vec<String>,
    #[serde(default)]
    pub pasted_material: Option<String>,
    #[serde(default)]
    pub subject: String,
    pub duration_minutes: i64,
    pub closed_count: usize,
    pub open_count: usize,
    pub code_count: usize,
    #[serde(default = "default_variants_per_question")]
    pub variants_per_question: usize,
    #[serde(default)]
    pub code_language: Option<CodeLanguage>,
    #[serde(default = "default_difficulty")]
    pub difficulty: String,
    #[serde(default = "default_true")]
    pub include_solutions: bool,
    #[serde(default = "default_true")]
    pub include_rubric_criteria: bool,
    #[serde(default = "default_true")]
    pub allow_web_search: bool,
    #[serde(default)]
    pub pass_threshold_pct: Option<f64>,
    #[serde(default)]
    pub grade_rounding: Option<f64>,
    #[serde(default)]
    pub shuffle_questions: bool,
    #[serde(default)]
    pub shuffle_options: bool,
    #[serde(default)]
    pub lock_sections: bool,
    #[serde(default)]
    pub render_prompt_code_as_image: bool,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
}

fn default_difficulty() -> String {
    "intermedio".to_string()
}

fn default_variants_per_question() -> usize {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentExtractResult {
    pub markdown_text: String,
    pub source_kind: String,
    pub warnings: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassDocExportSummary {
    pub output_dir: String,
    pub exported_count: usize,
    pub format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiAuthorProgressEvent {
    pub tokens: usize,
    #[serde(default)]
    pub tokens_per_sec: f64,
    pub model: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProviderStatusItem {
    pub id: String,
    pub display_name: String,
    pub category: String,
    pub is_local: bool,
    pub configured: bool,
    pub ready: bool,
    pub active_model: String,
    pub available_models: Vec<String>,
    pub key_hint: Option<String>,
    pub detail: Option<String>,
    pub error: Option<String>,
    pub binary_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProviderTestResult {
    pub ok: bool,
    pub provider_id: String,
    pub message: String,
    pub models: Vec<String>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OllamaSetupProgressEvent {
    pub stage: String,
    pub percent: Option<u8>,
    pub completed_bytes: u64,
    pub total_bytes: Option<u64>,
    pub message: String,
}
