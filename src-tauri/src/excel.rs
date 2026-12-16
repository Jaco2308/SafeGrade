use std::collections::{HashMap, HashSet};
use std::path::Path;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use rusqlite::{params, Connection};
use rust_xlsxwriter::{Format, Workbook};

use crate::assets;
use crate::db::queries;
use crate::error::AppError;
use crate::grading;
use crate::models::{
    CriterionBreakdown, QuestionGradeRecord, QuestionRecord, QuestionType, StudentAnswer,
};

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn load_grades_by_submission(
    conn: &Connection,
    submission_id: &str,
) -> Result<HashMap<String, QuestionGradeRecord>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, submission_id, question_id, points_awarded, max_points,
                criteria_breakdown_json, comment, graded_by, graded_by_detail
         FROM question_grades WHERE submission_id = ?1",
    )?;
    let rows = stmt.query_map(params![submission_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, f64>(3)?,
            r.get::<_, f64>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
        ))
    })?;

    let mut map = HashMap::new();
    for r_res in rows {
        let r = r_res?;
        let breakdown: Vec<CriterionBreakdown> = serde_json::from_str(&r.5).unwrap_or_default();
        let graded_by = match r.7.as_str() {
            "auto" => crate::models::GradedBy::Auto,
            "ollama" => crate::models::GradedBy::Ollama,
            "antigravity" => crate::models::GradedBy::Antigravity,
            "ai" => crate::models::GradedBy::Ai,
            _ => crate::models::GradedBy::Teacher,
        };
        map.insert(
            r.2.clone(),
            QuestionGradeRecord {
                id: r.0,
                submission_id: r.1,
                question_id: r.2,
                points_awarded: r.3,
                max_points: r.4,
                criteria_breakdown: breakdown,
                comment: r.6,
                graded_by,
                graded_by_detail: r.8,
            },
        );
    }
    Ok(map)
}

fn status_label_it(s: &crate::models::SubmissionStatus) -> &'static str {
    match s {
        crate::models::SubmissionStatus::NotStarted => "Non avviato",
        crate::models::SubmissionStatus::InProgress => "In corso",
        crate::models::SubmissionStatus::Submitted => "Consegnato",
        crate::models::SubmissionStatus::Late => "In ritardo",
        crate::models::SubmissionStatus::OfflineImported => "Import offline",
        crate::models::SubmissionStatus::ForceSubmitted => "Forzato",
    }
}

fn format_question_detail_cell(
    q: &QuestionRecord,
    grade: Option<&QuestionGradeRecord>,
) -> String {
    let mut parts = Vec::new();
    if !q.variant_label.trim().is_empty() {
        parts.push(format!("[Var {}]", q.variant_label.trim()));
    }
    if let Some(g) = grade {
        if q.q_type != QuestionType::Closed && !g.criteria_breakdown.is_empty() {
            let crit_str: Vec<String> = g
                .criteria_breakdown
                .iter()
                .map(|c| format!("{}: {}/{}", c.label, c.points_awarded, c.max_points))
                .collect();
            parts.push(crit_str.join("; "));
        }
        if !g.comment.trim().is_empty() {
            parts.push(g.comment.trim().to_string());
        }
    }
    parts.join(" — ")
}

fn strip_sg_asset_markdown(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(img_start) = rest.find("![") {
        let after_bang = &rest[img_start + 2..];
        if let Some(close_br) = after_bang.find("](") {
            let after_paren = &after_bang[close_br + 2..];
            if after_paren.starts_with("sg-asset://") {
                if let Some(close_p) = after_paren.find(')') {
                    out.push_str(&rest[..img_start]);
                    rest = &after_paren[close_p + 1..];
                    continue;
                }
            }
        }
        out.push_str(&rest[..img_start + 2]);
        rest = after_bang;
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// Exports a 2-sheet Excel workbook (`Voti Classe`, `Dettaglio Domande`) where all user/student/AI
/// strings are strictly written via `write_string` to neutralize spreadsheet Formula Injection (`I16`).
pub fn export_excel(
    conn: &Connection,
    session_id: &str,
    target_path: &Path,
) -> Result<(), AppError> {
    let internal = queries::get_session_internal_by_id(conn, session_id)?;
    let submissions = queries::list_session_submissions(conn, session_id)?;

    let mut workbook = Workbook::new();
    let header_fmt = Format::new().set_bold();
    let num_fmt = Format::new().set_num_format("0.00");

    // Sheet 1: Voti Classe
    let sheet1 = workbook.add_worksheet();
    sheet1
        .set_name("Voti Classe")
        .map_err(|e| AppError::Internal(format!("Errore Excel sheet1: {e}")))?;
    sheet1
        .set_freeze_panes(1, 0)
        .map_err(|e| AppError::Internal(format!("Errore Excel freeze: {e}")))?;

    let headers1 = [
        "Cognome",
        "Nome",
        "Stato",
        "Punti Chiuse",
        "Punti Aperte-Codice",
        "Totale",
        "Max",
        "%",
        "Voto (1-10)",
        "Giudizio",
    ];
    for (col, title) in headers1.iter().enumerate() {
        sheet1
            .write_string_with_format(0, col as u16, *title, &header_fmt)
            .map_err(|e| AppError::Internal(format!("Errore Excel header: {e}")))?;
    }

    let widths1 = [18.0, 18.0, 15.0, 13.0, 18.0, 11.0, 11.0, 10.0, 12.0, 24.0];
    for (col, w) in widths1.iter().enumerate() {
        let _ = sheet1.set_column_width(col as u16, *w);
    }

    for (idx, sub) in submissions.iter().enumerate() {
        let row = (idx + 1) as u32;
        let pct = if sub.max_points > 0.0 {
            ((sub.final_points / sub.max_points).clamp(0.0, 1.0)) * 100.0
        } else {
            0.0
        };
        let judgment = grading::compute_judgment_label(
            &internal.snapshot.grading_grid,
            sub.final_points,
            sub.max_points,
            sub.final_grade_tenths,
        );

        sheet1
            .write_string(row, 0, &sub.student_last_name)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_string(row, 1, &sub.student_first_name)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_string(row, 2, status_label_it(&sub.status))
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_number_with_format(row, 3, sub.closed_points, &num_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_number_with_format(row, 4, sub.open_code_points, &num_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_number_with_format(row, 5, sub.final_points, &num_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_number_with_format(row, 6, sub.max_points, &num_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_number_with_format(row, 7, pct, &num_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        if let Some(grade) = sub.final_grade_tenths {
            sheet1
                .write_number_with_format(row, 8, grade, &num_fmt)
                .map_err(|e| AppError::Internal(e.to_string()))?;
        } else {
            sheet1
                .write_string(row, 8, "")
                .map_err(|e| AppError::Internal(e.to_string()))?;
        }
        sheet1
            .write_string(row, 9, &judgment)
            .map_err(|e| AppError::Internal(e.to_string()))?;
    }

    if !submissions.is_empty() {
        let last_row_excel = submissions.len() + 1;
        let _ = sheet1.autofilter(0, 0, submissions.len() as u32, 9);

        let sum_row_avg = (submissions.len() + 2) as u32;
        sheet1
            .write_string_with_format(sum_row_avg, 0, "Media Classe", &header_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_formula_with_format(
                sum_row_avg,
                8,
                format!("=AVERAGE(I2:I{last_row_excel})").as_str(),
                &num_fmt,
            )
            .map_err(|e| AppError::Internal(e.to_string()))?;

        let sum_row_pass = (submissions.len() + 3) as u32;
        sheet1
            .write_string_with_format(sum_row_pass, 0, "Sufficienti (>=6)", &header_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet1
            .write_formula(
                sum_row_pass,
                8,
                format!("=COUNTIF(I2:I{last_row_excel},\">=6\")").as_str(),
            )
            .map_err(|e| AppError::Internal(e.to_string()))?;
    }

    // Sheet 2: Dettaglio Domande
    let sheet2 = workbook.add_worksheet();
    sheet2
        .set_name("Dettaglio Domande")
        .map_err(|e| AppError::Internal(format!("Errore Excel sheet2: {e}")))?;
    sheet2
        .set_freeze_panes(1, 0)
        .map_err(|e| AppError::Internal(format!("Errore Excel freeze: {e}")))?;

    let base_cols = ["Cognome", "Nome", "Stato"];
    for (col, title) in base_cols.iter().enumerate() {
        sheet2
            .write_string_with_format(0, col as u16, *title, &header_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let _ = sheet2.set_column_width(col as u16, 16.0);
    }

    let slots = queries::group_questions_into_slots(&internal.snapshot.questions);

    let mut col_cursor: u16 = 3;
    for (slot_idx, _) in slots.iter().enumerate() {
        let q_num = slot_idx + 1;
        sheet2
            .write_string_with_format(0, col_cursor, format!("Q{q_num} Punti"), &header_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let _ = sheet2.set_column_width(col_cursor, 11.0);
        col_cursor += 1;

        sheet2
            .write_string_with_format(0, col_cursor, format!("Q{q_num} Dettaglio"), &header_fmt)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        let _ = sheet2.set_column_width(col_cursor, 34.0);
        col_cursor += 1;
    }
    sheet2
        .write_string_with_format(0, col_cursor, "Feedback Sintetico", &header_fmt)
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let _ = sheet2.set_column_width(col_cursor, 36.0);

    for (idx, sub) in submissions.iter().enumerate() {
        let row = (idx + 1) as u32;
        let grades_map = load_grades_by_submission(conn, &sub.id)?;
        let q_order = queries::load_submission_question_order(conn, &sub.id)?;
        let assigned = queries::assigned_questions_for_submission(&internal.snapshot, &q_order);
        let assigned_ids: HashSet<&str> = assigned.iter().map(|q| q.id.as_str()).collect();
        sheet2
            .write_string(row, 0, &sub.student_last_name)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet2
            .write_string(row, 1, &sub.student_first_name)
            .map_err(|e| AppError::Internal(e.to_string()))?;
        sheet2
            .write_string(row, 2, status_label_it(&sub.status))
            .map_err(|e| AppError::Internal(e.to_string()))?;

        let mut c = 3u16;
        for slot in &slots {
            let Some(q) = slot
                .iter()
                .copied()
                .find(|cand| assigned_ids.contains(cand.id.as_str()))
                .or_else(|| slot.first().copied())
            else {
                continue;
            };
            let grade = grades_map.get(&q.id);
            let pts = grade.map(|g| g.points_awarded).unwrap_or(0.0);
            sheet2
                .write_number_with_format(row, c, pts, &num_fmt)
                .map_err(|e| AppError::Internal(e.to_string()))?;
            c += 1;

            let detail = format_question_detail_cell(q, grade);
            sheet2
                .write_string(row, c, &detail)
                .map_err(|e| AppError::Internal(e.to_string()))?;
            c += 1;
        }
        sheet2
            .write_string(row, c, &sub.feedback_summary)
            .map_err(|e| AppError::Internal(e.to_string()))?;
    }

    workbook
        .save(target_path)
        .map_err(|e| AppError::Internal(format!("Salvataggio file .xlsx fallito: {e}")))?;
    Ok(())
}

/// Generates a single printable A4 HTML feedback document with strict CSP and complete HTML escaping (`I17`).
pub fn export_feedback_html(
    conn: &Connection,
    session_id: &str,
    target_path: &Path,
) -> Result<(), AppError> {
    let internal = queries::get_session_internal_by_id(conn, session_id)?;
    let submissions = queries::list_session_submissions(conn, session_id)?;

    let session_assets = assets::load_session_assets_map(conn, session_id)?;
    let mut answer_stmt = conn.prepare(
        "SELECT id, answers_json, question_order_json FROM submissions WHERE session_id = ?1",
    )?;
    let ans_rows = answer_stmt.query_map(params![session_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut answers_by_sub: HashMap<String, HashMap<String, StudentAnswer>> = HashMap::new();
    let mut order_by_sub: HashMap<String, Vec<String>> = HashMap::new();
    for r in ans_rows {
        let (sid, json_str, order_str) = r?;
        answers_by_sub.insert(
            sid.clone(),
            serde_json::from_str(&json_str).unwrap_or_default(),
        );
        order_by_sub.insert(sid, serde_json::from_str(&order_str).unwrap_or_default());
    }

    let mut html = String::from(
        "<!doctype html>\n<html lang=\"it\">\n<head>\n\
         <meta charset=\"utf-8\" />\n\
         <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:;\" />\n\
         <title>Schede Feedback SafeGrade</title>\n\
         <style>\n\
         body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #16181d; margin: 0; padding: 20px; background: #fff; }\n\
         .sheet { max-width: 820px; margin: 0 auto 28px auto; padding: 24px; border: 1px solid #d0d5dd; border-radius: 6px; page-break-after: always; break-after: page; }\n\
         .sheet:last-child { page-break-after: auto; break-after: auto; }\n\
         .meta { display: flex; flex-wrap: wrap; gap: 16px; border-bottom: 1px solid #d0d5dd; padding-bottom: 12px; margin-bottom: 16px; font-size: 14px; }\n\
         .q-box { border: 1px solid #e4e7ec; border-radius: 4px; padding: 12px; margin-bottom: 12px; }\n\
         .q-head { display: flex; justify-content: space-between; font-weight: 600; margin-bottom: 6px; }\n\
         .q-img { display: block; max-width: 100%; max-height: 360px; height: auto; margin: 8px 0; border-radius: 4px; border: 1px solid #e4e7ec; }\n\
         pre { background: #f5f7fa; padding: 8px; border-radius: 4px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; }\n\
         table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }\n\
         th, td { border-bottom: 1px solid #e4e7ec; text-align: left; padding: 6px 4px; }\n\
         @media print { body { padding: 0; } .sheet { border: none; margin: 0; } }\n\
         </style>\n</head>\n<body>\n",
    );

    let safe_title = escape_html(&internal.record.exam_title_snapshot);
    let safe_class = escape_html(&internal.record.class_name_snapshot);

    for sub in &submissions {
        let grades_map = load_grades_by_submission(conn, &sub.id)?;
        let empty_answers = HashMap::new();
        let stu_answers = answers_by_sub.get(&sub.id).unwrap_or(&empty_answers);
        let judgment = grading::compute_judgment_label(
            &internal.snapshot.grading_grid,
            sub.final_points,
            sub.max_points,
            sub.final_grade_tenths,
        );
        let grade_display = sub
            .final_grade_tenths
            .map(|g| format!("{g:.2}"))
            .unwrap_or_else(|| "N/D".to_string());

        html.push_str("<article class=\"sheet\">\n");
        html.push_str(&format!(
            "<h1>{} {} — {}</h1>\n",
            escape_html(&sub.student_last_name),
            escape_html(&sub.student_first_name),
            safe_title
        ));
        html.push_str(&format!(
            "<div class=\"meta\">\
             <span><strong>Classe:</strong> {}</span>\
             <span><strong>Stato:</strong> {}</span>\
             <span><strong>Punti:</strong> {:.2} / {:.2}</span>\
             <span><strong>Voto:</strong> {}</span>\
             <span><strong>Giudizio:</strong> {}</span>\
             </div>\n",
            safe_class,
            escape_html(status_label_it(&sub.status)),
            sub.final_points,
            sub.max_points,
            escape_html(&grade_display),
            escape_html(&judgment),
        ));

        if !sub.feedback_summary.trim().is_empty() {
            html.push_str(&format!(
                "<p><strong>Feedback docente:</strong> {}</p>\n",
                escape_html(sub.feedback_summary.trim())
            ));
        }

        let empty_order: Vec<String> = Vec::new();
        let q_order = order_by_sub.get(&sub.id).unwrap_or(&empty_order);
        let assigned_questions =
            queries::assigned_questions_for_submission(&internal.snapshot, q_order);

        for (idx, q) in assigned_questions.iter().enumerate() {
            let q_num = idx + 1;
            let grade = grades_map.get(&q.id);
            let pts = grade.map(|g| g.points_awarded).unwrap_or(0.0);
            let ans = stu_answers.get(&q.id);
            let variant_badge = if q.variant_label.trim().is_empty() {
                String::new()
            } else {
                format!(" [Variante {}]", escape_html(q.variant_label.trim()))
            };
            let prompt_clean = strip_sg_asset_markdown(&q.prompt_md);

            html.push_str("<div class=\"q-box\">\n");
            html.push_str(&format!(
                "<div class=\"q-head\"><span>D{q_num}{variant_badge}. {}</span><span>{:.2} / {:.2} pt</span></div>\n",
                escape_html(if prompt_clean.is_empty() {
                    "(Immagine)"
                } else {
                    &prompt_clean
                }),
                pts,
                q.max_points
            ));

            for asset_id in assets::extract_sg_asset_ids(&q.prompt_md) {
                if let Some((mime, bytes)) = session_assets.get(&asset_id) {
                    if matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
                        let b64 = BASE64_STANDARD.encode(bytes);
                        html.push_str(&format!(
                            "<img class=\"q-img\" src=\"data:{mime};base64,{b64}\" alt=\"\" />\n"
                        ));
                    }
                }
            }

            if q.q_type == QuestionType::Closed {
                let chosen = ans
                    .map(|a| {
                        a.selected_indices
                            .iter()
                            .filter_map(|&i| q.options.get(i))
                            .map(|opt| escape_html(opt))
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                html.push_str(&format!(
                    "<p><em>Risposta scelta:</em> {}</p>\n",
                    if chosen.is_empty() {
                        "(nessuna)".to_string()
                    } else {
                        chosen
                    }
                ));
            } else {
                let ans_txt = ans.map(|a| a.text.as_str()).unwrap_or("").trim();
                html.push_str(&format!(
                    "<pre>{}</pre>\n",
                    if ans_txt.is_empty() {
                        "(nessuna risposta)".to_string()
                    } else {
                        escape_html(ans_txt)
                    }
                ));
            }

            if let Some(g) = grade {
                if !g.comment.trim().is_empty() {
                    html.push_str(&format!(
                        "<p><strong>Nota:</strong> {}</p>\n",
                        escape_html(g.comment.trim())
                    ));
                }
                if !g.criteria_breakdown.is_empty() {
                    html.push_str(
                        "<table><thead><tr><th>Criterio</th><th>Punti</th><th>Nota</th></tr></thead><tbody>\n",
                    );
                    for c in &g.criteria_breakdown {
                        html.push_str(&format!(
                            "<tr><td>{}</td><td>{:.2} / {:.2}</td><td>{}</td></tr>\n",
                            escape_html(&c.label),
                            c.points_awarded,
                            c.max_points,
                            escape_html(&c.comment)
                        ));
                    }
                    html.push_str("</tbody></table>\n");
                }
            }
            html.push_str("</div>\n");
        }

        html.push_str("</article>\n");
    }

    html.push_str("</body>\n</html>\n");
    std::fs::write(target_path, html)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use crate::models::{
        ExamGradingGrid, NetworkMode, SaveExamInput, SaveQuestionInput, StartSessionInput,
    };

    #[test]
    fn test_excel_anti_formula_injection_and_html_xss_escape() {
        let db = Database::open_in_memory().unwrap();
        let sess_id = {
            let mut conn = db.lock_conn_sync();
            let cls = queries::create_class(&conn, "4CI", "2026").unwrap();
            // Inject spreadsheet formula payload in student name + XSS in answer/comment
            let _stu = queries::create_student(
                &conn,
                &cls.id,
                "=CMD|' /C calc'!A0",
                "+1+1\"<script>alert(1)</script>",
            )
            .unwrap();
            let exam = queries::save_exam_with_questions(
                &mut conn,
                SaveExamInput {
                    id: None,
                    title: "Sicurezza <img src=x onerror=alert(1)>".into(),
                    subject: "Info".into(),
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
                        q_type: QuestionType::Open,
                        prompt_md: "Spiega".into(),
                        options: vec![],
                        correct_option_indices: vec![],
                        code_language: None,
                        starter_code: None,
                        allow_code_run: false,
                        code_setup_script: String::new(),
                        sample_stdin: String::new(),
                        max_points: 5.0,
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
            let sub = queries::list_session_submissions(&conn, &sess.id)
                .unwrap()
                .pop()
                .unwrap();

            let xss_ans = serde_json::to_string(&HashMap::from([(
                exam.questions[0].id.clone(),
                StudentAnswer {
                    selected_indices: vec![],
                    text: "@SUM(A1:A9)<script>alert('xss')</script>".into(),
                },
            )]))
            .unwrap();
            conn.execute(
                "UPDATE submissions SET status = 'submitted', answers_json = ?1 WHERE id = ?2",
                params![xss_ans, sub.id],
            )
            .unwrap();

            grading::update_teacher_question_grade(
                &mut conn,
                crate::models::UpdateQuestionGradeInput {
                    submission_id: sub.id.clone(),
                    question_id: exam.questions[0].id.clone(),
                    points_awarded: 4.0,
                    criteria_breakdown: vec![],
                    comment: "=HYPERLINK(\"http://evil\") <svg onload=alert(1)>".into(),
                },
            )
            .unwrap();
            grading::finalize_submission_review(&mut conn, &sub.id, "Feedback <script>x</script>")
                .unwrap();
            sess.id
        };

        let tmp = tempfile::tempdir().unwrap();
        let xlsx_path = tmp.path().join("voti.xlsx");
        let html_path = tmp.path().join("Schede_Feedback.html");

        let conn = db.lock_conn_sync();
        export_excel(&conn, &sess_id, &xlsx_path).unwrap();
        export_feedback_html(&conn, &sess_id, &html_path).unwrap();

        // Inspect XLSX XML inside ZIP to confirm formula tags ONLY belong to AVERAGE / COUNTIF
        let f = std::fs::File::open(&xlsx_path).unwrap();
        let mut archive = zip::ZipArchive::new(f).unwrap();
        let mut sheet1_xml = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("xl/worksheets/sheet1.xml").unwrap(),
            &mut sheet1_xml,
        )
        .unwrap();
        let mut sheet2_xml = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("xl/worksheets/sheet2.xml").unwrap(),
            &mut sheet2_xml,
        )
        .unwrap();
        let mut shared_strings = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("xl/sharedStrings.xml").unwrap(),
            &mut shared_strings,
        )
        .unwrap();

        assert!(sheet1_xml.contains("<f>AVERAGE("));
        assert!(sheet1_xml.contains("<f>COUNTIF("));
        assert!(!sheet1_xml.contains("<f>=CMD"));
        assert!(!sheet2_xml.contains("<f>=HYPERLINK"));
        assert!(shared_strings.contains("=CMD|"));

        // Inspect HTML CSP + XSS escaping
        let html = std::fs::read_to_string(&html_path).unwrap();
        assert!(html.contains("default-src 'none'; style-src 'unsafe-inline';"));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<svg onload"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }
}
