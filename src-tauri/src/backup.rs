use std::collections::HashMap;
use std::path::PathBuf;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::db::queries;
use crate::error::AppError;
use crate::grading;
use crate::models::{
    sanitize_filename_segment, ClientEvent, OfflineAnswerDiff, OfflineImportPreview, QuestionType,
    StudentAnswer, SubmissionRecord, SubmissionStatus,
};

type HmacSha256 = Hmac<Sha256>;

const CONSEGNA_FORMAT_V2: &str = "safegrade-consegna-v2";
const MAX_CONSEGNA_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsegnaEnvelopeV2 {
    pub format: String,
    pub payload_b64: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsegnaPayloadV2 {
    pub version: u32,
    pub session_token: String,
    pub student_id: String,
    pub submission_id: String,
    pub answers: HashMap<String, StudentAnswer>,
    #[serde(default)]
    pub client_events: Vec<ClientEvent>,
    #[serde(default)]
    pub theory_locked_at: Option<String>,
    pub client_created_at: String,
}

pub fn hmac_sha256_hex(secret_key: &str, message: &str) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret_key.as_bytes()).expect("HMAC accepts any key length");
    mac.update(message.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn derive_submission_hmac_key(
    session_hmac_secret: &str,
    session_id: &str,
    submission_id: &str,
) -> String {
    let message = format!("{session_id}:{submission_id}");
    hmac_sha256_hex(session_hmac_secret, &message)
}

pub fn sign_payload_b64(submission_hmac_key: &str, payload_b64: &str) -> String {
    hmac_sha256_hex(submission_hmac_key, payload_b64)
}

fn verify_signature_const_time(expected_hex: &str, provided_hex: &str) -> bool {
    let a = Sha256::digest(expected_hex.trim().to_ascii_lowercase().as_bytes());
    let b = Sha256::digest(provided_hex.trim().to_ascii_lowercase().as_bytes());
    bool::from(a.as_slice().ct_eq(b.as_slice()))
}

struct VerifiedConsegna {
    payload: ConsegnaPayloadV2,
    student_name: String,
    current_status: SubmissionStatus,
    existing_answers: HashMap<String, StudentAnswer>,
    effective_ends_at_dt: DateTime<Utc>,
    effective_ends_at_iso: String,
    client_created_at_dt: Option<DateTime<Utc>>,
}

fn verify_and_decode_consegna(
    conn: &Connection,
    session_id: &str,
    raw_json: &str,
) -> Result<VerifiedConsegna, AppError> {
    if raw_json.len() > MAX_CONSEGNA_BYTES {
        return Err(AppError::Validation(
            "Il file .consegna supera la dimensione massima di 2 MB.".to_string(),
        ));
    }

    let envelope: ConsegnaEnvelopeV2 = serde_json::from_str(raw_json).map_err(|_| {
        AppError::Validation("Formato file .consegna non valido (atteso envelope v2).".to_string())
    })?;

    if envelope.format != CONSEGNA_FORMAT_V2 {
        return Err(AppError::Validation(
            "Versione .consegna non supportata (richiesto safegrade-consegna-v2).".to_string(),
        ));
    }

    let payload_bytes = BASE64_STANDARD
        .decode(envelope.payload_b64.trim())
        .map_err(|_| {
            AppError::Validation("Payload Base64 del file .consegna corrotto.".to_string())
        })?;
    let payload: ConsegnaPayloadV2 = serde_json::from_slice(&payload_bytes).map_err(|_| {
        AppError::Validation("Contenuto JSON del file .consegna non valido.".to_string())
    })?;

    if payload.version != 2 {
        return Err(AppError::Validation(
            "Versione payload .consegna non supportata.".to_string(),
        ));
    }

    let internal = queries::get_session_internal_by_id(conn, session_id)?;
    if !queries::constant_time_eq_str(&internal.record.session_token, &payload.session_token) {
        return Err(AppError::Validation(
            "Firma non valida: il file .consegna appartiene a un’altra sessione.".to_string(),
        ));
    }

    let sub_row = conn
        .query_row(
            "SELECT student_id, student_last_name, student_first_name, status, extra_minutes, answers_json
             FROM submissions
             WHERE id = ?1 AND session_id = ?2",
            params![payload.submission_id, session_id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| {
            AppError::Validation(
                "Consegna corrispondente non trovata in questa sessione.".to_string(),
            )
        })?;

    if sub_row.0.as_deref() != Some(payload.student_id.as_str()) {
        return Err(AppError::Validation(
            "Firma non valida: lo studente indicato non corrisponde alla consegna.".to_string(),
        ));
    }

    let hmac_key = derive_submission_hmac_key(
        &internal.hmac_secret,
        &internal.record.id,
        &payload.submission_id,
    );
    let expected_sig = sign_payload_b64(&hmac_key, envelope.payload_b64.trim());
    if !verify_signature_const_time(&expected_sig, &envelope.signature) {
        return Err(AppError::Validation(
            "Firma non valida: file manomesso o appartenente a un’altra sessione.".to_string(),
        ));
    }

    queries::validate_answers_against_snapshot(&internal.snapshot, &payload.answers)?;

    let current_status =
        SubmissionStatus::from_str(&sub_row.3).unwrap_or(SubmissionStatus::NotStarted);
    let existing_answers: HashMap<String, StudentAnswer> = serde_json::from_str(&sub_row.5)?;
    let (effective_ends_at_dt, effective_ends_at_iso) =
        queries::compute_effective_ends_at(&internal.record.ends_at, sub_row.4)?;
    let client_created_at_dt = DateTime::parse_from_rfc3339(&payload.client_created_at)
        .ok()
        .map(|dt| dt.with_timezone(&Utc));

    Ok(VerifiedConsegna {
        payload,
        student_name: format!("{} {}", sub_row.1, sub_row.2),
        current_status,
        existing_answers,
        effective_ends_at_dt,
        effective_ends_at_iso,
        client_created_at_dt,
    })
}

fn summarize_answer(q_type: &QuestionType, ans: Option<&StudentAnswer>) -> String {
    let Some(a) = ans else {
        return String::new();
    };
    match q_type {
        QuestionType::Closed => {
            if a.selected_indices.is_empty() {
                String::new()
            } else {
                let mut idxs = a.selected_indices.clone();
                idxs.sort_unstable();
                idxs.dedup();
                idxs.into_iter()
                    .map(|i| format!("#{}", i + 1))
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        }
        QuestionType::Open | QuestionType::Code => {
            let trimmed = a.text.trim();
            if trimmed.chars().count() > 80 {
                let head: String = trimmed.chars().take(77).collect();
                format!("{head}…")
            } else {
                trimmed.to_string()
            }
        }
    }
}

fn answers_equal(q_type: &QuestionType, a: Option<&StudentAnswer>, b: Option<&StudentAnswer>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => match q_type {
            QuestionType::Closed => {
                let mut sx = x.selected_indices.clone();
                sx.sort_unstable();
                sx.dedup();
                let mut sy = y.selected_indices.clone();
                sy.sort_unstable();
                sy.dedup();
                sx == sy
            }
            QuestionType::Open | QuestionType::Code => x.text.trim() == y.text.trim(),
        },
        (Some(x), None) | (None, Some(x)) => match q_type {
            QuestionType::Closed => x.selected_indices.is_empty(),
            QuestionType::Open | QuestionType::Code => x.text.trim().is_empty(),
        },
    }
}

pub fn preview_offline_submission(
    conn: &Connection,
    session_id: &str,
    raw_json: &str,
) -> Result<OfflineImportPreview, AppError> {
    let verified = verify_and_decode_consegna(conn, session_id, raw_json)?;
    let internal = queries::get_session_internal_by_id(conn, session_id)?;

    let q_order = queries::load_submission_question_order(conn, &verified.payload.submission_id)?;
    let assigned_questions =
        queries::assigned_questions_for_submission(&internal.snapshot, &q_order);
    let mut diffs = Vec::new();
    for (idx, q) in assigned_questions.iter().enumerate() {
        let prev = verified.existing_answers.get(&q.id);
        let inc = verified.payload.answers.get(&q.id);
        let prev_empty = answers_equal(&q.q_type, prev, None);
        let inc_empty = answers_equal(&q.q_type, inc, None);
        let change_kind = if answers_equal(&q.q_type, prev, inc) {
            "unchanged"
        } else if prev_empty && !inc_empty {
            "added"
        } else if !prev_empty && inc_empty {
            "removed"
        } else {
            "modified"
        };

        diffs.push(OfflineAnswerDiff {
            question_id: q.id.clone(),
            question_number: idx + 1,
            q_type: q.q_type.clone(),
            change_kind: change_kind.to_string(),
            previous_preview: summarize_answer(&q.q_type, prev),
            incoming_preview: summarize_answer(&q.q_type, inc),
        });
    }

    let (is_after_deadline, minutes_from_deadline) = match verified.client_created_at_dt {
        Some(created_dt) => {
            let diff_mins = (created_dt - verified.effective_ends_at_dt).num_minutes();
            (created_dt > verified.effective_ends_at_dt, diff_mins)
        }
        None => (false, 0),
    };

    Ok(OfflineImportPreview {
        session_id: session_id.to_string(),
        submission_id: verified.payload.submission_id,
        student_id: verified.payload.student_id,
        student_name: verified.student_name,
        current_status: verified.current_status,
        client_created_at: verified.payload.client_created_at,
        effective_ends_at: verified.effective_ends_at_iso,
        is_after_deadline,
        minutes_from_deadline,
        diffs,
        event_count: verified.payload.client_events.len(),
    })
}

pub fn import_offline_submission(
    conn: &mut Connection,
    session_id: &str,
    raw_json: &str,
) -> Result<SubmissionRecord, AppError> {
    let verified = verify_and_decode_consegna(conn, session_id, raw_json)?;
    let internal = queries::get_session_internal_by_id(conn, session_id)?;
    let submission_id = verified.payload.submission_id.clone();

    let mut bounded_events: Vec<ClientEvent> = verified
        .payload
        .client_events
        .into_iter()
        .filter(|e| {
            matches!(
                e.event.as_str(),
                "visibility_hidden"
                    | "window_blur"
                    | "paste_event"
                    | "page_reload"
                    | "reauth_completed"
                    | "pin_lockout"
                    | "sleep_resume"
                    | "connection_restored"
                    | "copy_blocked"
                    | "section_locked"
            )
        })
        .collect();
    if bounded_events.len() > queries::MAX_CLIENT_EVENTS {
        let excess = bounded_events.len() - queries::MAX_CLIENT_EVENTS;
        bounded_events.drain(0..excess);
    }

    let answers_json = serde_json::to_string(&verified.payload.answers)?;
    let events_json = serde_json::to_string(&bounded_events)?;
    let now_iso = Utc::now().to_rfc3339();

    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE submissions
         SET status = 'offline_imported',
             auth_token = '',
             answers_json = ?1,
             client_events_json = ?2,
             theory_locked_at = COALESCE(theory_locked_at, ?3),
             last_saved_at = ?4,
             submitted_at = COALESCE(submitted_at, ?4),
             reauth_pending = 0,
             reauth_approved_once = 0
         WHERE id = ?5 AND session_id = ?6",
        params![
            answers_json,
            events_json,
            verified.payload.theory_locked_at,
            now_iso,
            submission_id,
            session_id
        ],
    )?;
    grading::auto_grade_closed_questions(
        &tx,
        &submission_id,
        &internal.snapshot,
        &verified.payload.answers,
    )?;
    tx.commit()?;

    let mut all = queries::list_session_submissions(conn, session_id)?;
    let rec = all
        .drain(..)
        .find(|s| s.id == submission_id)
        .ok_or_else(|| AppError::NotFound("Consegna importata non trovata.".to_string()))?;

    let also_docs = queries::get_settings(conn)
        .map(|s| s.backup_to_documents)
        .unwrap_or(false);
    write_best_effort_submission_json_with_config(
        None,
        also_docs,
        &internal.record.id,
        &rec.id,
        &rec.student_last_name,
        &rec.student_first_name,
        &rec.submitted_at.clone().unwrap_or(now_iso),
        rec.status.as_str(),
        rec.closed_points,
        rec.max_points,
        &verified.payload.answers,
        &bounded_events,
    );

    Ok(rec)
}

pub fn import_offline_submission_with_backup_dir(
    conn: &mut Connection,
    session_id: &str,
    raw_json: &str,
    data_dir: &std::path::Path,
) -> Result<SubmissionRecord, AppError> {
    let rec = import_offline_submission(conn, session_id, raw_json)?;
    let internal = queries::get_session_internal_by_id(conn, session_id)?;
    let verified = verify_and_decode_consegna(conn, session_id, raw_json)?;
    let bounded_events: Vec<ClientEvent> = verified
        .payload
        .client_events
        .into_iter()
        .take(queries::MAX_CLIENT_EVENTS)
        .collect();
    write_best_effort_submission_json_with_config(
        Some(data_dir),
        false,
        &internal.record.id,
        &rec.id,
        &rec.student_last_name,
        &rec.student_first_name,
        &rec.submitted_at.clone().unwrap_or_else(|| Utc::now().to_rfc3339()),
        rec.status.as_str(),
        rec.closed_points,
        rec.max_points,
        &verified.payload.answers,
        &bounded_events,
    );
    Ok(rec)
}

fn documents_backup_root() -> Option<PathBuf> {
    crate::platform::user_home_dir().map(|home| {
        home.join("Documents")
            .join("SafeGrade")
            .join("consegne")
    })
}

/// Best-effort backup copy into local `app_data_dir/backups/consegne/<session>/...json` (`0700`/`0600`),
/// plus optional mirror in `~/Documents/SafeGrade/consegne/` ONLY when explicitly enabled in Settings.
/// Never propagates errors to student HTTP responses.
#[allow(clippy::too_many_arguments)]
pub fn write_best_effort_submission_json_with_config(
    data_dir: Option<&std::path::Path>,
    also_backup_to_documents: bool,
    session_id: &str,
    submission_id: &str,
    student_last_name: &str,
    student_first_name: &str,
    submitted_at: &str,
    status: &str,
    closed_points: f64,
    max_points: f64,
    answers: &HashMap<String, StudentAnswer>,
    client_events: &[ClientEvent],
) {
    if let Some(dir) = data_dir {
        let local_root = dir.join("backups").join("consegne");
        let _ = write_best_effort_in_dir(
            &local_root,
            session_id,
            submission_id,
            student_last_name,
            student_first_name,
            submitted_at,
            status,
            closed_points,
            max_points,
            answers,
            client_events,
        );
    }
    if also_backup_to_documents {
        if let Some(docs_root) = documents_backup_root() {
            let _ = write_best_effort_in_dir(
                &docs_root,
                session_id,
                submission_id,
                student_last_name,
                student_first_name,
                submitted_at,
                status,
                closed_points,
                max_points,
                answers,
                client_events,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn write_best_effort_in_dir(
    root: &std::path::Path,
    session_id: &str,
    submission_id: &str,
    student_last_name: &str,
    student_first_name: &str,
    submitted_at: &str,
    status: &str,
    closed_points: f64,
    max_points: f64,
    answers: &HashMap<String, StudentAnswer>,
    client_events: &[ClientEvent],
) -> Result<PathBuf, String> {
    let session_dir = root.join(sanitize_filename_segment(session_id));
    if let Err(err) = std::fs::create_dir_all(&session_dir) {
        eprintln!("Warning: unable to create backup dir {}: {err}", session_dir.display());
        return Err(err.to_string());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&session_dir, std::fs::Permissions::from_mode(0o700));
    }

    let safe_last = sanitize_filename_segment(student_last_name);
    let safe_first = sanitize_filename_segment(student_first_name);
    let safe_sub = sanitize_filename_segment(submission_id);
    let file_path = session_dir.join(format!("{safe_last}_{safe_first}__{safe_sub}.json"));

    let payload = serde_json::json!({
        "session_id": session_id,
        "submission_id": submission_id,
        "student_last_name": student_last_name,
        "student_first_name": student_first_name,
        "status": status,
        "submitted_at": submitted_at,
        "closed_points": closed_points,
        "max_points": max_points,
        "answers": answers,
        "client_events": client_events,
    });

    let serialized = match serde_json::to_string_pretty(&payload) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Warning: unable to serialize submission backup: {err}");
            return Err(err.to_string());
        }
    };

    if let Err(err) = std::fs::write(&file_path, serialized) {
        eprintln!("Warning: unable to write backup file {}: {err}", file_path.display());
        return Err(err.to_string());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&file_path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(file_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use crate::models::{
        ExamGradingGrid, NetworkMode, SaveExamInput, SaveQuestionInput, SessionRecord,
        StartSessionInput, StudentRecord,
    };

    fn setup_session_with_student() -> (Database, SessionRecord, StudentRecord, String) {
        let db = Database::open_in_memory().unwrap();
        let mut conn = db.lock_conn_sync();
        let cls = queries::create_class(&conn, "4AI", "2026").unwrap();
        let stu = queries::create_student(&conn, &cls.id, "Rossi", "Mario").unwrap();
        let exam = queries::save_exam_with_questions(
            &mut conn,
            SaveExamInput {
                id: None,
                title: "Verifica Test".into(),
                subject: "Informatica".into(),
                duration_minutes: 45,
                pass_threshold_pct: 60.0,
                grade_rounding: 0.25,
                shuffle_questions: false,
                shuffle_options: false,
                lock_sections: false,
                render_prompt_code_as_image: false,
                grading_grid: ExamGradingGrid::default(),
                questions: vec![SaveQuestionInput {
                    id: None,
                    q_type: QuestionType::Closed,
                    prompt_md: "2+2?".into(),
                    options: vec!["3".into(), "4".into()],
                    correct_option_indices: vec![1],
                    code_language: None,
                    starter_code: None,
                    allow_code_run: false,
                    code_setup_script: String::new(),
                    sample_stdin: String::new(),
                    max_points: 2.0,
                    rubric: String::new(),
                    rubric_criteria: vec![],
                    reference_solution: String::new(),
                    variant_group_id: String::new(),
                    variant_label: String::new(),
                }],
            },
        )
        .unwrap();
        let sess = queries::create_session_with_submissions(
            &mut conn,
            &StartSessionInput {
                exam_id: exam.id.clone(),
                class_id: cls.id.clone(),
                network_mode: NetworkMode::Localhost,
                tunnel_provider: None,
                lan_ip: None,
                seb_quit_password: "quit".into(),
                require_seb_header: false,
                allow_auto_reauth: false,
                allowed_run_languages: Vec::new(),
                auto_close_on_expiry: true,
                seb_kiosk_mode: "create_new_desktop".into(),
            },
        )
        .unwrap();
        let sub_id = queries::list_session_submissions(&conn, &sess.id)
            .unwrap()
            .pop()
            .unwrap()
            .id;
        drop(conn);
        (db, sess, stu, sub_id)
    }

    #[test]
    fn test_hmac_fixed_vector_matches_web_crypto_rfc() {
        // Known vector shared with JS cryptoFallback verification
        let mac = hmac_sha256_hex("secret-key-123", "eyJ2ZXJzaW9uIjoyfQ==");
        assert_eq!(
            mac,
            "541747c2d09f0960f35f0c118eef27c131adb3d927a6fc2ce537186e518d8cb8"
        );
    }

    #[test]
    fn test_consegna_v2_sign_verify_tamper_and_import() {
        let (db, sess, stu, sub_id) = setup_session_with_student();
        let conn = db.lock_conn_sync();
        let internal = queries::get_session_internal_by_id(&conn, &sess.id).unwrap();
        let qid = internal.snapshot.questions[0].id.clone();
        let hmac_key = derive_submission_hmac_key(&internal.hmac_secret, &sess.id, &sub_id);

        let mut answers = HashMap::new();
        answers.insert(
            qid.clone(),
            StudentAnswer {
                selected_indices: vec![1],
                text: String::new(),
            },
        );
        let payload = ConsegnaPayloadV2 {
            version: 2,
            session_token: sess.session_token.clone(),
            student_id: stu.id.clone(),
            submission_id: sub_id.clone(),
            answers,
            client_events: vec![],
            theory_locked_at: None,
            client_created_at: Utc::now().to_rfc3339(),
        };
        let payload_b64 =
            BASE64_STANDARD.encode(serde_json::to_string(&payload).unwrap().as_bytes());
        let signature = sign_payload_b64(&hmac_key, &payload_b64);
        let raw_envelope = serde_json::to_string(&ConsegnaEnvelopeV2 {
            format: CONSEGNA_FORMAT_V2.to_string(),
            payload_b64: payload_b64.clone(),
            signature: signature.clone(),
        })
        .unwrap();

        let preview = preview_offline_submission(&conn, &sess.id, &raw_envelope).unwrap();
        assert_eq!(preview.diffs.len(), 1);
        assert_eq!(preview.diffs[0].change_kind, "added");

        // Tamper signature -> must reject
        let tampered = raw_envelope.replace(&signature[..6], "000000");
        assert!(preview_offline_submission(&conn, &sess.id, &tampered).is_err());

        drop(conn);
        let mut conn = db.lock_conn_sync();
        let imported = import_offline_submission(&mut conn, &sess.id, &raw_envelope).unwrap();
        assert_eq!(imported.status, SubmissionStatus::OfflineImported);
        assert_eq!(imported.closed_points, 2.0);
    }

    #[test]
    fn test_best_effort_backup_path_sanitizes_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_best_effort_in_dir(
            dir.path(),
            "../sess",
            "../../sub",
            "../../etc",
            "passwd\0",
            "2026-01-01T00:00:00Z",
            "submitted",
            2.0,
            2.0,
            &HashMap::new(),
            &[],
        )
        .unwrap();
        assert!(path.starts_with(dir.path()));
        let fname = path.file_name().unwrap().to_str().unwrap();
        assert!(!fname.contains(".."));
    }
}
