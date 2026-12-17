use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use rand::seq::SliceRandom;
use rand::{Rng, RngCore};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::error::AppError;
use crate::grading;
use crate::models::{
    AiImportProfile, AppSettings, ClassRecord, ClientEvent, CodeLanguage, ExamDetail,
    ExamGradingGrid, ExamSnapshot, ExamSummary, GradingStatus, LiveSessionOverview, LiveStudentRow,
    NetworkMode, QuestionRecord, QuestionType, RubricCriterion, SaveExamInput, SaveQuestionInput,
    SessionRecord, SessionStatus, StartSessionInput, StudentAnswer, StudentRecord,
    SubmissionRecord, SubmissionStatus,
};

pub fn list_classes(conn: &Connection) -> Result<Vec<ClassRecord>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.name, c.academic_year, c.created_at, COUNT(s.id) AS student_count
         FROM classes c
         LEFT JOIN students s ON s.class_id = c.id
         GROUP BY c.id
         ORDER BY c.name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ClassRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            academic_year: row.get(2)?,
            created_at: row.get(3)?,
            student_count: row.get(4)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

pub fn create_class(
    conn: &Connection,
    name: &str,
    academic_year: &str,
) -> Result<ClassRecord, AppError> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err(AppError::Validation(
            "Il nome della classe è obbligatorio.".to_string(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();
    let trimmed_year = academic_year.trim().to_string();

    conn.execute(
        "INSERT INTO classes (id, name, academic_year, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, trimmed_name, trimmed_year, created_at],
    )?;

    Ok(ClassRecord {
        id,
        name: trimmed_name.to_string(),
        academic_year: trimmed_year,
        student_count: 0,
        created_at,
    })
}

pub fn delete_class(conn: &Connection, class_id: &str) -> Result<(), AppError> {
    let affected = conn.execute("DELETE FROM classes WHERE id = ?1", params![class_id])?;
    if affected == 0 {
        return Err(AppError::NotFound("Classe non trovata.".to_string()));
    }
    Ok(())
}

pub fn dedup_code_languages(langs: &[CodeLanguage]) -> Vec<CodeLanguage> {
    let mut out = Vec::new();
    for lang in langs {
        if !out.contains(lang) {
            out.push(lang.clone());
        }
    }
    out
}

/// Groups an exam's questions into ordered slots. Questions with empty `variant_group_id`
/// form 1-question slots; questions sharing a non-empty `variant_group_id` form one multi-variant slot.
pub fn group_questions_into_slots<'a>(
    questions: &'a [QuestionRecord],
) -> Vec<Vec<&'a QuestionRecord>> {
    let mut slots: Vec<Vec<&'a QuestionRecord>> = Vec::new();
    let mut group_to_slot: HashMap<&str, usize> = HashMap::new();
    for q in questions {
        let gid = q.variant_group_id.trim();
        if gid.is_empty() {
            slots.push(vec![q]);
        } else if let Some(&slot_idx) = group_to_slot.get(gid) {
            slots[slot_idx].push(q);
        } else {
            let slot_idx = slots.len();
            group_to_slot.insert(gid, slot_idx);
            slots.push(vec![q]);
        }
    }
    slots
}

/// Computes the fair per-student total points by summing 1 variant per slot (never double-counting variants).
pub fn compute_slot_total_points(questions: &[QuestionRecord]) -> f64 {
    group_questions_into_slots(questions)
        .into_iter()
        .filter_map(|slot| slot.first().map(|q| q.max_points.max(0.0)))
        .sum()
}

/// Returns the exact ordered list of questions assigned to a student submission.
/// When `question_order` is non-empty, returns strictly those assigned IDs (never appending unassigned
/// sibling variants). When `question_order` is empty (`not_started` or legacy), picks the first variant per slot.
pub fn assigned_questions_for_submission<'a>(
    snapshot: &'a ExamSnapshot,
    question_order: &[String],
) -> Vec<&'a QuestionRecord> {
    if question_order.is_empty() {
        return group_questions_into_slots(&snapshot.questions)
            .into_iter()
            .filter_map(|slot| slot.into_iter().next())
            .collect();
    }
    let by_id: HashMap<&str, &QuestionRecord> = snapshot
        .questions
        .iter()
        .map(|q| (q.id.as_str(), q))
        .collect();
    let mut out = Vec::with_capacity(question_order.len());
    let mut seen = HashSet::new();
    for qid in question_order {
        if seen.insert(qid.as_str()) {
            if let Some(q) = by_id.get(qid.as_str()) {
                out.push(*q);
            }
        }
    }
    out
}

pub fn load_submission_question_order(
    conn: &Connection,
    submission_id: &str,
) -> Result<Vec<String>, AppError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT question_order_json FROM submissions WHERE id = ?1",
            params![submission_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default())
}

pub fn list_exams(conn: &Connection) -> Result<Vec<ExamSummary>, AppError> {
    let mut lang_stmt = conn.prepare(
        "SELECT exam_id, code_language
         FROM questions
         WHERE q_type = 'code' AND allow_code_run != 0 AND code_language IS NOT NULL AND code_language != ''
         ORDER BY position ASC",
    )?;
    let mut exam_langs: HashMap<String, Vec<CodeLanguage>> = HashMap::new();
    let lang_rows = lang_stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    for lr in lang_rows {
        let (eid, lstr) = lr?;
        if let Some(lang) = CodeLanguage::from_str(&lstr) {
            let entry = exam_langs.entry(eid).or_default();
            if !entry.contains(&lang) {
                entry.push(lang);
            }
        }
    }
    drop(lang_stmt);

    // Compute per-slot counts and per-slot max points so multi-variant questions never double-count
    let mut slot_stmt = conn.prepare(
        "SELECT exam_id, id, variant_group_id, max_points
         FROM questions
         ORDER BY position ASC, rowid ASC",
    )?;
    let mut slot_stats: HashMap<String, (i64, f64)> = HashMap::new();
    let mut seen_groups: HashSet<(String, String)> = HashSet::new();
    let slot_rows = slot_stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, f64>(3)?,
        ))
    })?;
    for sr in slot_rows {
        let (eid, _qid, gid, pts) = sr?;
        let trimmed = gid.trim().to_string();
        if !trimmed.is_empty() && !seen_groups.insert((eid.clone(), trimmed)) {
            continue;
        }
        let entry = slot_stats.entry(eid).or_insert((0, 0.0));
        entry.0 += 1;
        entry.1 += pts.max(0.0);
    }
    drop(slot_stmt);

    let mut stmt = conn.prepare(
        "SELECT e.id, e.title, e.subject, e.duration_minutes, e.pass_threshold_pct,
                e.grade_rounding, e.shuffle_questions, e.shuffle_options, e.lock_sections,
                e.render_prompt_code_as_image, e.created_at, e.updated_at
         FROM exams e
         ORDER BY e.updated_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let code_languages = exam_langs.get(&id).cloned().unwrap_or_default();
        let (question_count, total_points) = slot_stats.get(&id).copied().unwrap_or((0, 0.0));
        Ok(ExamSummary {
            id,
            title: row.get(1)?,
            subject: row.get(2)?,
            duration_minutes: row.get(3)?,
            pass_threshold_pct: row.get(4)?,
            grade_rounding: row.get(5)?,
            shuffle_questions: row.get::<_, i64>(6)? != 0,
            shuffle_options: row.get::<_, i64>(7)? != 0,
            lock_sections: row.get::<_, i64>(8)? != 0,
            render_prompt_code_as_image: row.get::<_, i64>(9)? != 0,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
            question_count,
            total_points: (total_points * 100.0).round() / 100.0,
            code_languages,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

pub fn save_exam_with_questions(
    conn: &mut Connection,
    input: SaveExamInput,
) -> Result<ExamDetail, AppError> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(AppError::Validation(
            "Il titolo della verifica è obbligatorio.".to_string(),
        ));
    }
    if input.duration_minutes <= 0 {
        return Err(AppError::Validation(
            "La durata della verifica deve essere maggiore di zero.".to_string(),
        ));
    }

    let now = Utc::now().to_rfc3339();
    let exam_id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let mut grid = input.grading_grid;
    grid.closed_policy = "all_or_nothing".to_string();
    let grid_json = serde_json::to_string(&grid)?;

    let tx = conn.transaction()?;

    let existing_created_at: Option<String> = tx
        .query_row(
            "SELECT created_at FROM exams WHERE id = ?1",
            params![exam_id],
            |r| r.get(0),
        )
        .optional()?;
    let created_at = existing_created_at.unwrap_or_else(|| now.clone());

    tx.execute(
        "INSERT INTO exams (
            id, title, subject, duration_minutes, pass_threshold_pct, grade_rounding,
            shuffle_questions, shuffle_options, lock_sections, render_prompt_code_as_image,
            grading_grid_json, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            subject = excluded.subject,
            duration_minutes = excluded.duration_minutes,
            pass_threshold_pct = excluded.pass_threshold_pct,
            grade_rounding = excluded.grade_rounding,
            shuffle_questions = excluded.shuffle_questions,
            shuffle_options = excluded.shuffle_options,
            lock_sections = excluded.lock_sections,
            render_prompt_code_as_image = excluded.render_prompt_code_as_image,
            grading_grid_json = excluded.grading_grid_json,
            updated_at = excluded.updated_at",
        params![
            exam_id,
            title,
            input.subject.trim(),
            input.duration_minutes,
            input.pass_threshold_pct,
            input.grade_rounding,
            i64::from(input.shuffle_questions),
            i64::from(input.shuffle_options),
            i64::from(input.lock_sections),
            i64::from(input.render_prompt_code_as_image),
            grid_json,
            created_at,
            now
        ],
    )?;

    // Validate fairness invariants for variant groups and compute shared slot positions
    let mut group_counts: HashMap<String, usize> = HashMap::new();
    for q in &input.questions {
        let gid = q.variant_group_id.trim();
        if !gid.is_empty() {
            *group_counts.entry(gid.to_string()).or_insert(0) += 1;
        }
    }
    let mut group_slot_pos: HashMap<String, i64> = HashMap::new();
    let mut group_expected: HashMap<String, (f64, bool)> = HashMap::new();
    let mut group_label_seq: HashMap<String, usize> = HashMap::new();
    let mut next_slot_pos: i64 = 1;

    let mut referenced_asset_ids: HashSet<String> = HashSet::new();
    tx.execute("DELETE FROM questions WHERE exam_id = ?1", params![exam_id])?;

    for q in input.questions {
        for aid in crate::assets::extract_sg_asset_ids(&q.prompt_md) {
            referenced_asset_ids.insert(aid);
        }
        for opt in &q.options {
            for aid in crate::assets::extract_sg_asset_ids(opt) {
                referenced_asset_ids.insert(aid);
            }
        }
        let q_id = q
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let raw_gid = q.variant_group_id.trim().to_string();
        let (variant_group_id, variant_label, slot_pos) =
            if !raw_gid.is_empty() && group_counts.get(&raw_gid).copied().unwrap_or(0) > 1 {
                let is_code = q.q_type == QuestionType::Code;
                if let Some(&(expected_pts, expected_is_code)) = group_expected.get(&raw_gid) {
                    if (q.max_points - expected_pts).abs() > 1e-6 {
                        return Err(AppError::Validation(
                            "Tutte le varianti della stessa domanda devono avere lo stesso punteggio massimo."
                                .to_string(),
                        ));
                    }
                    if input.lock_sections && is_code != expected_is_code {
                        return Err(AppError::Validation(
                            "Con sezioni bloccate attive, le varianti della stessa domanda devono appartenere alla stessa sezione (teoria o codice)."
                                .to_string(),
                        ));
                    }
                } else {
                    group_expected.insert(raw_gid.clone(), (q.max_points, is_code));
                }
                let pos = *group_slot_pos.entry(raw_gid.clone()).or_insert_with(|| {
                    let p = next_slot_pos;
                    next_slot_pos += 1;
                    p
                });
                let seq = group_label_seq.entry(raw_gid.clone()).or_insert(0);
                let auto_label = ((b'A' + (*seq as u8 % 26)) as char).to_string();
                *seq += 1;
                let lbl = if q.variant_label.trim().is_empty() {
                    auto_label
                } else {
                    q.variant_label.trim().chars().take(16).collect()
                };
                (raw_gid, lbl, pos)
            } else {
                let p = next_slot_pos;
                next_slot_pos += 1;
                (String::new(), String::new(), p)
            };

        // Enforce invariant: closed questions never hold partial criteria.
        let criteria: Vec<RubricCriterion> = if q.q_type == QuestionType::Closed {
            Vec::new()
        } else {
            q.rubric_criteria
        };
        let options_json = serde_json::to_string(&q.options)?;
        let correct_json = serde_json::to_string(&q.correct_option_indices)?;
        let criteria_json = serde_json::to_string(&criteria)?;
        let lang_str = q.code_language.as_ref().map(|l| l.as_str().to_string());
        if q.code_setup_script.len() > MAX_SINGLE_ANSWER_BYTES {
            return Err(AppError::Validation(
                "Lo schema database iniziale supera il limite consentito di 64 KB.".to_string(),
            ));
        }
        if q.sample_stdin.len() > 16 * 1024 {
            return Err(AppError::Validation(
                "L’input di esempio (stdin) supera il limite consentito di 16 KB.".to_string(),
            ));
        }
        let allow_run = if q.q_type == QuestionType::Code {
            i64::from(q.allow_code_run)
        } else {
            0
        };
        let setup_script = if q.q_type == QuestionType::Code {
            q.code_setup_script
        } else {
            String::new()
        };
        let sample_stdin = if q.q_type == QuestionType::Code {
            q.sample_stdin
        } else {
            String::new()
        };

        tx.execute(
            "INSERT INTO questions (
                id, exam_id, position, q_type, prompt_md, options_json,
                correct_option_indices_json, code_language, starter_code,
                allow_code_run, code_setup_script, sample_stdin,
                max_points, rubric, rubric_criteria_json, reference_solution,
                variant_group_id, variant_label
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                q_id,
                exam_id,
                slot_pos,
                q.q_type.as_str(),
                q.prompt_md,
                options_json,
                correct_json,
                lang_str,
                q.starter_code,
                allow_run,
                setup_script,
                sample_stdin,
                q.max_points,
                q.rubric,
                criteria_json,
                q.reference_solution,
                variant_group_id,
                variant_label
            ],
        )?;
    }

    let _ = crate::assets::prune_unused_exam_assets(&tx, &exam_id, &referenced_asset_ids)?;

    tx.commit()?;
    get_exam(conn, &exam_id)
}

pub fn get_exam(conn: &Connection, exam_id: &str) -> Result<ExamDetail, AppError> {
    let row = conn
        .query_row(
            "SELECT id, title, subject, duration_minutes, pass_threshold_pct, grade_rounding,
                    shuffle_questions, shuffle_options, lock_sections, render_prompt_code_as_image,
                    grading_grid_json, created_at, updated_at
             FROM exams WHERE id = ?1",
            params![exam_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, f64>(4)?,
                    r.get::<_, f64>(5)?,
                    r.get::<_, i64>(6)? != 0,
                    r.get::<_, i64>(7)? != 0,
                    r.get::<_, i64>(8)? != 0,
                    r.get::<_, i64>(9)? != 0,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound("Verifica non trovata.".to_string()))?;

    let grading_grid: ExamGradingGrid = if row.10.trim().is_empty() || row.10.trim() == "{}" {
        ExamGradingGrid::default()
    } else {
        serde_json::from_str(&row.10)?
    };

    let mut q_stmt = conn.prepare(
        "SELECT id, exam_id, position, q_type, prompt_md, options_json,
                correct_option_indices_json, code_language, starter_code,
                allow_code_run, code_setup_script, sample_stdin,
                max_points, rubric, rubric_criteria_json, reference_solution,
                variant_group_id, variant_label
         FROM questions
         WHERE exam_id = ?1
         ORDER BY position ASC, rowid ASC",
    )?;
    let q_rows = q_stmt.query_map(params![exam_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, Option<String>>(8)?,
            r.get::<_, i64>(9)? != 0,
            r.get::<_, String>(10)?,
            r.get::<_, String>(11)?,
            r.get::<_, f64>(12)?,
            r.get::<_, String>(13)?,
            r.get::<_, String>(14)?,
            r.get::<_, String>(15)?,
            r.get::<_, String>(16)?,
            r.get::<_, String>(17)?,
        ))
    })?;

    let mut questions = Vec::new();
    for q_res in q_rows {
        let q = q_res?;
        let q_type = QuestionType::from_str(&q.3).ok_or_else(|| {
            AppError::Internal(format!("Tipo domanda non valido nel DB: {}", q.3))
        })?;
        let options: Vec<String> = serde_json::from_str(&q.5)?;
        let correct_option_indices: Vec<usize> = serde_json::from_str(&q.6)?;
        let code_language = match q.7 {
            Some(ref s) if !s.is_empty() => CodeLanguage::from_str(s),
            _ => None,
        };
        let rubric_criteria: Vec<RubricCriterion> = if q_type == QuestionType::Closed {
            Vec::new()
        } else {
            serde_json::from_str(&q.14)?
        };

        questions.push(QuestionRecord {
            id: q.0,
            exam_id: q.1,
            position: q.2,
            q_type,
            prompt_md: q.4,
            options,
            correct_option_indices,
            code_language,
            starter_code: q.8,
            allow_code_run: q.9,
            code_setup_script: q.10,
            sample_stdin: q.11,
            max_points: q.12,
            rubric: q.13,
            rubric_criteria,
            reference_solution: q.15,
            variant_group_id: q.16,
            variant_label: q.17,
        });
    }

    Ok(ExamDetail {
        id: row.0,
        title: row.1,
        subject: row.2,
        duration_minutes: row.3,
        pass_threshold_pct: row.4,
        grade_rounding: row.5,
        shuffle_questions: row.6,
        shuffle_options: row.7,
        lock_sections: row.8,
        render_prompt_code_as_image: row.9,
        grading_grid,
        questions,
        created_at: row.11,
        updated_at: row.12,
    })
}

fn map_session_row(row: &rusqlite::Row<'_>) -> Result<SessionRecord, rusqlite::Error> {
    let mode_str: String = row.get(9)?;
    let status_str: String = row.get(11)?;
    let allowed_langs_json: String = row.get(16)?;
    let network_mode = NetworkMode::from_str(&mode_str).unwrap_or(NetworkMode::Localhost);
    let status = SessionStatus::from_str(&status_str).unwrap_or(SessionStatus::Closed);
    let allowed_run_languages: Vec<CodeLanguage> =
        serde_json::from_str(&allowed_langs_json).unwrap_or_default();
    let auto_close_on_expiry = row.get::<_, i64>(17)? != 0;
    let seb_kiosk_mode: String = row.get(18)?;
    let tunnel_provider: String = row.get(19)?;

    Ok(SessionRecord {
        id: row.get(0)?,
        exam_id: row.get(1)?,
        class_id: row.get(2)?,
        exam_title_snapshot: row.get(3)?,
        class_name_snapshot: row.get(4)?,
        session_token: row.get(5)?,
        seb_config_key: row.get(6)?,
        require_seb_header: row.get::<_, i64>(7)? != 0,
        allow_auto_reauth: row.get::<_, i64>(8)? != 0,
        allowed_run_languages,
        auto_close_on_expiry,
        seb_kiosk_mode,
        network_mode,
        tunnel_provider,
        access_url: row.get(10)?,
        status,
        duration_minutes: row.get(12)?,
        started_at: row.get(13)?,
        ends_at: row.get(14)?,
        ended_at: row.get(15)?,
    })
}

pub fn list_sessions(conn: &Connection) -> Result<Vec<SessionRecord>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                session_token, seb_config_key, require_seb_header, allow_auto_reauth,
                network_mode, access_url, status, duration_minutes, started_at, ends_at, ended_at,
                allowed_run_languages_json, auto_close_on_expiry, seb_kiosk_mode, tunnel_provider
         FROM sessions
         ORDER BY started_at DESC",
    )?;
    let rows = stmt.query_map([], map_session_row)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

pub fn get_active_session(conn: &Connection) -> Result<Option<SessionRecord>, AppError> {
    conn.query_row(
        "SELECT id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                session_token, seb_config_key, require_seb_header, allow_auto_reauth,
                network_mode, access_url, status, duration_minutes, started_at, ends_at, ended_at,
                allowed_run_languages_json, auto_close_on_expiry, seb_kiosk_mode, tunnel_provider
         FROM sessions
         WHERE status = 'live'
         ORDER BY started_at DESC
         LIMIT 1",
        [],
        map_session_row,
    )
    .optional()
    .map_err(AppError::from)
}

pub fn get_settings(conn: &Connection) -> Result<AppSettings, AppError> {
    let mut settings = AppSettings::default();
    let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;

    for row in rows {
        let (k, v) = row?;
        match k.as_str() {
            "ai_provider" => settings.ai_provider = v,
            "agy_path" => settings.agy_path = v,
            "agy_model" => settings.agy_model = v,
            "gemini_api_model" => settings.gemini_api_model = v,
            "openai_api_model" => settings.openai_api_model = v,
            "anthropic_api_model" => settings.anthropic_api_model = v,
            "openai_compat_preset" => settings.openai_compat_preset = v,
            "openai_compat_url" => settings.openai_compat_url = v,
            "openai_compat_model" => settings.openai_compat_model = v,
            "claude_cli_path" => settings.claude_cli_path = v,
            "claude_cli_model" => settings.claude_cli_model = v,
            "codex_cli_path" => settings.codex_cli_path = v,
            "codex_cli_model" => settings.codex_cli_model = v,
            "gemini_cli_path" => settings.gemini_cli_path = v,
            "gemini_cli_model" => settings.gemini_cli_model = v,
            "ollama_url" => settings.ollama_url = v,
            "ollama_model" => settings.ollama_model = v,
            "ollama_timeout_secs" => settings.ollama_timeout_secs = v,
            "cloudflared_path" => settings.cloudflared_path = v,
            "cloudflared_protocol" => settings.cloudflared_protocol = v,
            "tunnel_provider" => settings.tunnel_provider = v,
            "default_pass_threshold" => settings.default_pass_threshold = v,
            "default_rounding" => settings.default_rounding = v,
            "server_port" => settings.server_port = v,
            "theme" => settings.theme = v,
            "onboarding_completed" => settings.onboarding_completed = v,
            "backup_to_documents" => settings.backup_to_documents = v.trim() == "1",
            _ => {}
        }
    }
    Ok(settings)
}

pub fn set_setting_key(conn: &Connection, key: &str, value: &str) -> Result<(), AppError> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn update_settings(
    conn: &mut Connection,
    settings: AppSettings,
) -> Result<AppSettings, AppError> {
    if !matches!(settings.theme.as_str(), "system" | "dark" | "light") {
        return Err(AppError::Validation(
            "Tema non valido. Scegli tra system, dark o light.".to_string(),
        ));
    }
    if !matches!(
        settings.cloudflared_protocol.as_str(),
        "http2" | "auto" | "quic"
    ) {
        return Err(AppError::Validation(
            "Protocollo cloudflared non valido.".to_string(),
        ));
    }
    if !crate::tunnel::TunnelProviderKind::is_valid_setting(&settings.tunnel_provider) {
        return Err(AppError::Validation(
            "Provider tunnel non valido. Scegli tra auto, cloudflare, tunnelmole o localhost_run."
                .to_string(),
        ));
    }
    crate::ai::AiProviderId::from_str(&settings.ai_provider)?;
    if !settings.openai_compat_url.trim().is_empty() {
        crate::ai::net_guard::validate_ai_endpoint_url(&settings.openai_compat_url, false)?;
    }
    let port: u16 = settings.server_port.trim().parse().map_err(|_| {
        AppError::Validation("La porta del server deve essere un numero valido (1024-65535).".to_string())
    })?;
    if port < 1024 {
        return Err(AppError::Validation(
            "Scegli una porta TCP non privilegiata (1024-65535).".to_string(),
        ));
    }
    let threshold: f64 = settings.default_pass_threshold.trim().parse().map_err(|_| {
        AppError::Validation("La soglia di sufficienza deve essere numerica.".to_string())
    })?;
    if !(1.0..=99.0).contains(&threshold) {
        return Err(AppError::Validation(
            "La soglia di sufficienza deve essere compresa tra 1 e 99%.".to_string(),
        ));
    }

    let onboarding_val = if settings.onboarding_completed.trim() == "1" {
        "1"
    } else {
        "0"
    };
    let backup_docs_val = if settings.backup_to_documents {
        "1"
    } else {
        "0"
    };

    let pairs = [
        ("ai_provider", settings.ai_provider.trim()),
        ("agy_path", settings.agy_path.trim()),
        ("agy_model", settings.agy_model.trim()),
        ("gemini_api_model", settings.gemini_api_model.trim()),
        ("openai_api_model", settings.openai_api_model.trim()),
        ("anthropic_api_model", settings.anthropic_api_model.trim()),
        ("openai_compat_preset", settings.openai_compat_preset.trim()),
        ("openai_compat_url", settings.openai_compat_url.trim()),
        ("openai_compat_model", settings.openai_compat_model.trim()),
        ("claude_cli_path", settings.claude_cli_path.trim()),
        ("claude_cli_model", settings.claude_cli_model.trim()),
        ("codex_cli_path", settings.codex_cli_path.trim()),
        ("codex_cli_model", settings.codex_cli_model.trim()),
        ("gemini_cli_path", settings.gemini_cli_path.trim()),
        ("gemini_cli_model", settings.gemini_cli_model.trim()),
        ("ollama_url", settings.ollama_url.trim()),
        ("ollama_model", settings.ollama_model.trim()),
        ("ollama_timeout_secs", settings.ollama_timeout_secs.trim()),
        ("cloudflared_path", settings.cloudflared_path.trim()),
        ("cloudflared_protocol", settings.cloudflared_protocol.trim()),
        ("tunnel_provider", settings.tunnel_provider.trim()),
        ("default_pass_threshold", settings.default_pass_threshold.trim()),
        ("default_rounding", settings.default_rounding.trim()),
        ("server_port", settings.server_port.trim()),
        ("theme", settings.theme.trim()),
        ("onboarding_completed", onboarding_val),
        ("backup_to_documents", backup_docs_val),
    ];

    let tx = conn.transaction()?;
    for (k, v) in pairs {
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![k, v],
        )?;
    }
    tx.commit()?;
    get_settings(conn)
}

pub fn get_ai_import_profile(conn: &Connection) -> Result<AiImportProfile, AppError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'ai_import_profile_json'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(json) = raw else {
        return Ok(AiImportProfile::default());
    };
    let trimmed = json.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return Ok(AiImportProfile::default());
    }
    Ok(serde_json::from_str::<AiImportProfile>(trimmed).unwrap_or_default())
}

pub fn save_ai_import_profile(
    conn: &mut Connection,
    mut profile: AiImportProfile,
) -> Result<AiImportProfile, AppError> {
    profile.custom_rules = profile.custom_rules.trim().chars().take(2000).collect();
    profile.example_exam_ids.truncate(2);
    let json = serde_json::to_string(&profile)?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('ai_import_profile_json', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![json],
    )?;
    Ok(profile)
}

pub fn generate_unique_pin(used: &mut HashSet<String>) -> String {
    let mut rng = rand::rngs::OsRng;
    for _ in 0..64 {
        let candidate = format!("{:04}", rng.gen_range(0..10_000u32));
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    for n in 0..10_000u32 {
        let candidate = format!("{:04}", n);
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    format!("{:04}", rng.gen_range(0..10_000u32))
}

fn load_class_pins(conn: &Connection, class_id: &str) -> Result<HashSet<String>, AppError> {
    let mut stmt = conn.prepare("SELECT pin_code FROM students WHERE class_id = ?1")?;
    let rows = stmt.query_map(params![class_id], |r| r.get::<_, String>(0))?;
    let mut set = HashSet::new();
    for row in rows {
        set.insert(row?);
    }
    Ok(set)
}

pub fn list_students(conn: &Connection, class_id: &str) -> Result<Vec<StudentRecord>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, class_id, last_name, first_name, pin_code, created_at
         FROM students
         WHERE class_id = ?1
         ORDER BY last_name COLLATE NOCASE ASC, first_name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map(params![class_id], |row| {
        Ok(StudentRecord {
            id: row.get(0)?,
            class_id: row.get(1)?,
            last_name: row.get(2)?,
            first_name: row.get(3)?,
            pin_code: row.get(4)?,
            created_at: row.get(5)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

pub fn create_student(
    conn: &Connection,
    class_id: &str,
    last_name: &str,
    first_name: &str,
) -> Result<StudentRecord, AppError> {
    let exists: Option<String> = conn
        .query_row("SELECT id FROM classes WHERE id = ?1", params![class_id], |r| {
            r.get(0)
        })
        .optional()?;
    if exists.is_none() {
        return Err(AppError::NotFound("Classe non trovata.".to_string()));
    }

    let ln = last_name.trim();
    let fn_ = first_name.trim();
    if ln.is_empty() || fn_.is_empty() {
        return Err(AppError::Validation(
            "Cognome e nome dello studente sono obbligatori.".to_string(),
        ));
    }

    let mut used = load_class_pins(conn, class_id)?;
    let pin = generate_unique_pin(&mut used);
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO students (id, class_id, last_name, first_name, pin_code, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, class_id, ln, fn_, pin, created_at],
    )?;

    Ok(StudentRecord {
        id,
        class_id: class_id.to_string(),
        last_name: ln.to_string(),
        first_name: fn_.to_string(),
        pin_code: pin,
        created_at,
    })
}

pub fn update_student(
    conn: &Connection,
    student_id: &str,
    last_name: &str,
    first_name: &str,
) -> Result<StudentRecord, AppError> {
    let ln = last_name.trim();
    let fn_ = first_name.trim();
    if ln.is_empty() || fn_.is_empty() {
        return Err(AppError::Validation(
            "Cognome e nome dello studente sono obbligatori.".to_string(),
        ));
    }
    let affected = conn.execute(
        "UPDATE students SET last_name = ?1, first_name = ?2 WHERE id = ?3",
        params![ln, fn_, student_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Studente non trovato.".to_string()));
    }
    conn.query_row(
        "SELECT id, class_id, last_name, first_name, pin_code, created_at
         FROM students WHERE id = ?1",
        params![student_id],
        |row| {
            Ok(StudentRecord {
                id: row.get(0)?,
                class_id: row.get(1)?,
                last_name: row.get(2)?,
                first_name: row.get(3)?,
                pin_code: row.get(4)?,
                created_at: row.get(5)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound("Studente non trovato.".to_string()))
}

pub fn parse_students_text(raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        let clean_cell = |s: &str| {
            s.trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string()
        };

        let parsed = if let Some((l, f)) = trimmed.split_once(',') {
            (clean_cell(l), clean_cell(f))
        } else if let Some((l, f)) = trimmed.split_once(';') {
            (clean_cell(l), clean_cell(f))
        } else if let Some((l, f)) = trimmed.split_once('\t') {
            (clean_cell(l), clean_cell(f))
        } else {
            let mut parts = trimmed.split_whitespace();
            let l = parts.next().unwrap_or("").to_string();
            let rest: Vec<&str> = parts.collect();
            (l, rest.join(" "))
        };

        let (last_name, first_name) = parsed;
        if idx == 0 {
            let l_low = last_name.to_ascii_lowercase();
            let f_low = first_name.to_ascii_lowercase();
            if (l_low == "cognome" && f_low == "nome")
                || (l_low == "last_name" && f_low == "first_name")
                || (l_low == "lastname" && f_low == "firstname")
            {
                continue;
            }
        }
        if !last_name.is_empty() && !first_name.is_empty() {
            out.push((last_name, first_name));
        }
    }
    out
}

pub fn import_students(
    conn: &mut Connection,
    class_id: &str,
    raw_text: &str,
) -> Result<Vec<StudentRecord>, AppError> {
    let exists: Option<String> = conn
        .query_row("SELECT id FROM classes WHERE id = ?1", params![class_id], |r| {
            r.get(0)
        })
        .optional()?;
    if exists.is_none() {
        return Err(AppError::NotFound("Classe non trovata.".to_string()));
    }

    let pairs = parse_students_text(raw_text);
    if pairs.is_empty() {
        return Err(AppError::Validation(
            "Nessuno studente valido trovato. Usa il formato “Cognome, Nome” o “Cognome Nome”.".to_string(),
        ));
    }

    let mut used = load_class_pins(conn, class_id)?;
    let now = Utc::now().to_rfc3339();
    let tx = conn.transaction()?;
    let mut created = Vec::with_capacity(pairs.len());

    for (last_name, first_name) in pairs {
        let id = Uuid::new_v4().to_string();
        let pin = generate_unique_pin(&mut used);
        tx.execute(
            "INSERT INTO students (id, class_id, last_name, first_name, pin_code, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, class_id, last_name, first_name, pin, now],
        )?;
        created.push(StudentRecord {
            id,
            class_id: class_id.to_string(),
            last_name,
            first_name,
            pin_code: pin,
            created_at: now.clone(),
        });
    }

    tx.commit()?;
    Ok(created)
}

pub fn regenerate_student_pin(
    conn: &Connection,
    student_id: &str,
) -> Result<StudentRecord, AppError> {
    let student = conn
        .query_row(
            "SELECT id, class_id, last_name, first_name, pin_code, created_at
             FROM students WHERE id = ?1",
            params![student_id],
            |row| {
                Ok(StudentRecord {
                    id: row.get(0)?,
                    class_id: row.get(1)?,
                    last_name: row.get(2)?,
                    first_name: row.get(3)?,
                    pin_code: row.get(4)?,
                    created_at: row.get(5)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound("Studente non trovato.".to_string()))?;

    let mut used = load_class_pins(conn, &student.class_id)?;
    let new_pin = generate_unique_pin(&mut used);
    conn.execute(
        "UPDATE students SET pin_code = ?1 WHERE id = ?2",
        params![new_pin, student_id],
    )?;

    Ok(StudentRecord {
        pin_code: new_pin,
        ..student
    })
}

pub fn regenerate_class_pins(
    conn: &mut Connection,
    class_id: &str,
) -> Result<Vec<StudentRecord>, AppError> {
    let students = list_students(conn, class_id)?;
    if students.is_empty() {
        return Ok(students);
    }

    let mut used = HashSet::new();
    let tx = conn.transaction()?;
    for student in &students {
        let pin = generate_unique_pin(&mut used);
        tx.execute(
            "UPDATE students SET pin_code = ?1 WHERE id = ?2",
            params![pin, student.id],
        )?;
    }
    tx.commit()?;
    list_students(conn, class_id)
}

pub fn delete_student(conn: &Connection, student_id: &str) -> Result<(), AppError> {
    let affected = conn.execute("DELETE FROM students WHERE id = ?1", params![student_id])?;
    if affected == 0 {
        return Err(AppError::NotFound("Studente non trovato.".to_string()));
    }
    Ok(())
}

fn rewrite_asset_refs(raw: &str, remap: &HashMap<String, String>) -> String {
    let mut out = raw.to_string();
    for (old_id, new_id) in remap {
        let old_ref = format!("sg-asset://{old_id}");
        if out.contains(&old_ref) {
            out = out.replace(&old_ref, &format!("sg-asset://{new_id}"));
        }
    }
    out
}

pub fn duplicate_exam(conn: &mut Connection, exam_id: &str) -> Result<ExamDetail, AppError> {
    let original = get_exam(conn, exam_id)?;
    let mut group_remap: HashMap<String, String> = HashMap::new();
    let input = SaveExamInput {
        id: None,
        title: format!("{} (Copia)", original.title),
        subject: original.subject,
        duration_minutes: original.duration_minutes,
        pass_threshold_pct: original.pass_threshold_pct,
        grade_rounding: original.grade_rounding,
        shuffle_questions: original.shuffle_questions,
        shuffle_options: original.shuffle_options,
        lock_sections: original.lock_sections,
        render_prompt_code_as_image: original.render_prompt_code_as_image,
        grading_grid: original.grading_grid,
        questions: original
            .questions
            .into_iter()
            .map(|q| {
                let new_gid = if q.variant_group_id.trim().is_empty() {
                    String::new()
                } else {
                    group_remap
                        .entry(q.variant_group_id)
                        .or_insert_with(|| Uuid::new_v4().to_string())
                        .clone()
                };
                SaveQuestionInput {
                    id: None,
                    q_type: q.q_type,
                    prompt_md: q.prompt_md,
                    options: q.options,
                    correct_option_indices: q.correct_option_indices,
                    code_language: q.code_language,
                    starter_code: q.starter_code,
                    allow_code_run: q.allow_code_run,
                    code_setup_script: q.code_setup_script,
                    sample_stdin: q.sample_stdin,
                    max_points: q.max_points,
                    rubric: q.rubric,
                    rubric_criteria: q.rubric_criteria,
                    reference_solution: q.reference_solution,
                    variant_group_id: new_gid,
                    variant_label: q.variant_label,
                }
            })
            .collect(),
    };
    let duplicated = save_exam_with_questions(conn, input)?;
    let asset_remap = crate::assets::clone_exam_assets(conn, exam_id, &duplicated.id)?;
    if asset_remap.is_empty() {
        return Ok(duplicated);
    }
    let rewritten = SaveExamInput {
        id: Some(duplicated.id.clone()),
        title: duplicated.title,
        subject: duplicated.subject,
        duration_minutes: duplicated.duration_minutes,
        pass_threshold_pct: duplicated.pass_threshold_pct,
        grade_rounding: duplicated.grade_rounding,
        shuffle_questions: duplicated.shuffle_questions,
        shuffle_options: duplicated.shuffle_options,
        lock_sections: duplicated.lock_sections,
        render_prompt_code_as_image: duplicated.render_prompt_code_as_image,
        grading_grid: duplicated.grading_grid,
        questions: duplicated
            .questions
            .into_iter()
            .map(|q| SaveQuestionInput {
                id: Some(q.id),
                q_type: q.q_type,
                prompt_md: rewrite_asset_refs(&q.prompt_md, &asset_remap),
                options: q
                    .options
                    .into_iter()
                    .map(|opt| rewrite_asset_refs(&opt, &asset_remap))
                    .collect(),
                correct_option_indices: q.correct_option_indices,
                code_language: q.code_language,
                starter_code: q.starter_code,
                allow_code_run: q.allow_code_run,
                code_setup_script: q.code_setup_script,
                sample_stdin: q.sample_stdin,
                max_points: q.max_points,
                rubric: q.rubric,
                rubric_criteria: q.rubric_criteria,
                reference_solution: q.reference_solution,
                variant_group_id: q.variant_group_id,
                variant_label: q.variant_label,
            })
            .collect(),
    };
    save_exam_with_questions(conn, rewritten)
}

pub fn delete_exam(conn: &Connection, exam_id: &str) -> Result<(), AppError> {
    let affected = conn.execute("DELETE FROM exams WHERE id = ?1", params![exam_id])?;
    if affected == 0 {
        return Err(AppError::NotFound("Verifica non trovata.".to_string()));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Phase 3: Sessions, Live Classroom Controls & Student Exam Protocol Queries
// ---------------------------------------------------------------------------

pub const MAX_SINGLE_ANSWER_BYTES: usize = 64 * 1024;
pub const MAX_CLIENT_EVENTS: usize = 500;
const LATE_GRACE_SECONDS: i64 = 90;

#[derive(Debug, Clone)]
pub struct SessionInternal {
    pub record: SessionRecord,
    pub hmac_secret: String,
    pub seb_quit_password: String,
    pub snapshot: ExamSnapshot,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PublicStudentInfo {
    pub id: String,
    pub last_name: String,
    pub first_name: String,
    pub status: SubmissionStatus,
    pub reauth_pending: bool,
    pub reopen_granted: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ExamPublicInfoResponse {
    pub exam_title: String,
    pub subject: String,
    pub duration_minutes: i64,
    pub ends_at: String,
    pub server_now: String,
    pub students: Vec<PublicStudentInfo>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SanitizedOption {
    pub index: usize,
    pub text: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SanitizedQuestion {
    pub id: String,
    pub number: usize,
    pub q_type: QuestionType,
    pub prompt_md: String,
    pub options: Vec<SanitizedOption>,
    pub multi_select: bool,
    pub code_language: Option<CodeLanguage>,
    pub starter_code: Option<String>,
    pub allow_code_run: bool,
    pub code_setup_script: String,
    pub sample_stdin: String,
    pub max_points: f64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AuthorizedExamPayload {
    pub session_id: String,
    pub submission_id: String,
    pub student_id: String,
    pub student_name: String,
    pub exam_title: String,
    pub subject: String,
    pub auth_token: String,
    pub submission_hmac_key: String,
    pub effective_ends_at: String,
    pub server_now: String,
    pub allowed_run_languages: Vec<CodeLanguage>,
    pub lock_sections: bool,
    pub render_prompt_code_as_image: bool,
    pub theory_locked_at: Option<String>,
    pub saved_answers: HashMap<String, StudentAnswer>,
    pub questions: Vec<SanitizedQuestion>,
}

#[derive(Debug, Clone)]
pub enum AuthOutcome {
    Authorized(AuthorizedExamPayload),
    ReauthRequired,
    SessionExpired,
    AlreadySubmitted {
        submitted_at: String,
        receipt_id: String,
    },
    InvalidCredentials,
}

#[derive(Debug, Clone)]
pub enum HeartbeatOutcome {
    Alive {
        submission_id: String,
        server_now: String,
        effective_ends_at: String,
        remaining_seconds: i64,
        extra_minutes: i64,
        auto_submit_required: bool,
        allowed_run_languages: Vec<CodeLanguage>,
    },
    ConflictFinal {
        status: SubmissionStatus,
        submitted_at: String,
        receipt_id: String,
    },
    Unauthorized,
}

#[derive(Debug, Clone)]
pub enum ResumeOutcome {
    Authorized(AuthorizedExamPayload),
    AlreadySubmitted {
        status: SubmissionStatus,
        submitted_at: String,
        receipt_id: String,
    },
    Unauthorized,
}

#[derive(Debug, Clone)]
pub enum AutosaveOutcome {
    Saved {
        submission_id: String,
        server_now: String,
        effective_ends_at: String,
        remaining_seconds: i64,
        auto_submit_required: bool,
        allowed_run_languages: Vec<CodeLanguage>,
    },
    ConflictFinal {
        status: SubmissionStatus,
        submitted_at: String,
        receipt_id: String,
    },
    Unauthorized,
}

#[derive(Debug, Clone)]
pub struct SubmitResult {
    pub submitted_at: String,
    pub receipt_id: String,
    pub status: SubmissionStatus,
    pub session_id: String,
    pub student_last_name: String,
    pub student_first_name: String,
    pub closed_points: f64,
    pub max_points: f64,
    pub answers: HashMap<String, StudentAnswer>,
    pub client_events: Vec<ClientEvent>,
    pub newly_submitted: bool,
}

#[derive(Debug, Clone)]
pub enum LockTheoryOutcome {
    Locked {
        submission_id: String,
        theory_locked_at: String,
    },
    ConflictFinal {
        status: SubmissionStatus,
        submitted_at: String,
        receipt_id: String,
    },
    Unauthorized,
}

#[derive(Debug, Clone)]
pub enum SubmitOutcome {
    Submitted(SubmitResult),
    Unauthorized,
}

pub fn random_hex_token(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    bool::from(ha.as_slice().ct_eq(hb.as_slice()))
}

pub fn compute_effective_ends_at(
    ends_at_rfc3339: &str,
    extra_minutes: i64,
) -> Result<(DateTime<Utc>, String), AppError> {
    let base = DateTime::parse_from_rfc3339(ends_at_rfc3339)
        .map_err(|e| AppError::Internal(format!("Data ends_at non valida: {e}")))?
        .with_timezone(&Utc);
    let effective = base + Duration::minutes(extra_minutes);
    Ok((effective, effective.to_rfc3339()))
}

pub fn get_session_by_id(conn: &Connection, session_id: &str) -> Result<SessionRecord, AppError> {
    conn.query_row(
        "SELECT id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                session_token, seb_config_key, require_seb_header, allow_auto_reauth,
                network_mode, access_url, status, duration_minutes, started_at, ends_at, ended_at,
                allowed_run_languages_json, auto_close_on_expiry, seb_kiosk_mode, tunnel_provider
         FROM sessions WHERE id = ?1",
        params![session_id],
        map_session_row,
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound("Sessione non trovata.".to_string()))
}

fn load_session_internal_where(
    conn: &Connection,
    sql_where: &str,
    param_val: &str,
) -> Result<Option<SessionInternal>, AppError> {
    let query = format!(
        "SELECT id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
                session_token, seb_config_key, require_seb_header, allow_auto_reauth,
                network_mode, access_url, status, duration_minutes, started_at, ends_at, ended_at,
                allowed_run_languages_json, auto_close_on_expiry, seb_kiosk_mode, tunnel_provider,
                hmac_secret, seb_quit_password, exam_snapshot_json
         FROM sessions {sql_where}"
    );
    let row = conn
        .query_row(&query, params![param_val], |r| {
            let record = map_session_row(r)?;
            let hmac_secret: String = r.get(20)?;
            let seb_quit_password: String = r.get(21)?;
            let snapshot_json: String = r.get(22)?;
            Ok((record, hmac_secret, seb_quit_password, snapshot_json))
        })
        .optional()?;

    let Some((record, hmac_secret, seb_quit_password, snapshot_json)) = row else {
        return Ok(None);
    };
    let snapshot: ExamSnapshot = serde_json::from_str(&snapshot_json)?;
    Ok(Some(SessionInternal {
        record,
        hmac_secret,
        seb_quit_password,
        snapshot,
    }))
}

pub fn get_session_internal_by_id(
    conn: &Connection,
    session_id: &str,
) -> Result<SessionInternal, AppError> {
    load_session_internal_where(conn, "WHERE id = ?1", session_id)?
        .ok_or_else(|| AppError::NotFound("Sessione non trovata.".to_string()))
}

pub fn get_session_internal_by_token(
    conn: &Connection,
    session_token: &str,
) -> Result<Option<SessionInternal>, AppError> {
    load_session_internal_where(conn, "WHERE session_token = ?1", session_token)
}

pub fn create_session_with_submissions(
    conn: &mut Connection,
    input: &StartSessionInput,
) -> Result<SessionRecord, AppError> {
    if get_active_session(conn)?.is_some() {
        return Err(AppError::Validation(
            "Esiste già una sessione attiva. Terminala prima di avviarne un’altra.".to_string(),
        ));
    }

    if input.seb_quit_password.trim().is_empty() {
        return Err(AppError::Validation(
            "Inserisci una password docente per sbloccare SEB.".to_string(),
        ));
    }

    let exam = get_exam(conn, &input.exam_id)?;
    if exam.questions.is_empty() {
        return Err(AppError::Validation(
            "La verifica selezionata non contiene domande.".to_string(),
        ));
    }

    let class_name: String = conn
        .query_row(
            "SELECT name FROM classes WHERE id = ?1",
            params![input.class_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound("Classe non trovata.".to_string()))?;

    let students = list_students(conn, &input.class_id)?;
    if students.is_empty() {
        return Err(AppError::Validation(
            "La classe selezionata non contiene studenti.".to_string(),
        ));
    }

    let max_points: f64 = compute_slot_total_points(&exam.questions);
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
    let snapshot_json = serde_json::to_string(&snapshot)?;

    let session_id = Uuid::new_v4().to_string();
    let session_token = random_hex_token(24);
    let hmac_secret = random_hex_token(32);
    let seb_quit_password_stored =
        crate::seb::encode_stored_seb_password_hash(input.seb_quit_password.trim());
    let started_at_dt = Utc::now();
    let ends_at_dt = started_at_dt + Duration::minutes(exam.duration_minutes.max(1));
    let started_at = started_at_dt.to_rfc3339();
    let ends_at = ends_at_dt.to_rfc3339();

    let allowed_run_languages_json =
        serde_json::to_string(&dedup_code_languages(&input.allowed_run_languages))?;
    let seb_kiosk_mode = crate::seb::SebKioskMode::from_str(&input.seb_kiosk_mode).as_str();

    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO sessions (
            id, exam_id, class_id, exam_title_snapshot, class_name_snapshot,
            exam_snapshot_json, session_token, hmac_secret, seb_quit_password,
            seb_config_key, require_seb_header, allow_auto_reauth, allowed_run_languages_json,
            auto_close_on_expiry, seb_kiosk_mode,
            network_mode, access_url, status, duration_minutes, started_at, ends_at, ended_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', ?10, ?11, ?12, ?13, ?14, ?15, '', 'live', ?16, ?17, ?18, NULL)",
        params![
            session_id,
            exam.id,
            input.class_id,
            exam.title,
            class_name,
            snapshot_json,
            session_token,
            hmac_secret,
            seb_quit_password_stored,
            i64::from(input.require_seb_header),
            i64::from(input.allow_auto_reauth),
            allowed_run_languages_json,
            i64::from(input.auto_close_on_expiry),
            seb_kiosk_mode,
            input.network_mode.as_str(),
            exam.duration_minutes,
            started_at,
            ends_at
        ],
    )?;

    for student in students {
        let sub_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO submissions (
                id, session_id, student_id, student_last_name, student_first_name,
                auth_token, status, reauth_pending, reauth_approved_once, extra_minutes,
                question_order_json, option_orders_json, answers_json, client_events_json,
                closed_points, open_code_points, final_points, max_points, grading_status
            ) VALUES (?1, ?2, ?3, ?4, ?5, '', 'not_started', 0, 0, 0, '[]', '{}', '{}', '[]', 0.0, 0.0, 0.0, ?6, 'ungraded')",
            params![
                sub_id,
                session_id,
                student.id,
                student.last_name,
                student.first_name,
                max_points
            ],
        )?;
    }

    crate::assets::copy_exam_assets_to_session(&tx, &exam.id, &session_id)?;

    tx.commit()?;
    get_session_by_id(conn, &session_id)
}

pub fn update_session_network_and_seb(
    conn: &Connection,
    session_id: &str,
    access_url: &str,
    seb_config_key: &str,
    tunnel_provider: &str,
) -> Result<SessionRecord, AppError> {
    let affected = conn.execute(
        "UPDATE sessions SET access_url = ?1, seb_config_key = ?2, tunnel_provider = ?3 WHERE id = ?4",
        params![access_url, seb_config_key, tunnel_provider, session_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Sessione non trovata.".to_string()));
    }
    get_session_by_id(conn, session_id)
}

pub fn close_session(conn: &Connection, session_id: &str) -> Result<SessionRecord, AppError> {
    let ended_at = Utc::now().to_rfc3339();
    let affected = conn.execute(
        "UPDATE sessions SET status = 'closed', ended_at = COALESCE(ended_at, ?1) WHERE id = ?2",
        params![ended_at, session_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Sessione non trovata.".to_string()));
    }
    get_session_by_id(conn, session_id)
}

pub fn delete_session(conn: &Connection, session_id: &str) -> Result<(), AppError> {
    conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])?;
    Ok(())
}

pub fn delete_closed_session(conn: &Connection, session_id: &str) -> Result<(), AppError> {
    let session = get_session_by_id(conn, session_id)?;
    if session.status == SessionStatus::Live {
        return Err(AppError::Validation(
            "Termina la sessione attiva prima di eliminarla.".to_string(),
        ));
    }
    conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])?;
    Ok(())
}

pub fn set_session_security_flags(
    conn: &Connection,
    session_id: &str,
    require_seb_header: bool,
    allow_auto_reauth: bool,
) -> Result<SessionRecord, AppError> {
    let affected = conn.execute(
        "UPDATE sessions
         SET require_seb_header = ?1, allow_auto_reauth = ?2
         WHERE id = ?3",
        params![
            i64::from(require_seb_header),
            i64::from(allow_auto_reauth),
            session_id
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Sessione non trovata.".to_string()));
    }
    get_session_by_id(conn, session_id)
}

pub fn set_session_allowed_run_languages(
    conn: &Connection,
    session_id: &str,
    allowed_run_languages: &[CodeLanguage],
) -> Result<SessionRecord, AppError> {
    let json = serde_json::to_string(&dedup_code_languages(allowed_run_languages))?;
    let affected = conn.execute(
        "UPDATE sessions SET allowed_run_languages_json = ?1 WHERE id = ?2",
        params![json, session_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Sessione non trovata.".to_string()));
    }
    get_session_by_id(conn, session_id)
}

pub fn add_session_time(
    conn: &Connection,
    session_id: &str,
    add_minutes: i64,
) -> Result<SessionRecord, AppError> {
    if !(1..=180).contains(&add_minutes) {
        return Err(AppError::Validation(
            "I minuti aggiuntivi globali devono essere compresi tra 1 e 180.".to_string(),
        ));
    }
    let session = get_session_by_id(conn, session_id)?;
    if session.status != SessionStatus::Live {
        return Err(AppError::Validation(
            "Non è possibile estendere una sessione terminata.".to_string(),
        ));
    }
    let (_dt, new_ends_at) = compute_effective_ends_at(&session.ends_at, add_minutes)?;
    let new_duration = session.duration_minutes + add_minutes;
    conn.execute(
        "UPDATE sessions SET ends_at = ?1, duration_minutes = ?2 WHERE id = ?3",
        params![new_ends_at, new_duration, session_id],
    )?;
    get_session_by_id(conn, session_id)
}

pub fn set_student_extra_time(
    conn: &Connection,
    submission_id: &str,
    extra_minutes: i64,
) -> Result<(), AppError> {
    if !(0..=180).contains(&extra_minutes) {
        return Err(AppError::Validation(
            "Il tempo extra DSA/BES deve essere compreso tra 0 e 180 minuti.".to_string(),
        ));
    }
    let affected = conn.execute(
        "UPDATE submissions SET extra_minutes = ?1 WHERE id = ?2",
        params![extra_minutes, submission_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Consegna non trovata.".to_string()));
    }
    Ok(())
}

pub fn approve_student_reauth(conn: &Connection, submission_id: &str) -> Result<(), AppError> {
    let affected = conn.execute(
        "UPDATE submissions
         SET reauth_approved_once = 1, reauth_pending = 0
         WHERE id = ?1",
        params![submission_id],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound("Consegna non trovata.".to_string()));
    }
    Ok(())
}

pub fn get_submission_student_id(
    conn: &Connection,
    submission_id: &str,
) -> Result<Option<String>, AppError> {
    let sid = conn
        .query_row(
            "SELECT student_id FROM submissions WHERE id = ?1",
            params![submission_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    Ok(sid)
}

fn force_submit_inner(
    conn: &Connection,
    submission_id: &str,
    snapshot: &ExamSnapshot,
    now_iso: &str,
) -> Result<(), AppError> {
    let (status_str, answers_json): (String, String) = conn
        .query_row(
            "SELECT status, answers_json FROM submissions WHERE id = ?1",
            params![submission_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound("Consegna non trovata.".to_string()))?;

    let status = SubmissionStatus::from_str(&status_str)
        .ok_or_else(|| AppError::Internal(format!("Stato consegna non valido: {status_str}")))?;
    if status.is_final() {
        return Ok(());
    }

    let answers: HashMap<String, StudentAnswer> = serde_json::from_str(&answers_json)?;
    conn.execute(
        "UPDATE submissions
         SET status = 'force_submitted',
             submitted_at = COALESCE(submitted_at, ?1),
             reauth_pending = 0,
             reauth_approved_once = 0
         WHERE id = ?2",
        params![now_iso, submission_id],
    )?;
    grading::auto_grade_closed_questions(conn, submission_id, snapshot, &answers)?;
    Ok(())
}

pub fn force_submit_student(conn: &mut Connection, submission_id: &str) -> Result<(), AppError> {
    let session_id: String = conn
        .query_row(
            "SELECT session_id FROM submissions WHERE id = ?1",
            params![submission_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound("Consegna non trovata.".to_string()))?;

    let internal = get_session_internal_by_id(conn, &session_id)?;
    let now_iso = Utc::now().to_rfc3339();
    let tx = conn.transaction()?;
    force_submit_inner(&tx, submission_id, &internal.snapshot, &now_iso)?;
    tx.commit()?;
    Ok(())
}

pub fn force_submit_all(conn: &mut Connection, session_id: &str) -> Result<usize, AppError> {
    let internal = get_session_internal_by_id(conn, session_id)?;
    let now_iso = Utc::now().to_rfc3339();

    let mut stmt = conn.prepare(
        "SELECT id FROM submissions
         WHERE session_id = ?1 AND status IN ('not_started', 'in_progress')",
    )?;
    let ids: Vec<String> = stmt
        .query_map(params![session_id], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    let count = ids.len();
    let tx = conn.transaction()?;
    for sub_id in ids {
        force_submit_inner(&tx, &sub_id, &internal.snapshot, &now_iso)?;
    }
    tx.commit()?;
    Ok(count)
}

pub fn reopen_submission(conn: &Connection, submission_id: &str) -> Result<(), AppError> {
    let session_status: Option<String> = conn
        .query_row(
            "SELECT sess.status
             FROM submissions sub
             JOIN sessions sess ON sess.id = sub.session_id
             WHERE sub.id = ?1",
            params![submission_id],
            |r| r.get(0),
        )
        .optional()?;

    match session_status.as_deref() {
        None => return Err(AppError::NotFound("Consegna non trovata.".to_string())),
        Some("live") => {}
        Some(_) => {
            return Err(AppError::Validation(
                "Puoi riaprire una consegna solo mentre la sessione è live.".to_string(),
            ))
        }
    }

    conn.execute(
        "UPDATE submissions
         SET status = 'in_progress',
             auth_token = '',
             submitted_at = NULL,
             reauth_pending = 0,
             reauth_approved_once = 1
         WHERE id = ?1",
        params![submission_id],
    )?;
    Ok(())
}

pub fn list_session_submissions(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<SubmissionRecord>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, session_id, student_id, student_last_name, student_first_name,
                status, reauth_pending, extra_minutes, started_at, last_saved_at,
                submitted_at, closed_points, open_code_points, final_points, max_points,
                final_grade_tenths, feedback_summary, grading_status, theory_locked_at
         FROM submissions
         WHERE session_id = ?1
         ORDER BY student_last_name COLLATE NOCASE ASC, student_first_name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |r| {
        let status_str: String = r.get(5)?;
        let gstatus_str: String = r.get(17)?;
        Ok(SubmissionRecord {
            id: r.get(0)?,
            session_id: r.get(1)?,
            student_id: r.get(2)?,
            student_last_name: r.get(3)?,
            student_first_name: r.get(4)?,
            status: SubmissionStatus::from_str(&status_str).unwrap_or(SubmissionStatus::NotStarted),
            reauth_pending: r.get::<_, i64>(6)? != 0,
            extra_minutes: r.get(7)?,
            started_at: r.get(8)?,
            last_saved_at: r.get(9)?,
            submitted_at: r.get(10)?,
            theory_locked_at: r.get(18)?,
            closed_points: r.get(11)?,
            open_code_points: r.get(12)?,
            final_points: r.get(13)?,
            max_points: r.get(14)?,
            final_grade_tenths: r.get(15)?,
            feedback_summary: r.get(16)?,
            grading_status: GradingStatus::from_str(&gstatus_str).unwrap_or(GradingStatus::Ungraded),
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn count_answered_questions(
    questions: &[&QuestionRecord],
    answers: &HashMap<String, StudentAnswer>,
) -> usize {
    questions
        .iter()
        .filter(|q| {
            let Some(ans) = answers.get(&q.id) else {
                return false;
            };
            match q.q_type {
                QuestionType::Closed => !ans.selected_indices.is_empty(),
                QuestionType::Open | QuestionType::Code => !ans.text.trim().is_empty(),
            }
        })
        .count()
}

pub fn session_max_effective_ends_at(
    conn: &Connection,
    session_id: &str,
    base_ends_at: &str,
) -> Result<DateTime<Utc>, AppError> {
    let max_extra: i64 = conn.query_row(
        "SELECT COALESCE(MAX(extra_minutes), 0) FROM submissions WHERE session_id = ?1",
        params![session_id],
        |r| r.get(0),
    )?;
    let (dt, _) = compute_effective_ends_at(base_ends_at, max_extra.max(0))?;
    Ok(dt)
}

/// Evaluates whether a live session with `auto_close_on_expiry = true` has passed
/// `max(effective_ends_at) + grace_seconds`. When triggered, force-submits all remaining
/// open submissions and marks the session closed.
pub fn check_and_expire_session(
    conn: &mut Connection,
    session_id: &str,
    grace_seconds: i64,
) -> Result<bool, AppError> {
    let session = get_session_by_id(conn, session_id)?;
    if session.status != SessionStatus::Live || !session.auto_close_on_expiry {
        return Ok(false);
    }
    let max_end = session_max_effective_ends_at(conn, session_id, &session.ends_at)?;
    if Utc::now() < max_end + Duration::seconds(grace_seconds.max(0)) {
        return Ok(false);
    }
    let _ = force_submit_all(conn, session_id)?;
    let _ = close_session(conn, session_id)?;
    Ok(true)
}

pub fn connection_bucket_from_elapsed(seconds: i64) -> &'static str {
    if seconds <= 20 {
        "online"
    } else if seconds <= 45 {
        "stale"
    } else {
        "offline"
    }
}

pub fn get_live_session_overview(
    conn: &Connection,
    session_id: &str,
    server_running: bool,
    locked_students: &HashSet<String>,
    last_seen: &HashMap<String, DateTime<Utc>>,
) -> Result<LiveSessionOverview, AppError> {
    let internal = get_session_internal_by_id(conn, session_id)?;
    let total_questions = group_questions_into_slots(&internal.snapshot.questions).len();
    let now_dt = Utc::now();

    let mut stmt = conn.prepare(
        "SELECT id, session_id, student_id, student_last_name, student_first_name,
                status, reauth_pending, extra_minutes, started_at, last_saved_at,
                submitted_at, answers_json, client_events_json,
                closed_points, open_code_points, final_points, max_points,
                final_grade_tenths, grading_status, theory_locked_at, question_order_json
         FROM submissions
         WHERE session_id = ?1
         ORDER BY student_last_name COLLATE NOCASE ASC, student_first_name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, i64>(6)? != 0,
            r.get::<_, i64>(7)?,
            r.get::<_, Option<String>>(8)?,
            r.get::<_, Option<String>>(9)?,
            r.get::<_, Option<String>>(10)?,
            r.get::<_, String>(11)?,
            r.get::<_, String>(12)?,
            r.get::<_, f64>(13)?,
            r.get::<_, f64>(14)?,
            r.get::<_, f64>(15)?,
            r.get::<_, f64>(16)?,
            r.get::<_, Option<f64>>(17)?,
            r.get::<_, String>(18)?,
            r.get::<_, Option<String>>(19)?,
            r.get::<_, String>(20)?,
        ))
    })?;

    let mut submissions = Vec::new();
    for row_res in rows {
        let row = row_res?;
        let status = SubmissionStatus::from_str(&row.5).unwrap_or(SubmissionStatus::NotStarted);
        let answers: HashMap<String, StudentAnswer> =
            serde_json::from_str(&row.11).unwrap_or_default();
        let client_events: Vec<ClientEvent> = serde_json::from_str(&row.12).unwrap_or_default();
        let grading_status = GradingStatus::from_str(&row.18).unwrap_or(GradingStatus::Ungraded);
        let pin_locked = row
            .2
            .as_ref()
            .is_some_and(|sid| locked_students.contains(sid));

        let (connection_state, last_heartbeat_at, seconds_since_heartbeat) =
            if server_running && status == SubmissionStatus::InProgress {
                let seen_dt = last_seen
                    .get(&row.0)
                    .copied()
                    .or_else(|| {
                        row.9
                            .as_deref()
                            .or(row.8.as_deref())
                            .and_then(|ts| DateTime::parse_from_rfc3339(ts).ok())
                            .map(|d| d.with_timezone(&Utc))
                    });
                if let Some(seen) = seen_dt {
                    let secs = (now_dt - seen).num_seconds().max(0);
                    (
                        connection_bucket_from_elapsed(secs).to_string(),
                        Some(seen.to_rfc3339()),
                        Some(secs),
                    )
                } else {
                    ("offline".to_string(), None, None)
                }
            } else {
                ("idle".to_string(), None, None)
            };

        let q_order: Vec<String> = serde_json::from_str(&row.20).unwrap_or_default();
        let assigned_qs = assigned_questions_for_submission(&internal.snapshot, &q_order);
        let row_total_q = if assigned_qs.is_empty() {
            total_questions
        } else {
            assigned_qs.len()
        };
        let variant_summary = if !q_order.is_empty() {
            let labels: Vec<&str> = assigned_qs
                .iter()
                .filter(|q| !q.variant_group_id.trim().is_empty() && !q.variant_label.trim().is_empty())
                .map(|q| q.variant_label.trim())
                .collect();
            if labels.is_empty() {
                None
            } else if labels.iter().all(|l| *l == labels[0]) && labels.len() > 1 {
                Some(format!("Var {}", labels[0]))
            } else {
                Some(labels.join("·"))
            }
        } else {
            None
        };

        submissions.push(LiveStudentRow {
            id: row.0,
            session_id: row.1,
            student_id: row.2,
            student_last_name: row.3,
            student_first_name: row.4,
            status,
            reauth_pending: row.6,
            extra_minutes: row.7,
            started_at: row.8,
            last_saved_at: row.9,
            submitted_at: row.10,
            theory_locked_at: row.19,
            answered_count: count_answered_questions(&assigned_qs, &answers),
            total_questions: row_total_q,
            client_events,
            pin_locked,
            connection_state,
            last_heartbeat_at,
            seconds_since_heartbeat,
            closed_points: row.13,
            open_code_points: row.14,
            final_points: row.15,
            max_points: row.16,
            final_grade_tenths: row.17,
            grading_status,
            variant_summary,
        });
    }

    Ok(LiveSessionOverview {
        session: internal.record,
        server_running,
        total_questions,
        submissions,
        startup_warning: None,
        has_saved_quit_password: false,
    })
}

pub fn get_exam_public_info(
    conn: &Connection,
    session: &SessionInternal,
) -> Result<ExamPublicInfoResponse, AppError> {
    let mut stmt = conn.prepare(
        "SELECT student_id, student_last_name, student_first_name, status, reauth_pending, reauth_approved_once
         FROM submissions
         WHERE session_id = ?1 AND student_id IS NOT NULL
         ORDER BY student_last_name COLLATE NOCASE ASC, student_first_name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map(params![session.record.id], |r| {
        let status_str: String = r.get(3)?;
        let status = SubmissionStatus::from_str(&status_str).unwrap_or(SubmissionStatus::NotStarted);
        let reauth_approved_once = r.get::<_, i64>(5)? != 0;
        Ok(PublicStudentInfo {
            id: r.get(0)?,
            last_name: r.get(1)?,
            first_name: r.get(2)?,
            reopen_granted: status == SubmissionStatus::InProgress && reauth_approved_once,
            status,
            reauth_pending: r.get::<_, i64>(4)? != 0,
        })
    })?;
    let mut students = Vec::new();
    for r in rows {
        students.push(r?);
    }

    Ok(ExamPublicInfoResponse {
        exam_title: session.snapshot.title.clone(),
        subject: session.snapshot.subject.clone(),
        duration_minutes: session.record.duration_minutes,
        ends_at: session.record.ends_at.clone(),
        server_now: Utc::now().to_rfc3339(),
        students,
    })
}

fn build_sanitized_questions(
    snapshot: &ExamSnapshot,
    question_order: &[String],
    option_orders: &HashMap<String, Vec<usize>>,
) -> Vec<SanitizedQuestion> {
    let ordered_questions = assigned_questions_for_submission(snapshot, question_order);

    ordered_questions
        .into_iter()
        .enumerate()
        .map(|(idx, q)| {
            let options = if q.q_type == QuestionType::Closed {
                let mut indices = option_orders
                    .get(&q.id)
                    .cloned()
                    .unwrap_or_else(|| (0..q.options.len()).collect());
                if indices.len() != q.options.len() {
                    indices = (0..q.options.len()).collect();
                }
                indices
                    .into_iter()
                    .filter_map(|orig_idx| {
                        q.options.get(orig_idx).map(|text| SanitizedOption {
                            index: orig_idx,
                            text: text.clone(),
                        })
                    })
                    .collect()
            } else {
                Vec::new()
            };

            SanitizedQuestion {
                id: q.id.clone(),
                number: idx + 1,
                q_type: q.q_type.clone(),
                prompt_md: q.prompt_md.clone(),
                options,
                multi_select: q.q_type == QuestionType::Closed
                    && q.correct_option_indices.len() > 1,
                code_language: q.code_language.clone(),
                starter_code: q.starter_code.clone(),
                allow_code_run: q.q_type == QuestionType::Code && q.allow_code_run,
                code_setup_script: if q.q_type == QuestionType::Code && q.allow_code_run {
                    q.code_setup_script.clone()
                } else {
                    String::new()
                },
                sample_stdin: if q.q_type == QuestionType::Code && q.allow_code_run {
                    q.sample_stdin.clone()
                } else {
                    String::new()
                },
                max_points: q.max_points,
            }
        })
        .collect()
}

fn append_client_events(existing: &mut Vec<ClientEvent>, incoming: Vec<ClientEvent>) {
    for mut ev in incoming {
        let allowed = matches!(
            ev.event.as_str(),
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
        );
        if !allowed {
            continue;
        }
        if ev.at.len() > 64 {
            ev.at.truncate(64);
        }
        if let Some(ref mut qid) = ev.question_id {
            if qid.len() > 64 {
                qid.truncate(64);
            }
        }
        existing.push(ev);
    }
    if existing.len() > MAX_CLIENT_EVENTS {
        let excess = existing.len() - MAX_CLIENT_EVENTS;
        existing.drain(0..excess);
    }
}

pub fn validate_answers_against_snapshot(
    snapshot: &ExamSnapshot,
    answers: &HashMap<String, StudentAnswer>,
) -> Result<(), AppError> {
    let q_map: HashMap<&str, &QuestionRecord> =
        snapshot.questions.iter().map(|q| (q.id.as_str(), q)).collect();
    for (qid, ans) in answers {
        let Some(q) = q_map.get(qid.as_str()) else {
            return Err(AppError::Validation(format!(
                "Domanda non riconosciuta nella sessione: {qid}"
            )));
        };
        if ans.text.len() > MAX_SINGLE_ANSWER_BYTES {
            return Err(AppError::Validation(
                "Una risposta supera il limite consentito di 64 KB.".to_string(),
            ));
        }
        if ans.selected_indices.len() > 256 {
            return Err(AppError::Validation(
                "Troppe opzioni selezionate in una domanda.".to_string(),
            ));
        }
        if q.q_type == QuestionType::Closed {
            for &idx in &ans.selected_indices {
                if idx >= q.options.len() {
                    return Err(AppError::Validation(
                        "Indice opzione fuori intervallo.".to_string(),
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn find_submission_by_bearer(
    conn: &Connection,
    session_id: &str,
    bearer_token: &str,
) -> Result<Option<String>, AppError> {
    if bearer_token.trim().is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT id, auth_token FROM submissions
         WHERE session_id = ?1 AND auth_token != ''",
    )?;
    let rows = stmt.query_map(params![session_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut matched: Option<String> = None;
    for row in rows {
        let (sub_id, token) = row?;
        if constant_time_eq_str(&token, bearer_token) {
            matched = Some(sub_id);
        }
    }
    Ok(matched)
}

pub fn exam_has_both_sections(snapshot: &ExamSnapshot) -> bool {
    if !snapshot.lock_sections {
        return false;
    }
    let has_theory = snapshot
        .questions
        .iter()
        .any(|q| q.q_type != QuestionType::Code);
    let has_code = snapshot
        .questions
        .iter()
        .any(|q| q.q_type == QuestionType::Code);
    has_theory && has_code
}

/// Server-side invariant (`I29`): when sequential sections are enabled on an exam containing
/// both theory and code questions:
/// - Before `theory_locked_at` is set, only theory (`closed`/`open`) answers are accepted.
/// - After `theory_locked_at` is set, existing theory answers are frozen immutably and only
///   `code` answers may be updated.
fn merge_section_enforced_answers(
    snapshot: &ExamSnapshot,
    existing: &HashMap<String, StudentAnswer>,
    incoming: HashMap<String, StudentAnswer>,
    theory_locked_at: Option<&str>,
) -> HashMap<String, StudentAnswer> {
    if !exam_has_both_sections(snapshot) {
        return incoming;
    }
    let q_types: HashMap<&str, &QuestionType> = snapshot
        .questions
        .iter()
        .map(|q| (q.id.as_str(), &q.q_type))
        .collect();

    let mut merged = HashMap::new();
    if theory_locked_at.is_none() {
        for (qid, ans) in incoming {
            if matches!(q_types.get(qid.as_str()), Some(QuestionType::Closed | QuestionType::Open)) {
                merged.insert(qid, ans);
            }
        }
    } else {
        for (qid, ans) in existing {
            if matches!(q_types.get(qid.as_str()), Some(QuestionType::Closed | QuestionType::Open)) {
                merged.insert(qid.clone(), ans.clone());
            }
        }
        for (qid, ans) in incoming {
            if matches!(q_types.get(qid.as_str()), Some(QuestionType::Code)) {
                merged.insert(qid, ans);
            }
        }
    }
    merged
}

pub fn authenticate_student(
    conn: &mut Connection,
    session: &SessionInternal,
    student_id: &str,
    pin_code: &str,
) -> Result<AuthOutcome, AppError> {
    let row = conn
        .query_row(
            "SELECT sub.id, sub.student_last_name, sub.student_first_name,
                    sub.status, sub.reauth_approved_once, sub.extra_minutes,
                    sub.question_order_json, sub.option_orders_json, sub.answers_json,
                    sub.client_events_json, sub.submitted_at, stu.pin_code, sub.theory_locked_at
             FROM submissions sub
             JOIN students stu ON stu.id = sub.student_id
             WHERE sub.session_id = ?1 AND sub.student_id = ?2",
            params![session.record.id, student_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, i64>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, Option<String>>(12)?,
                ))
            },
        )
        .optional()?;

    let Some(data) = row else {
        return Ok(AuthOutcome::InvalidCredentials);
    };

    if pin_code.trim().is_empty() || !constant_time_eq_str(&data.11, pin_code.trim()) {
        return Ok(AuthOutcome::InvalidCredentials);
    }

    let status = SubmissionStatus::from_str(&data.3).unwrap_or(SubmissionStatus::NotStarted);
    if status.is_final() {
        return Ok(AuthOutcome::AlreadySubmitted {
            submitted_at: data.10.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: data.0,
        });
    }

    let (effective_dt_check, _) = compute_effective_ends_at(&session.record.ends_at, data.5)?;
    if Utc::now() > effective_dt_check {
        return Ok(AuthOutcome::SessionExpired);
    }

    if status == SubmissionStatus::InProgress && !session.record.allow_auto_reauth && !data.4 {
        conn.execute(
            "UPDATE submissions SET reauth_pending = 1 WHERE id = ?1",
            params![data.0],
        )?;
        return Ok(AuthOutcome::ReauthRequired);
    }

    let now_iso = Utc::now().to_rfc3339();
    let new_token = random_hex_token(24);
    let mut events: Vec<ClientEvent> = serde_json::from_str(&data.9).unwrap_or_default();
    let saved_answers: HashMap<String, StudentAnswer> =
        serde_json::from_str(&data.8).unwrap_or_default();

    let (question_order, option_orders) = if status == SubmissionStatus::NotStarted {
        // Count already-assigned variant IDs in this session to ensure balanced distribution (`#9`)
        let mut assigned_counts: HashMap<String, usize> = HashMap::new();
        {
            let mut c_stmt = conn.prepare(
                "SELECT question_order_json FROM submissions
                 WHERE session_id = ?1 AND question_order_json != '[]'",
            )?;
            let c_rows = c_stmt.query_map(params![session.record.id], |r| r.get::<_, String>(0))?;
            for cr in c_rows {
                if let Ok(list) = serde_json::from_str::<Vec<String>>(&cr?) {
                    for qid in list {
                        *assigned_counts.entry(qid).or_insert(0) += 1;
                    }
                }
            }
        }

        let mut rng = rand::rngs::OsRng;
        let slots = group_questions_into_slots(&session.snapshot.questions);
        let mut chosen: Vec<&QuestionRecord> = Vec::with_capacity(slots.len());
        for slot in slots {
            if slot.len() == 1 {
                chosen.push(slot[0]);
            } else {
                let min_cnt = slot
                    .iter()
                    .map(|q| assigned_counts.get(&q.id).copied().unwrap_or(0))
                    .min()
                    .unwrap_or(0);
                let tied: Vec<&QuestionRecord> = slot
                    .into_iter()
                    .filter(|q| assigned_counts.get(&q.id).copied().unwrap_or(0) == min_cnt)
                    .collect();
                let pick = tied[rng.gen_range(0..tied.len())];
                chosen.push(pick);
            }
        }

        let q_order: Vec<String> = if exam_has_both_sections(&session.snapshot) {
            let mut theory_ids: Vec<String> = chosen
                .iter()
                .filter(|q| q.q_type != QuestionType::Code)
                .map(|q| q.id.clone())
                .collect();
            let mut code_ids: Vec<String> = chosen
                .iter()
                .filter(|q| q.q_type == QuestionType::Code)
                .map(|q| q.id.clone())
                .collect();
            if session.snapshot.shuffle_questions {
                theory_ids.shuffle(&mut rng);
                code_ids.shuffle(&mut rng);
            }
            theory_ids.extend(code_ids);
            theory_ids
        } else {
            let mut all_ids: Vec<String> = chosen.iter().map(|q| q.id.clone()).collect();
            if session.snapshot.shuffle_questions {
                all_ids.shuffle(&mut rng);
            }
            all_ids
        };

        let mut opt_orders: HashMap<String, Vec<usize>> = HashMap::new();
        for q in &chosen {
            if q.q_type == QuestionType::Closed {
                let mut ord: Vec<usize> = (0..q.options.len()).collect();
                if session.snapshot.shuffle_options {
                    ord.shuffle(&mut rng);
                }
                opt_orders.insert(q.id.clone(), ord);
            }
        }
        (q_order, opt_orders)
    } else {
        append_client_events(
            &mut events,
            vec![ClientEvent {
                event: "reauth_completed".to_string(),
                at: now_iso.clone(),
                question_id: None,
                chars: None,
            }],
        );
        let q_order: Vec<String> = serde_json::from_str(&data.6).unwrap_or_default();
        let opt_orders: HashMap<String, Vec<usize>> =
            serde_json::from_str(&data.7).unwrap_or_default();
        (q_order, opt_orders)
    };

    let q_order_json = serde_json::to_string(&question_order)?;
    let opt_orders_json = serde_json::to_string(&option_orders)?;
    let events_json = serde_json::to_string(&events)?;

    conn.execute(
        "UPDATE submissions
         SET auth_token = ?1,
             status = 'in_progress',
             reauth_pending = 0,
             reauth_approved_once = 0,
             question_order_json = ?2,
             option_orders_json = ?3,
             client_events_json = ?4,
             started_at = COALESCE(started_at, ?5),
             last_saved_at = COALESCE(last_saved_at, ?5)
         WHERE id = ?6",
        params![
            new_token,
            q_order_json,
            opt_orders_json,
            events_json,
            now_iso,
            data.0
        ],
    )?;

    let (_dt, effective_ends_at) = compute_effective_ends_at(&session.record.ends_at, data.5)?;
    let submission_hmac_key =
        crate::backup::derive_submission_hmac_key(&session.hmac_secret, &session.record.id, &data.0);
    let questions = build_sanitized_questions(&session.snapshot, &question_order, &option_orders);

    Ok(AuthOutcome::Authorized(AuthorizedExamPayload {
        session_id: session.record.id.clone(),
        submission_id: data.0,
        student_id: student_id.to_string(),
        student_name: format!("{} {}", data.1, data.2),
        exam_title: session.snapshot.title.clone(),
        subject: session.snapshot.subject.clone(),
        auth_token: new_token,
        submission_hmac_key,
        effective_ends_at,
        server_now: now_iso,
        allowed_run_languages: session.record.allowed_run_languages.clone(),
        lock_sections: exam_has_both_sections(&session.snapshot),
        render_prompt_code_as_image: session.snapshot.render_prompt_code_as_image,
        theory_locked_at: data.12,
        saved_answers,
        questions,
    }))
}

pub fn resume_student(
    conn: &Connection,
    session: &SessionInternal,
    bearer_token: &str,
) -> Result<ResumeOutcome, AppError> {
    let Some(sub_id) = find_submission_by_bearer(conn, &session.record.id, bearer_token)? else {
        return Ok(ResumeOutcome::Unauthorized);
    };

    let row = conn.query_row(
        "SELECT student_id, student_last_name, student_first_name, status, extra_minutes,
                question_order_json, option_orders_json, answers_json, client_events_json,
                submitted_at, theory_locked_at
         FROM submissions WHERE id = ?1",
        params![sub_id],
        |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, Option<String>>(10)?,
            ))
        },
    )?;

    let status = SubmissionStatus::from_str(&row.3).unwrap_or(SubmissionStatus::NotStarted);
    if status.is_final() {
        return Ok(ResumeOutcome::AlreadySubmitted {
            status,
            submitted_at: row.9.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: sub_id,
        });
    }
    if status != SubmissionStatus::InProgress {
        return Ok(ResumeOutcome::Unauthorized);
    }

    let now_iso = Utc::now().to_rfc3339();
    let mut events: Vec<ClientEvent> = serde_json::from_str(&row.8).unwrap_or_default();
    append_client_events(
        &mut events,
        vec![ClientEvent {
            event: "page_reload".to_string(),
            at: now_iso.clone(),
            question_id: None,
            chars: None,
        }],
    );
    let events_json = serde_json::to_string(&events)?;
    conn.execute(
        "UPDATE submissions SET client_events_json = ?1 WHERE id = ?2",
        params![events_json, sub_id],
    )?;

    let question_order: Vec<String> = serde_json::from_str(&row.5).unwrap_or_default();
    let option_orders: HashMap<String, Vec<usize>> =
        serde_json::from_str(&row.6).unwrap_or_default();
    let saved_answers: HashMap<String, StudentAnswer> =
        serde_json::from_str(&row.7).unwrap_or_default();
    let (_dt, effective_ends_at) = compute_effective_ends_at(&session.record.ends_at, row.4)?;
    let submission_hmac_key =
        crate::backup::derive_submission_hmac_key(&session.hmac_secret, &session.record.id, &sub_id);
    let questions = build_sanitized_questions(&session.snapshot, &question_order, &option_orders);

    Ok(ResumeOutcome::Authorized(AuthorizedExamPayload {
        session_id: session.record.id.clone(),
        submission_id: sub_id,
        student_id: row.0.unwrap_or_default(),
        student_name: format!("{} {}", row.1, row.2),
        exam_title: session.snapshot.title.clone(),
        subject: session.snapshot.subject.clone(),
        auth_token: bearer_token.to_string(),
        submission_hmac_key,
        effective_ends_at,
        server_now: now_iso,
        allowed_run_languages: session.record.allowed_run_languages.clone(),
        lock_sections: exam_has_both_sections(&session.snapshot),
        render_prompt_code_as_image: session.snapshot.render_prompt_code_as_image,
        theory_locked_at: row.10,
        saved_answers,
        questions,
    }))
}

pub fn autosave_student(
    conn: &Connection,
    session: &SessionInternal,
    bearer_token: &str,
    answers: HashMap<String, StudentAnswer>,
    new_events: Vec<ClientEvent>,
) -> Result<AutosaveOutcome, AppError> {
    let Some(sub_id) = find_submission_by_bearer(conn, &session.record.id, bearer_token)? else {
        return Ok(AutosaveOutcome::Unauthorized);
    };

    let (status_str, extra_minutes, existing_answers_json, events_json, submitted_at, theory_locked_at): (
        String,
        i64,
        String,
        String,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT status, extra_minutes, answers_json, client_events_json, submitted_at, theory_locked_at
         FROM submissions WHERE id = ?1",
        params![sub_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;

    let status = SubmissionStatus::from_str(&status_str).unwrap_or(SubmissionStatus::NotStarted);
    if status.is_final() {
        return Ok(AutosaveOutcome::ConflictFinal {
            status,
            submitted_at: submitted_at.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: sub_id,
        });
    }
    if status != SubmissionStatus::InProgress {
        return Ok(AutosaveOutcome::Unauthorized);
    }

    validate_answers_against_snapshot(&session.snapshot, &answers)?;
    let existing_answers: HashMap<String, StudentAnswer> =
        serde_json::from_str(&existing_answers_json).unwrap_or_default();
    let effective_answers = merge_section_enforced_answers(
        &session.snapshot,
        &existing_answers,
        answers,
        theory_locked_at.as_deref(),
    );
    let mut events: Vec<ClientEvent> = serde_json::from_str(&events_json).unwrap_or_default();
    append_client_events(&mut events, new_events);

    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339();
    let answers_json = serde_json::to_string(&effective_answers)?;
    let merged_events_json = serde_json::to_string(&events)?;

    conn.execute(
        "UPDATE submissions
         SET answers_json = ?1,
             client_events_json = ?2,
             last_saved_at = ?3
         WHERE id = ?4",
        params![answers_json, merged_events_json, now_iso, sub_id],
    )?;

    let (effective_dt, effective_ends_at) =
        compute_effective_ends_at(&session.record.ends_at, extra_minutes)?;
    let remaining_seconds = (effective_dt - now_dt).num_seconds().max(0);
    let auto_submit_required = now_dt >= effective_dt;

    Ok(AutosaveOutcome::Saved {
        submission_id: sub_id,
        server_now: now_iso,
        effective_ends_at,
        remaining_seconds,
        auto_submit_required,
        allowed_run_languages: session.record.allowed_run_languages.clone(),
    })
}

pub fn heartbeat_student(
    conn: &Connection,
    session: &SessionInternal,
    bearer_token: &str,
    new_events: Vec<ClientEvent>,
) -> Result<HeartbeatOutcome, AppError> {
    let Some(sub_id) = find_submission_by_bearer(conn, &session.record.id, bearer_token)? else {
        return Ok(HeartbeatOutcome::Unauthorized);
    };

    let (status_str, extra_minutes, events_json, submitted_at): (
        String,
        i64,
        String,
        Option<String>,
    ) = conn.query_row(
        "SELECT status, extra_minutes, client_events_json, submitted_at
         FROM submissions WHERE id = ?1",
        params![sub_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;

    let status = SubmissionStatus::from_str(&status_str).unwrap_or(SubmissionStatus::NotStarted);
    if status.is_final() {
        return Ok(HeartbeatOutcome::ConflictFinal {
            status,
            submitted_at: submitted_at.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: sub_id,
        });
    }
    if status != SubmissionStatus::InProgress {
        return Ok(HeartbeatOutcome::Unauthorized);
    }

    if !new_events.is_empty() {
        let mut events: Vec<ClientEvent> = serde_json::from_str(&events_json).unwrap_or_default();
        let before_len = events.len();
        append_client_events(&mut events, new_events);
        if events.len() != before_len {
            let merged_events_json = serde_json::to_string(&events)?;
            conn.execute(
                "UPDATE submissions SET client_events_json = ?1 WHERE id = ?2",
                params![merged_events_json, sub_id],
            )?;
        }
    }

    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339();
    let (effective_dt, effective_ends_at) =
        compute_effective_ends_at(&session.record.ends_at, extra_minutes)?;
    let remaining_seconds = (effective_dt - now_dt).num_seconds().max(0);
    let auto_submit_required = now_dt >= effective_dt;

    Ok(HeartbeatOutcome::Alive {
        submission_id: sub_id,
        server_now: now_iso,
        effective_ends_at,
        remaining_seconds,
        extra_minutes,
        auto_submit_required,
        allowed_run_languages: session.record.allowed_run_languages.clone(),
    })
}

pub fn lock_theory_section(
    conn: &Connection,
    session: &SessionInternal,
    bearer_token: &str,
    answers: HashMap<String, StudentAnswer>,
    new_events: Vec<ClientEvent>,
) -> Result<LockTheoryOutcome, AppError> {
    let Some(sub_id) = find_submission_by_bearer(conn, &session.record.id, bearer_token)? else {
        return Ok(LockTheoryOutcome::Unauthorized);
    };

    let (status_str, existing_answers_json, events_json, submitted_at, existing_lock): (
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT status, answers_json, client_events_json, submitted_at, theory_locked_at
         FROM submissions WHERE id = ?1",
        params![sub_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;

    let status = SubmissionStatus::from_str(&status_str).unwrap_or(SubmissionStatus::NotStarted);
    if status.is_final() {
        return Ok(LockTheoryOutcome::ConflictFinal {
            status,
            submitted_at: submitted_at.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: sub_id,
        });
    }
    if status != SubmissionStatus::InProgress {
        return Ok(LockTheoryOutcome::Unauthorized);
    }

    if let Some(already_locked) = existing_lock {
        return Ok(LockTheoryOutcome::Locked {
            submission_id: sub_id,
            theory_locked_at: already_locked,
        });
    }

    validate_answers_against_snapshot(&session.snapshot, &answers)?;
    let existing_answers: HashMap<String, StudentAnswer> =
        serde_json::from_str(&existing_answers_json).unwrap_or_default();
    let theory_only_answers =
        merge_section_enforced_answers(&session.snapshot, &existing_answers, answers, None);

    let now_iso = Utc::now().to_rfc3339();
    let mut events: Vec<ClientEvent> = serde_json::from_str(&events_json).unwrap_or_default();
    append_client_events(&mut events, new_events);
    append_client_events(
        &mut events,
        vec![ClientEvent {
            event: "section_locked".to_string(),
            at: now_iso.clone(),
            question_id: None,
            chars: None,
        }],
    );

    let answers_json = serde_json::to_string(&theory_only_answers)?;
    let merged_events_json = serde_json::to_string(&events)?;
    conn.execute(
        "UPDATE submissions
         SET answers_json = ?1,
             client_events_json = ?2,
             theory_locked_at = ?3,
             last_saved_at = ?3
         WHERE id = ?4",
        params![answers_json, merged_events_json, now_iso, sub_id],
    )?;

    Ok(LockTheoryOutcome::Locked {
        submission_id: sub_id,
        theory_locked_at: now_iso,
    })
}

pub fn submit_student(
    conn: &mut Connection,
    session: &SessionInternal,
    bearer_token: &str,
    answers: HashMap<String, StudentAnswer>,
    new_events: Vec<ClientEvent>,
) -> Result<SubmitOutcome, AppError> {
    let Some(sub_id) = find_submission_by_bearer(conn, &session.record.id, bearer_token)? else {
        return Ok(SubmitOutcome::Unauthorized);
    };

    let row = conn.query_row(
        "SELECT student_last_name, student_first_name, status, extra_minutes,
                answers_json, client_events_json, submitted_at, closed_points, max_points,
                theory_locked_at
         FROM submissions WHERE id = ?1",
        params![sub_id],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, f64>(7)?,
                r.get::<_, f64>(8)?,
                r.get::<_, Option<String>>(9)?,
            ))
        },
    )?;

    let current_status =
        SubmissionStatus::from_str(&row.2).unwrap_or(SubmissionStatus::NotStarted);
    if current_status.is_final() {
        let existing_answers: HashMap<String, StudentAnswer> =
            serde_json::from_str(&row.4).unwrap_or_default();
        let existing_events: Vec<ClientEvent> = serde_json::from_str(&row.5).unwrap_or_default();
        return Ok(SubmitOutcome::Submitted(SubmitResult {
            submitted_at: row.6.unwrap_or_else(|| Utc::now().to_rfc3339()),
            receipt_id: sub_id,
            status: current_status,
            session_id: session.record.id.clone(),
            student_last_name: row.0,
            student_first_name: row.1,
            closed_points: row.7,
            max_points: row.8,
            answers: existing_answers,
            client_events: existing_events,
            newly_submitted: false,
        }));
    }

    if current_status != SubmissionStatus::InProgress {
        return Ok(SubmitOutcome::Unauthorized);
    }

    validate_answers_against_snapshot(&session.snapshot, &answers)?;
    let existing_answers: HashMap<String, StudentAnswer> =
        serde_json::from_str(&row.4).unwrap_or_default();
    let answers = merge_section_enforced_answers(
        &session.snapshot,
        &existing_answers,
        answers,
        row.9.as_deref(),
    );
    let mut events: Vec<ClientEvent> = serde_json::from_str(&row.5).unwrap_or_default();
    append_client_events(&mut events, new_events);

    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339();
    let (effective_dt, _) = compute_effective_ends_at(&session.record.ends_at, row.3)?;
    let final_status = if now_dt > effective_dt + Duration::seconds(LATE_GRACE_SECONDS) {
        SubmissionStatus::Late
    } else {
        SubmissionStatus::Submitted
    };

    let answers_json = serde_json::to_string(&answers)?;
    let events_json = serde_json::to_string(&events)?;

    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE submissions
         SET status = ?1,
             answers_json = ?2,
             client_events_json = ?3,
             last_saved_at = ?4,
             submitted_at = ?4,
             reauth_pending = 0,
             reauth_approved_once = 0
         WHERE id = ?5",
        params![
            final_status.as_str(),
            answers_json,
            events_json,
            now_iso,
            sub_id
        ],
    )?;
    let (closed_points, _final_points) =
        grading::auto_grade_closed_questions(&tx, &sub_id, &session.snapshot, &answers)?;
    tx.commit()?;

    let q_order = load_submission_question_order(conn, &sub_id)?;
    let max_points: f64 = assigned_questions_for_submission(&session.snapshot, &q_order)
        .iter()
        .map(|q| q.max_points.max(0.0))
        .sum();

    Ok(SubmitOutcome::Submitted(SubmitResult {
        submitted_at: now_iso,
        receipt_id: sub_id,
        status: final_status,
        session_id: session.record.id.clone(),
        student_last_name: row.0,
        student_first_name: row.1,
        closed_points,
        max_points,
        answers,
        client_events: events,
        newly_submitted: true,
    }))
}
