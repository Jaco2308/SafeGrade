pub mod queries;

use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;

use crate::error::AppError;

const SCHEMA_SQL: &str = include_str!("schema.sql");

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

impl Database {
    /// Opens a persistent SQLite database at `path`, enforcing 0700 directory and
    /// 0600 file permissions on Unix plus WAL/FK/busy_timeout pragmas.
    pub fn open_path(path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
            }
        }

        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;",
        )?;
        let pre_existing_data = has_existing_user_data_without_onboarding_key(&conn)?;
        conn.execute_batch(SCHEMA_SQL)?;
        if pre_existing_data {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('onboarding_completed', '1')
                 ON CONFLICT(key) DO UPDATE SET value = '1'",
                [],
            )?;
        }
        migrate_code_runner_columns(&conn)?;
        migrate_v030_session_columns(&conn)?;
        migrate_question_grades_ai_support(&conn)?;
        migrate_plaintext_seb_passwords(&conn)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if path.exists() {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            }
        }

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Opens an isolated in-memory database for unit tests.
    pub fn open_in_memory() -> Result<Self, AppError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        migrate_code_runner_columns(&conn)?;
        migrate_v030_session_columns(&conn)?;
        migrate_question_grades_ai_support(&conn)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Runs a blocking SQLite closure inside `tokio::task::spawn_blocking` with serialized
    /// connection access so concurrent HTTP requests never trigger `SQLITE_BUSY` or stall Tokio.
    pub async fn call<F, T>(&self, f: F) -> Result<T, AppError>
    where
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
        T: Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn
                .lock()
                .map_err(|_| AppError::Internal("Connessione database bloccata".into()))?;
            f(&mut guard)
        })
        .await
        .map_err(|e| AppError::Internal(format!("Task database interrotto: {e}")))?
    }

    #[cfg(test)]
    pub(crate) fn lock_conn_sync(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().expect("test db mutex")
    }
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, AppError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Additive idempotent migration adding client-side code runner columns to legacy databases.
fn migrate_code_runner_columns(conn: &Connection) -> Result<(), AppError> {
    if !table_has_column(conn, "questions", "allow_code_run")? {
        conn.execute(
            "ALTER TABLE questions ADD COLUMN allow_code_run INTEGER NOT NULL DEFAULT 1",
            [],
        )?;
    }
    if !table_has_column(conn, "questions", "code_setup_script")? {
        conn.execute(
            "ALTER TABLE questions ADD COLUMN code_setup_script TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "questions", "sample_stdin")? {
        conn.execute(
            "ALTER TABLE questions ADD COLUMN sample_stdin TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "sessions", "allowed_run_languages_json")? {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN allowed_run_languages_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    Ok(())
}

/// Additive idempotent migration adding `v0.3.0` session, exam, and submission columns.
fn migrate_v030_session_columns(conn: &Connection) -> Result<(), AppError> {
    if !table_has_column(conn, "sessions", "auto_close_on_expiry")? {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN auto_close_on_expiry INTEGER NOT NULL DEFAULT 1",
            [],
        )?;
    }
    if !table_has_column(conn, "sessions", "seb_kiosk_mode")? {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN seb_kiosk_mode TEXT NOT NULL DEFAULT 'create_new_desktop'",
            [],
        )?;
    }
    if !table_has_column(conn, "sessions", "tunnel_provider")? {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN tunnel_provider TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "exams", "lock_sections")? {
        conn.execute(
            "ALTER TABLE exams ADD COLUMN lock_sections INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !table_has_column(conn, "exams", "render_prompt_code_as_image")? {
        conn.execute(
            "ALTER TABLE exams ADD COLUMN render_prompt_code_as_image INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !table_has_column(conn, "questions", "variant_group_id")? {
        conn.execute(
            "ALTER TABLE questions ADD COLUMN variant_group_id TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "questions", "variant_label")? {
        conn.execute(
            "ALTER TABLE questions ADD COLUMN variant_label TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "submissions", "theory_locked_at")? {
        conn.execute("ALTER TABLE submissions ADD COLUMN theory_locked_at TEXT", [])?;
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, AppError> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        rusqlite::params![table],
        |r| r.get(0),
    )?;
    Ok(found > 0)
}

/// Detects an existing teacher database created prior to `v0.3.0` onboarding so we mark
/// `onboarding_completed = '1'` automatically and never interrupt existing users.
fn has_existing_user_data_without_onboarding_key(conn: &Connection) -> Result<bool, AppError> {
    if table_exists(conn, "settings")? {
        let has_key: i64 = conn.query_row(
            "SELECT COUNT(*) FROM settings WHERE key = 'onboarding_completed'",
            [],
            |r| r.get(0),
        )?;
        if has_key > 0 {
            return Ok(false);
        }
    }
    for tbl in ["classes", "exams", "sessions"] {
        if table_exists(conn, tbl)? {
            let count: i64 =
                conn.query_row(&format!("SELECT COUNT(*) FROM {tbl}"), [], |r| r.get(0))?;
            if count > 0 {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Atomically upgrades legacy `question_grades` tables whose CHECK constraint lacked `'ai'`
/// or lacked the `graded_by_detail` column, preserving 100% of existing rows and FK integrity.
fn migrate_question_grades_ai_support(conn: &Connection) -> Result<(), AppError> {
    let create_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'question_grades'",
            [],
            |r| r.get(0),
        )
        .ok();
    let Some(sql) = create_sql else {
        return Ok(());
    };
    let has_detail_col = table_has_column(conn, "question_grades", "graded_by_detail")?;
    let has_ai_check = sql.contains("'ai'");
    if has_detail_col && has_ai_check {
        return Ok(());
    }

    let detail_expr = if has_detail_col {
        "graded_by_detail"
    } else {
        "''"
    };

    conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
    let rebuild_res = (|| -> Result<(), AppError> {
        conn.execute_batch(&format!(
            "BEGIN IMMEDIATE;
             CREATE TABLE question_grades_new (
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
             INSERT INTO question_grades_new (
                 id, submission_id, question_id, points_awarded, max_points,
                 criteria_breakdown_json, comment, graded_by, graded_by_detail
             )
             SELECT id, submission_id, question_id, points_awarded, max_points,
                    criteria_breakdown_json, comment, graded_by, {detail_expr}
             FROM question_grades;
             DROP TABLE question_grades;
             ALTER TABLE question_grades_new RENAME TO question_grades;
             COMMIT;"
        ))?;
        Ok(())
    })();

    if rebuild_res.is_err() {
        let _ = conn.execute_batch("ROLLBACK;");
    }
    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    rebuild_res?;

    let fk_violations: i64 = conn
        .prepare("PRAGMA foreign_key_check(question_grades)")?
        .query_map([], |_| Ok(1i64))?
        .count() as i64;
    if fk_violations > 0 {
        return Err(AppError::Internal(
            "Verifica integrità chiavi esterne fallita dopo migrazione question_grades.".to_string(),
        ));
    }
    Ok(())
}

/// One-way migration scrubbing any legacy plaintext `sessions.seb_quit_password` rows
/// into `"sha256:<hex>"` without altering deterministic SEB XML or Config Keys.
fn migrate_plaintext_seb_passwords(conn: &Connection) -> Result<(), AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, seb_quit_password FROM sessions
         WHERE seb_quit_password != '' AND seb_quit_password NOT LIKE 'sha256:%'",
    )?;
    let legacy_rows: Vec<(String, String)> = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    for (id, plain) in legacy_rows {
        let encoded = crate::seb::encode_stored_seb_password_hash(&plain);
        conn.execute(
            "UPDATE sessions SET seb_quit_password = ?1 WHERE id = ?2",
            rusqlite::params![encoded, id],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        sanitize_filename_segment, CodeLanguage, ExamGradingGrid, ExamSnapshot, NetworkMode,
        QuestionType, RubricCriterion, SaveExamInput, SaveQuestionInput,
    };

    #[tokio::test]
    async fn test_schema_pragmas_and_default_settings() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("data").join("safegrade.db");
        let db = Database::open_path(&db_path).expect("open_path");

        let (journal_mode, fk, busy, settings) = db
            .call(|conn| {
                let journal: String =
                    conn.query_row("PRAGMA journal_mode;", [], |row| row.get(0))?;
                let fk: i64 = conn.query_row("PRAGMA foreign_keys;", [], |row| row.get(0))?;
                let busy: i64 = conn.query_row("PRAGMA busy_timeout;", [], |row| row.get(0))?;
                let settings = queries::get_settings(conn)?;
                Ok((journal, fk, busy, settings))
            })
            .await
            .expect("pragmas");

        assert_eq!(journal_mode.to_lowercase(), "wal");
        assert_eq!(fk, 1);
        assert_eq!(busy, 5000);
        assert_eq!(settings.ai_provider, "auto");
        assert_eq!(settings.onboarding_completed, "0");
        assert_eq!(settings.agy_model, "gemini-4-hydrogen-high");
        assert_eq!(settings.gemini_api_model, "gemini-2.5-flash");
        assert_eq!(settings.ollama_timeout_secs, "120");
        assert_eq!(settings.cloudflared_protocol, "http2");
        assert_eq!(settings.server_port, "3847");
        assert_eq!(settings.theme, "system");
    }

    #[cfg(unix)]
    #[test]
    fn test_db_file_permissions_unix() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("secure_db");
        let db_path = data_dir.join("safegrade.db");
        let _db = Database::open_path(&db_path).expect("open_path");

        let dir_mode = std::fs::metadata(&data_dir).unwrap().permissions().mode() & 0o777;
        let file_mode = std::fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);
    }

    #[tokio::test]
    async fn test_exam_grid_and_closed_criteria_invariant() {
        let db = Database::open_in_memory().expect("in_memory");
        let saved = db
            .call(|conn| {
                queries::save_exam_with_questions(
                    conn,
                    SaveExamInput {
                        id: None,
                        title: "Verifica Algoritmi".to_string(),
                        subject: "Informatica".to_string(),
                        duration_minutes: 60,
                        pass_threshold_pct: 60.0,
                        grade_rounding: 0.25,
                        shuffle_questions: false,
                        shuffle_options: false,
                        lock_sections: false,
                        render_prompt_code_as_image: false,
                        grading_grid: ExamGradingGrid::default(),
                        questions: vec![
                            SaveQuestionInput {
                                id: None,
                                q_type: QuestionType::Closed,
                                prompt_md: "Complessità ricerca binaria?".to_string(),
                                options: vec!["O(n)".to_string(), "O(log n)".to_string()],
                                correct_option_indices: vec![1],
                                code_language: None,
                                starter_code: None,
                                allow_code_run: true,
                                code_setup_script: String::new(),
                                sample_stdin: String::new(),
                                max_points: 2.0,
                                rubric: String::new(),
                                rubric_criteria: vec![RubricCriterion {
                                    id: "c_ignored".to_string(),
                                    label: "Should be stripped".to_string(),
                                    max_points: 2.0,
                                    description: String::new(),
                                }],
                                reference_solution: String::new(),
                                variant_group_id: String::new(),
                                variant_label: String::new(),
                            },
                            SaveQuestionInput {
                                id: None,
                                q_type: QuestionType::Code,
                                prompt_md: "Scrivi ricerca binaria".to_string(),
                                options: Vec::new(),
                                correct_option_indices: Vec::new(),
                                code_language: Some(CodeLanguage::Python),
                                starter_code: Some("def search(xs, target):\n    pass".to_string()),
                                allow_code_run: true,
                                code_setup_script: String::new(),
                                sample_stdin: String::new(),
                                max_points: 6.0,
                                rubric: "2pt firma, 4pt logica".to_string(),
                                rubric_criteria: vec![
                                    RubricCriterion {
                                        id: "c1".to_string(),
                                        label: "Firma".to_string(),
                                        max_points: 2.0,
                                        description: "Parametri corretti".to_string(),
                                    },
                                    RubricCriterion {
                                        id: "c2".to_string(),
                                        label: "Logica".to_string(),
                                        max_points: 4.0,
                                        description: "Gestisce intervallo".to_string(),
                                    },
                                ],
                                reference_solution: "def search(xs, target): ...".to_string(),
                                variant_group_id: String::new(),
                                variant_label: String::new(),
                            },
                        ],
                    },
                )
            })
            .await
            .expect("save exam");

        assert_eq!(saved.questions.len(), 2);
        assert!(saved.questions[0].rubric_criteria.is_empty());
        assert_eq!(saved.questions[1].rubric_criteria.len(), 2);
        assert_eq!(saved.grading_grid.closed_policy, "all_or_nothing");
    }

    #[tokio::test]
    async fn test_session_snapshot_survives_exam_edit_and_delete() {
        let db = Database::open_in_memory().expect("in_memory");
        let session_id = db
            .call(|conn| {
                let cls = queries::create_class(conn, "3A Informatica", "2026/2027")?;
                let exam = queries::save_exam_with_questions(
                    conn,
                    SaveExamInput {
                        id: None,
                        title: "Verifica SQL".to_string(),
                        subject: "Basi di Dati".to_string(),
                        duration_minutes: 50,
                        pass_threshold_pct: 60.0,
                        grade_rounding: 0.25,
                        shuffle_questions: false,
                        shuffle_options: false,
                        lock_sections: false,
                        render_prompt_code_as_image: false,
                        grading_grid: ExamGradingGrid::default(),
                        questions: vec![SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Open,
                            prompt_md: "Spiega la terza forma normale.".to_string(),
                            options: Vec::new(),
                            correct_option_indices: Vec::new(),
                            code_language: None,
                            starter_code: None,
                            allow_code_run: true,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 4.0,
                            rubric: "Definizione precisa".to_string(),
                            rubric_criteria: vec![RubricCriterion {
                                id: "c1".to_string(),
                                label: "Definizione".to_string(),
                                max_points: 4.0,
                                description: "Dipendenze transitive".to_string(),
                            }],
                            reference_solution: String::new(),
                            variant_group_id: String::new(),
                            variant_label: String::new(),
                        }],
                    },
                )?;

                let snapshot = ExamSnapshot {
                    exam_id: exam.id.clone(),
                    title: exam.title.clone(),
                    subject: exam.subject.clone(),
                    duration_minutes: exam.duration_minutes,
                    pass_threshold_pct: exam.pass_threshold_pct,
                    grade_rounding: exam.grade_rounding,
                    shuffle_questions: exam.shuffle_questions,
                    shuffle_options: exam.shuffle_options,
                    lock_sections: exam.lock_sections,
                    render_prompt_code_as_image: exam.render_prompt_code_as_image,
                    grading_grid: exam.grading_grid.clone(),
                    questions: exam.questions.clone(),
                };
                let sid = uuid::Uuid::new_v4().to_string();
                let now = chrono::Utc::now().to_rfc3339();
                conn.execute(
                    "INSERT INTO sessions (
                        id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                        exam_snapshot_json, session_token, hmac_secret, seb_quit_password,
                        seb_config_key, require_seb_header, allow_auto_reauth, network_mode,
                        access_url, status, duration_minutes, started_at, ends_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'sec', 'pw', 'ck', 1, 0, ?8, 'http://127.0.0.1:3847/exam/tok', 'live', 50, ?9, ?9)",
                    rusqlite::params![
                        sid,
                        exam.id,
                        cls.id,
                        exam.title,
                        cls.name,
                        serde_json::to_string(&snapshot)?,
                        "tok_snapshot_test",
                        NetworkMode::Localhost.as_str(),
                        now
                    ],
                )?;

                conn.execute("DELETE FROM exams WHERE id = ?1", [&exam.id])?;
                queries::delete_class(conn, &cls.id)?;
                Ok(sid)
            })
            .await
            .expect("setup snapshot");

        let (title_snap, class_snap, snapshot_json) = db
            .call(move |conn| {
                let row = conn.query_row(
                    "SELECT exam_title_snapshot, class_name_snapshot, exam_snapshot_json FROM sessions WHERE id = ?1",
                    [&session_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
                )?;
                Ok(row)
            })
            .await
            .expect("query snapshot");

        assert_eq!(title_snap, "Verifica SQL");
        assert_eq!(class_snap, "3A Informatica");
        let parsed: ExamSnapshot = serde_json::from_str(&snapshot_json).expect("valid snapshot");
        assert_eq!(parsed.questions.len(), 1);
        assert_eq!(parsed.questions[0].prompt_md, "Spiega la terza forma normale.");
    }

    #[tokio::test]
    async fn test_30_concurrent_submission_writes_no_sqlite_busy() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("concurrent.db");
        let db = Database::open_path(&db_path).expect("open_path");

        let (session_id, student_ids) = db
            .call(|conn| {
                let cls = queries::create_class(conn, "4B Sistemi", "2026/2027")?;
                let now = chrono::Utc::now().to_rfc3339();
                let mut sids = Vec::with_capacity(30);
                for idx in 0..30 {
                    let st_id = uuid::Uuid::new_v4().to_string();
                    conn.execute(
                        "INSERT INTO students (id, class_id, last_name, first_name, pin_code, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        rusqlite::params![
                            st_id,
                            cls.id,
                            format!("Studente{idx}"),
                            "Test",
                            format!("{:04}", 1000 + idx),
                            now
                        ],
                    )?;
                    sids.push(st_id);
                }

                let sess_id = uuid::Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO sessions (
                        id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                        exam_snapshot_json, session_token, hmac_secret, seb_quit_password,
                        network_mode, status, duration_minutes, started_at, ends_at
                    ) VALUES (?1, NULL, ?2, 'Verifica Concorrenza', '4B Sistemi', '{}', 'tok30', 'sec', 'pw', 'localhost', 'live', 60, ?3, ?3)",
                    rusqlite::params![sess_id, cls.id, now],
                )?;

                Ok((sess_id, sids))
            })
            .await
            .expect("seed 30 students");

        let mut handles = Vec::with_capacity(30);
        for (idx, student_id) in student_ids.into_iter().enumerate() {
            let db_clone = db.clone();
            let sess_clone = session_id.clone();
            handles.push(tokio::spawn(async move {
                db_clone
                    .call(move |conn| {
                        let sub_id = uuid::Uuid::new_v4().to_string();
                        let now = chrono::Utc::now().to_rfc3339();
                        conn.execute(
                            "INSERT INTO submissions (
                                id, session_id, student_id, student_last_name, student_first_name,
                                auth_token, status, submitted_at, final_points, max_points
                            ) VALUES (?1, ?2, ?3, ?4, 'Test', ?5, 'submitted', ?6, 8.0, 10.0)",
                            rusqlite::params![
                                sub_id,
                                sess_clone,
                                student_id,
                                format!("Studente{idx}"),
                                format!("auth_{idx}"),
                                now
                            ],
                        )?;
                        Ok(())
                    })
                    .await
            }));
        }

        for handle in handles {
            let res = handle.await.expect("join handle");
            assert!(res.is_ok(), "concurrent write failed: {res:?}");
        }

        let count: i64 = db
            .call(move |conn| {
                let c = conn.query_row(
                    "SELECT COUNT(*) FROM submissions WHERE session_id = ?1",
                    [&session_id],
                    |r| r.get(0),
                )?;
                Ok(c)
            })
            .await
            .expect("count submissions");
        assert_eq!(count, 30);
    }

    #[tokio::test]
    async fn test_delete_closed_session_cascades_and_blocks_live() {
        let db = Database::open_in_memory().expect("in_memory");
        let (session_id, submission_id) = db
            .call(|conn| {
                let cls = queries::create_class(conn, "5A Informatica", "2026/2027")?;
                let st = queries::create_student(conn, &cls.id, "Bianchi", "Luca")?;
                let now = chrono::Utc::now().to_rfc3339();
                let sid = uuid::Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO sessions (
                        id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                        exam_snapshot_json, session_token, hmac_secret, seb_quit_password,
                        network_mode, status, duration_minutes, started_at, ends_at
                    ) VALUES (?1, NULL, ?2, 'Verifica Test', '5A Informatica', '{}', 'tok_del_test', 'sec', 'pw', 'localhost', 'live', 60, ?3, ?3)",
                    rusqlite::params![sid, cls.id, now],
                )?;

                let sub_id = uuid::Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO submissions (
                        id, session_id, student_id, student_last_name, student_first_name,
                        auth_token, status, submitted_at, final_points, max_points
                    ) VALUES (?1, ?2, ?3, ?4, ?5, 'auth_del', 'submitted', ?6, 4.0, 4.0)",
                    rusqlite::params![sub_id, sid, st.id, st.last_name, st.first_name, now],
                )?;

                conn.execute(
                    "INSERT INTO question_grades (
                        id, submission_id, question_id, points_awarded, max_points,
                        criteria_breakdown_json, comment, graded_by
                    ) VALUES (?1, ?2, 'q1', 4.0, 4.0, '[]', 'Ottimo', 'teacher')",
                    rusqlite::params![uuid::Uuid::new_v4().to_string(), sub_id],
                )?;

                Ok((sid, sub_id))
            })
            .await
            .expect("seed live session");

        let sid_live = session_id.clone();
        let live_err = db
            .call(move |conn| queries::delete_closed_session(conn, &sid_live))
            .await
            .expect_err("live session must not be deleted");
        assert!(matches!(live_err, AppError::Validation(_)));

        let sid_close = session_id.clone();
        let sub_check = submission_id.clone();
        let (sub_count, grade_count, sess_count) = db
            .call(move |conn| {
                queries::close_session(conn, &sid_close)?;
                queries::delete_closed_session(conn, &sid_close)?;

                let sess_c: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sessions WHERE id = ?1",
                    [&sid_close],
                    |r| r.get(0),
                )?;
                let sub_c: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM submissions WHERE session_id = ?1",
                    [&sid_close],
                    |r| r.get(0),
                )?;
                let grade_c: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM question_grades WHERE submission_id = ?1",
                    [&sub_check],
                    |r| r.get(0),
                )?;
                Ok((sub_c, grade_c, sess_c))
            })
            .await
            .expect("delete closed session");

        assert_eq!(sess_count, 0);
        assert_eq!(sub_count, 0);
        assert_eq!(grade_count, 0);

        let missing_err = db
            .call(move |conn| queries::delete_closed_session(conn, "missing-session-id"))
            .await
            .expect_err("missing session should return NotFound");
        assert!(matches!(missing_err, AppError::NotFound(_)));
    }

    #[test]
    fn test_sanitize_filename_segment_security() {
        assert_eq!(sanitize_filename_segment("../../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize_filename_segment("...hidden"), "hidden");
        assert_eq!(sanitize_filename_segment("Rossi Mario"), "Rossi_Mario");
        assert_eq!(sanitize_filename_segment("CON"), "item_CON");
        assert_eq!(sanitize_filename_segment("///"), "item");
    }

    #[test]
    fn test_legacy_plaintext_seb_password_migrated_on_open() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("legacy_seb.db");
        {
            let db = Database::open_path(&db_path).expect("open1");
            let conn = db.lock_conn_sync();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO sessions (
                    id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                    exam_snapshot_json, session_token, hmac_secret, seb_quit_password,
                    network_mode, status, duration_minutes, started_at, ends_at
                ) VALUES ('legacy-s1', NULL, NULL, 'Verifica', '3A', '{}', 'tok_legacy', 'sec', 'PlainLegacyPass', 'localhost', 'closed', 60, ?1, ?1)",
                rusqlite::params![now],
            )
            .expect("seed legacy plaintext row");
        }

        let reopened = Database::open_path(&db_path).expect("reopen");
        let conn = reopened.lock_conn_sync();
        let stored: String = conn
            .query_row(
                "SELECT seb_quit_password FROM sessions WHERE id = 'legacy-s1'",
                [],
                |r| r.get(0),
            )
            .expect("query migrated row");
        assert!(stored.starts_with("sha256:"));
        assert!(!stored.contains("PlainLegacyPass"));
        assert_eq!(
            stored,
            crate::seb::encode_stored_seb_password_hash("PlainLegacyPass")
        );
    }

    #[test]
    fn test_migrate_legacy_db_adds_code_runner_columns() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("legacy_runner.db");
        {
            let conn = Connection::open(&db_path).expect("raw sqlite open");
            conn.execute_batch(
                "CREATE TABLE exams (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    subject TEXT NOT NULL DEFAULT '',
                    duration_minutes INTEGER NOT NULL,
                    pass_threshold_pct REAL NOT NULL DEFAULT 60.0,
                    grade_rounding REAL NOT NULL DEFAULT 0.25,
                    shuffle_questions INTEGER NOT NULL DEFAULT 0,
                    shuffle_options INTEGER NOT NULL DEFAULT 0,
                    grading_grid_json TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE questions (
                    id TEXT PRIMARY KEY,
                    exam_id TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    q_type TEXT NOT NULL,
                    prompt_md TEXT NOT NULL,
                    options_json TEXT NOT NULL DEFAULT '[]',
                    correct_option_indices_json TEXT NOT NULL DEFAULT '[]',
                    code_language TEXT,
                    starter_code TEXT,
                    max_points REAL NOT NULL,
                    rubric TEXT NOT NULL DEFAULT '',
                    rubric_criteria_json TEXT NOT NULL DEFAULT '[]',
                    reference_solution TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY,
                    exam_id TEXT,
                    class_id TEXT,
                    exam_title_snapshot TEXT NOT NULL,
                    class_name_snapshot TEXT NOT NULL,
                    exam_snapshot_json TEXT NOT NULL,
                    session_token TEXT NOT NULL UNIQUE,
                    hmac_secret TEXT NOT NULL,
                    seb_quit_password TEXT NOT NULL,
                    seb_config_key TEXT NOT NULL DEFAULT '',
                    require_seb_header INTEGER NOT NULL DEFAULT 1,
                    allow_auto_reauth INTEGER NOT NULL DEFAULT 0,
                    network_mode TEXT NOT NULL,
                    access_url TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL,
                    duration_minutes INTEGER NOT NULL,
                    started_at TEXT NOT NULL,
                    ends_at TEXT NOT NULL,
                    ended_at TEXT
                );
                INSERT INTO exams (id, title, subject, duration_minutes, created_at, updated_at)
                VALUES ('e1', 'Legacy', 'Info', 60, '2026-01-01', '2026-01-01');
                INSERT INTO questions (id, exam_id, position, q_type, prompt_md, code_language, max_points)
                VALUES ('q1', 'e1', 1, 'code', 'Scrivi C', 'c', 5.0);",
            )
            .expect("seed legacy schema");
        }

        let migrated = Database::open_path(&db_path).expect("open migrated");
        let conn = migrated.lock_conn_sync();
        let exam = queries::get_exam(&conn, "e1").expect("read migrated exam");
        assert_eq!(exam.questions.len(), 1);
        assert_eq!(exam.questions[0].code_language, Some(CodeLanguage::C));
        assert!(exam.questions[0].allow_code_run);
        assert_eq!(exam.questions[0].code_setup_script, "");
        assert_eq!(exam.questions[0].sample_stdin, "");

        let summaries = queries::list_exams(&conn).expect("list exams");
        assert_eq!(summaries[0].code_languages, vec![CodeLanguage::C]);
    }

    #[test]
    fn test_migrate_legacy_question_grades_and_onboarding_preserves_rows() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("legacy_v021.db");
        {
            let conn = Connection::open(&db_path).expect("raw sqlite");
            conn.execute_batch(
                "CREATE TABLE classes (id TEXT PRIMARY KEY, name TEXT NOT NULL, academic_year TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
                 CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, exam_id TEXT, class_id TEXT,
                    exam_title_snapshot TEXT NOT NULL, class_name_snapshot TEXT NOT NULL,
                    exam_snapshot_json TEXT NOT NULL, session_token TEXT NOT NULL UNIQUE,
                    hmac_secret TEXT NOT NULL, seb_quit_password TEXT NOT NULL,
                    seb_config_key TEXT NOT NULL DEFAULT '', require_seb_header INTEGER NOT NULL DEFAULT 1,
                    allow_auto_reauth INTEGER NOT NULL DEFAULT 0, allowed_run_languages_json TEXT NOT NULL DEFAULT '[]',
                    network_mode TEXT NOT NULL, access_url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
                    duration_minutes INTEGER NOT NULL, started_at TEXT NOT NULL, ends_at TEXT NOT NULL, ended_at TEXT
                 );
                 CREATE TABLE submissions (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    student_id TEXT, student_last_name TEXT NOT NULL, student_first_name TEXT NOT NULL,
                    auth_token TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
                    reauth_pending INTEGER NOT NULL DEFAULT 0, reauth_approved_once INTEGER NOT NULL DEFAULT 0,
                    extra_minutes INTEGER NOT NULL DEFAULT 0, question_order_json TEXT NOT NULL DEFAULT '[]',
                    option_orders_json TEXT NOT NULL DEFAULT '{}', answers_json TEXT NOT NULL DEFAULT '{}',
                    client_events_json TEXT NOT NULL DEFAULT '[]', started_at TEXT, last_saved_at TEXT, submitted_at TEXT,
                    closed_points REAL NOT NULL DEFAULT 0.0, open_code_points REAL NOT NULL DEFAULT 0.0,
                    final_points REAL NOT NULL DEFAULT 0.0, max_points REAL NOT NULL DEFAULT 0.0,
                    final_grade_tenths REAL, feedback_summary TEXT NOT NULL DEFAULT '',
                    grading_status TEXT NOT NULL DEFAULT 'ungraded'
                 );
                 CREATE TABLE question_grades (
                    id TEXT PRIMARY KEY,
                    submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
                    question_id TEXT NOT NULL,
                    points_awarded REAL NOT NULL DEFAULT 0.0,
                    max_points REAL NOT NULL,
                    criteria_breakdown_json TEXT NOT NULL DEFAULT '[]',
                    comment TEXT NOT NULL DEFAULT '',
                    graded_by TEXT NOT NULL CHECK (graded_by IN ('auto', 'ollama', 'antigravity', 'teacher')),
                    UNIQUE(submission_id, question_id)
                 );
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO settings (key, value) VALUES ('ai_provider', 'agy');
                 INSERT INTO classes (id, name, academic_year, created_at) VALUES ('c1', '5A', '2026', '2026-01-01');
                 INSERT INTO sessions (id, exam_title_snapshot, class_name_snapshot, exam_snapshot_json, session_token, hmac_secret, seb_quit_password, network_mode, status, duration_minutes, started_at, ends_at)
                 VALUES ('s1', 'Verifica', '5A', '{}', 'tok', 'hmac', 'sha256:00', 'localhost', 'closed', 60, '2026-01-01', '2026-01-01');
                 INSERT INTO submissions (id, session_id, student_last_name, student_first_name, status)
                 VALUES ('sub1', 's1', 'Rossi', 'Mario', 'submitted');
                 INSERT INTO question_grades (id, submission_id, question_id, points_awarded, max_points, comment, graded_by)
                 VALUES ('g1', 'sub1', 'q1', 3.5, 4.0, 'Bene', 'ollama');",
            )
            .expect("seed legacy v021");
        }

        let migrated = Database::open_path(&db_path).expect("open migrated");
        let conn = migrated.lock_conn_sync();
        let settings = queries::get_settings(&conn).expect("settings");
        assert_eq!(settings.ai_provider, "agy");
        assert_eq!(settings.onboarding_completed, "1");

        // Legacy row preserved intact
        let pts: f64 = conn
            .query_row("SELECT points_awarded FROM question_grades WHERE id = 'g1'", [], |r| r.get(0))
            .expect("legacy grade preserved");
        assert_eq!(pts, 3.5);

        // New 'ai' graded_by + graded_by_detail accepted cleanly
        conn.execute(
            "INSERT INTO question_grades (id, submission_id, question_id, points_awarded, max_points, comment, graded_by, graded_by_detail)
             VALUES ('g2', 'sub1', 'q2', 4.0, 4.0, 'Ottimo', 'ai', 'gemini_api')",
            [],
        )
        .expect("insert ai grade");
    }
}
