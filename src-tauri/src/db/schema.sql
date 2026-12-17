CREATE TABLE IF NOT EXISTS classes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    academic_year TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
    last_name TEXT NOT NULL,
    first_name TEXT NOT NULL,
    pin_code TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_students_class_id ON students(class_id);

CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    duration_minutes INTEGER NOT NULL,
    pass_threshold_pct REAL NOT NULL DEFAULT 60.0,
    grade_rounding REAL NOT NULL DEFAULT 0.25,
    shuffle_questions INTEGER NOT NULL DEFAULT 0,
    shuffle_options INTEGER NOT NULL DEFAULT 0,
    lock_sections INTEGER NOT NULL DEFAULT 0,
    render_prompt_code_as_image INTEGER NOT NULL DEFAULT 0,
    grading_grid_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    q_type TEXT NOT NULL CHECK (q_type IN ('closed', 'open', 'code')),
    prompt_md TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]',
    correct_option_indices_json TEXT NOT NULL DEFAULT '[]',
    code_language TEXT,
    starter_code TEXT,
    allow_code_run INTEGER NOT NULL DEFAULT 1,
    code_setup_script TEXT NOT NULL DEFAULT '',
    sample_stdin TEXT NOT NULL DEFAULT '',
    max_points REAL NOT NULL,
    rubric TEXT NOT NULL DEFAULT '',
    rubric_criteria_json TEXT NOT NULL DEFAULT '[]',
    reference_solution TEXT NOT NULL DEFAULT '',
    variant_group_id TEXT NOT NULL DEFAULT '',
    variant_label TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_questions_exam_id ON questions(exam_id);

CREATE TABLE IF NOT EXISTS exam_assets (
    id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
    sha256 TEXT NOT NULL,
    bytes BLOB NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exam_assets_exam_id ON exam_assets(exam_id);

CREATE TABLE IF NOT EXISTS session_assets (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
    bytes BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_assets_session_id ON session_assets(session_id);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL,
    class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
    exam_title_snapshot TEXT NOT NULL,
    class_name_snapshot TEXT NOT NULL,
    exam_snapshot_json TEXT NOT NULL,
    session_token TEXT NOT NULL UNIQUE,
    hmac_secret TEXT NOT NULL,
    seb_quit_password TEXT NOT NULL,
    seb_config_key TEXT NOT NULL DEFAULT '',
    require_seb_header INTEGER NOT NULL DEFAULT 1,
    allow_auto_reauth INTEGER NOT NULL DEFAULT 0,
    allowed_run_languages_json TEXT NOT NULL DEFAULT '[]',
    auto_close_on_expiry INTEGER NOT NULL DEFAULT 1,
    seb_kiosk_mode TEXT NOT NULL DEFAULT 'create_new_desktop',
    network_mode TEXT NOT NULL CHECK (network_mode IN ('tunnel', 'lan', 'localhost')),
    tunnel_provider TEXT NOT NULL DEFAULT '',
    access_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('live', 'closed')),
    duration_minutes INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    ended_at TEXT
);

CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    student_id TEXT REFERENCES students(id) ON DELETE SET NULL,
    student_last_name TEXT NOT NULL,
    student_first_name TEXT NOT NULL,
    auth_token TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (
        status IN (
            'not_started',
            'in_progress',
            'submitted',
            'late',
            'offline_imported',
            'force_submitted'
        )
    ),
    reauth_pending INTEGER NOT NULL DEFAULT 0,
    reauth_approved_once INTEGER NOT NULL DEFAULT 0,
    extra_minutes INTEGER NOT NULL DEFAULT 0,
    question_order_json TEXT NOT NULL DEFAULT '[]',
    option_orders_json TEXT NOT NULL DEFAULT '{}',
    answers_json TEXT NOT NULL DEFAULT '{}',
    client_events_json TEXT NOT NULL DEFAULT '[]',
    theory_locked_at TEXT,
    started_at TEXT,
    last_saved_at TEXT,
    submitted_at TEXT,
    closed_points REAL NOT NULL DEFAULT 0.0,
    open_code_points REAL NOT NULL DEFAULT 0.0,
    final_points REAL NOT NULL DEFAULT 0.0,
    max_points REAL NOT NULL DEFAULT 0.0,
    final_grade_tenths REAL,
    feedback_summary TEXT NOT NULL DEFAULT '',
    grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (
        grading_status IN ('ungraded', 'ai_graded', 'reviewed')
    ),
    UNIQUE(session_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_submissions_session ON submissions(session_id);

CREATE TABLE IF NOT EXISTS question_grades (
    id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL,
    points_awarded REAL NOT NULL DEFAULT 0.0,
    max_points REAL NOT NULL,
    criteria_breakdown_json TEXT NOT NULL DEFAULT '[]',
    comment TEXT NOT NULL DEFAULT '',
    graded_by TEXT NOT NULL CHECK (graded_by IN ('auto', 'ollama', 'antigravity', 'ai', 'teacher')),
    graded_by_detail TEXT NOT NULL DEFAULT '',
    UNIQUE(submission_id, question_id)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
    ('ai_provider', 'auto'),
    ('agy_path', ''),
    ('agy_model', 'gemini-4-hydrogen-high'),
    ('gemini_api_model', 'gemini-2.5-flash'),
    ('openai_api_model', 'gpt-4.1-mini'),
    ('anthropic_api_model', 'claude-sonnet-4-6'),
    ('openai_compat_preset', 'colibri'),
    ('openai_compat_url', 'http://127.0.0.1:8080/v1'),
    ('openai_compat_model', ''),
    ('claude_cli_path', ''),
    ('claude_cli_model', 'sonnet'),
    ('codex_cli_path', ''),
    ('codex_cli_model', 'o4-mini'),
    ('gemini_cli_path', ''),
    ('gemini_cli_model', 'gemini-2.5-pro'),
    ('ollama_url', 'http://localhost:11434'),
    ('ollama_model', 'safegrade-docente:latest'),
    ('ollama_timeout_secs', '120'),
    ('cloudflared_path', ''),
    ('cloudflared_protocol', 'http2'),
    ('tunnel_provider', 'auto'),
    ('default_pass_threshold', '60'),
    ('default_rounding', '0.25'),
    ('server_port', '3847'),
    ('theme', 'system'),
    ('onboarding_completed', '0'),
    ('backup_to_documents', '0'),
    ('ai_import_profile_json', '{}');
