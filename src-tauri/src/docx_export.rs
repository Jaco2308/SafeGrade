use std::collections::HashMap;
use std::fs::File;
use std::path::Path;

use docx_rs::{
    AlignmentType, BorderType, Docx, Paragraph, Pic, Run, RunFonts, Shading, ShdType, Table,
    TableBorder, TableBorderPosition, TableBorders, TableCell, TableRow, WidthType,
};
use rusqlite::Connection;

use crate::assets;
use crate::db::queries;
use crate::error::AppError;
use crate::grading;
use crate::importer::dynamic_fence;
use crate::models::{
    sanitize_filename_segment, ClassDocExportSummary, CodeLanguage, ExamDetail, QuestionGradeRecord,
    QuestionType, ScaleMode, SubmissionDetailRecord, SubmissionStatus,
};

fn status_label_it(s: &SubmissionStatus) -> &'static str {
    match s {
        SubmissionStatus::NotStarted => "Non avviato",
        SubmissionStatus::InProgress => "In corso",
        SubmissionStatus::Submitted => "Consegnato",
        SubmissionStatus::Late => "In ritardo",
        SubmissionStatus::OfflineImported => "Import offline",
        SubmissionStatus::ForceSubmitted => "Forzato",
    }
}

fn lang_label(lang: Option<&CodeLanguage>) -> &'static str {
    match lang {
        Some(CodeLanguage::Python) => "Python",
        Some(CodeLanguage::C) => "C",
        Some(CodeLanguage::CPosix) => "C POSIX (Processi)",
        Some(CodeLanguage::Cpp) => "C++",
        Some(CodeLanguage::Java) => "Java",
        Some(CodeLanguage::Javascript) => "JavaScript",
        Some(CodeLanguage::Sql) => "SQL",
        Some(CodeLanguage::Php) => "PHP",
        Some(CodeLanguage::HtmlCss) => "HTML / CSS",
        None => "Codice",
    }
}

fn mono_fonts() -> RunFonts {
    RunFonts::new()
        .ascii("Courier New")
        .hi_ansi("Courier New")
        .cs("Courier New")
}

fn sans_fonts() -> RunFonts {
    RunFonts::new()
        .ascii("Calibri")
        .hi_ansi("Calibri")
        .cs("Calibri")
}

fn heading_paragraph(text: &str, size_half_pt: usize, color_hex: &str) -> Paragraph {
    Paragraph::new().add_run(
        Run::new()
            .add_text(text)
            .fonts(sans_fonts())
            .bold()
            .size(size_half_pt)
            .color(color_hex),
    )
}

fn body_paragraph(text: &str) -> Paragraph {
    Paragraph::new().add_run(
        Run::new()
            .add_text(text)
            .fonts(sans_fonts())
            .size(21)
            .color("1F242D"),
    )
}

fn muted_paragraph(text: &str) -> Paragraph {
    Paragraph::new().add_run(
        Run::new()
            .add_text(text)
            .fonts(sans_fonts())
            .size(19)
            .color("5B6370"),
    )
}

fn subtle_borders(color_hex: &str) -> TableBorders {
    TableBorders::new()
        .set(TableBorder::new(TableBorderPosition::Top).border_type(BorderType::Single).size(4).color(color_hex))
        .set(TableBorder::new(TableBorderPosition::Bottom).border_type(BorderType::Single).size(4).color(color_hex))
        .set(TableBorder::new(TableBorderPosition::Left).border_type(BorderType::Single).size(4).color(color_hex))
        .set(TableBorder::new(TableBorderPosition::Right).border_type(BorderType::Single).size(4).color(color_hex))
        .set(TableBorder::new(TableBorderPosition::InsideH).border_type(BorderType::Single).size(4).color(color_hex))
        .set(TableBorder::new(TableBorderPosition::InsideV).border_type(BorderType::Single).size(4).color(color_hex))
}

fn header_cell(text: &str, width_dxa: usize) -> TableCell {
    TableCell::new()
        .width(width_dxa, WidthType::Dxa)
        .shading(Shading::new().shd_type(ShdType::Clear).fill("ECEFF4"))
        .add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(text)
                    .fonts(sans_fonts())
                    .bold()
                    .size(19)
                    .color("1F242D"),
            ),
        )
}

fn value_cell(text: &str, width_dxa: usize, bold: bool) -> TableCell {
    let mut run = Run::new()
        .add_text(text)
        .fonts(sans_fonts())
        .size(19)
        .color("1F242D");
    if bold {
        run = run.bold();
    }
    TableCell::new()
        .width(width_dxa, WidthType::Dxa)
        .add_paragraph(Paragraph::new().add_run(run))
}

/// Renders a code block inside a framed, light-shaded 1x1 full-width table in Courier New,
/// preserving every line and indentation faithfully in Word, Pages, and LibreOffice.
fn code_box_table(label: Option<&str>, code: &str) -> Table {
    let mut cell = TableCell::new()
        .width(9360, WidthType::Dxa)
        .shading(Shading::new().shd_type(ShdType::Clear).fill("F4F6F8"));

    if let Some(lbl) = label {
        cell = cell.add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(lbl)
                    .fonts(sans_fonts())
                    .bold()
                    .size(17)
                    .color("4B5563"),
            ),
        );
    }

    let normalized = code.replace("\r\n", "\n");
    let lines: Vec<&str> = if normalized.is_empty() {
        vec!["(Nessun codice inserito)"]
    } else {
        normalized.lines().collect()
    };

    for line in lines {
        let display_line = if line.is_empty() { " " } else { line };
        cell = cell.add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(display_line)
                    .fonts(mono_fonts())
                    .size(18)
                    .color("111827"),
            ),
        );
    }

    Table::new(vec![TableRow::new(vec![cell])])
        .set_grid(vec![9360])
        .set_borders(subtle_borders("CBD5E1"))
}

fn text_box_table(label: Option<&str>, content: &str, fill_hex: &str) -> Table {
    let mut cell = TableCell::new()
        .width(9360, WidthType::Dxa)
        .shading(Shading::new().shd_type(ShdType::Clear).fill(fill_hex));

    if let Some(lbl) = label {
        cell = cell.add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(lbl)
                    .fonts(sans_fonts())
                    .bold()
                    .size(18)
                    .color("374151"),
            ),
        );
    }

    let normalized = content.replace("\r\n", "\n");
    let lines: Vec<&str> = if normalized.trim().is_empty() {
        vec!["(Nessuna risposta fornita)"]
    } else {
        normalized.lines().collect()
    };

    for line in lines {
        let display_line = if line.is_empty() { " " } else { line };
        cell = cell.add_paragraph(body_paragraph(display_line));
    }

    Table::new(vec![TableRow::new(vec![cell])])
        .set_grid(vec![9360])
        .set_borders(subtle_borders("D1D5DB"))
}

fn build_docx_pic(mime: &str, bytes: &[u8]) -> Option<Pic> {
    let validated = assets::validate_raster_image(bytes).ok()?;
    let (raw_w, raw_h) = if validated.width > 0 && validated.height > 0 {
        (validated.width as f64, validated.height as f64)
    } else {
        (420.0, 260.0)
    };
    let max_w = 540.0_f64;
    let max_h = 460.0_f64;
    let scale = (max_w / raw_w).min(max_h / raw_h).min(1.0);
    let disp_w = (raw_w * scale).round().max(32.0) as u32;
    let disp_h = (raw_h * scale).round().max(32.0) as u32;
    let w_emu = disp_w.saturating_mul(9525);
    let h_emu = disp_h.saturating_mul(9525);

    if mime == "image/png" {
        Some(Pic::new_with_dimensions(bytes.to_vec(), disp_w, disp_h).size(w_emu, h_emu))
    } else {
        let bytes_vec = bytes.to_vec();
        std::panic::catch_unwind(move || Pic::new(&bytes_vec))
            .ok()
            .map(|p| p.size(w_emu, h_emu))
    }
}

fn split_line_and_sg_assets(line: &str) -> (String, Vec<(String, String)>) {
    let mut text_out = String::new();
    let mut refs = Vec::new();
    let mut rest = line;
    while let Some(img_start) = rest.find("![") {
        let after_bang = &rest[img_start + 2..];
        if let Some(close_br) = after_bang.find("](") {
            let alt = &after_bang[..close_br];
            let after_paren = &after_bang[close_br + 2..];
            if let Some(uuid_rest) = after_paren.strip_prefix("sg-asset://") {
                if let Some(close_p) = uuid_rest.find(')') {
                    let asset_id = uuid_rest[..close_p].trim();
                    text_out.push_str(&rest[..img_start]);
                    refs.push((alt.trim().to_string(), asset_id.to_string()));
                    rest = &uuid_rest[close_p + 1..];
                    continue;
                }
            }
        }
        text_out.push_str(&rest[..img_start + 2]);
        rest = after_bang;
    }
    text_out.push_str(rest);
    (text_out, refs)
}

/// Appends Markdown-like prompt text (supporting fenced code blocks, embedded raster images, and plain paragraphs) into a `Docx`.
fn append_markdown_prompt_to_docx(
    mut docx: Docx,
    prompt_md: &str,
    assets_map: &HashMap<String, (String, Vec<u8>)>,
) -> Docx {
    let normalized = prompt_md.replace("\r\n", "\n");
    let mut in_fence = false;
    let mut fence_lang = String::new();
    let mut code_buf: Vec<&str> = Vec::new();

    for line in normalized.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            if !in_fence {
                in_fence = true;
                fence_lang = trimmed.trim_start_matches('`').trim().to_string();
                code_buf.clear();
            } else {
                in_fence = false;
                let lbl = if fence_lang.is_empty() {
                    None
                } else {
                    Some(fence_lang.as_str())
                };
                docx = docx.add_table(code_box_table(lbl, &code_buf.join("\n")));
                code_buf.clear();
            }
            continue;
        }
        if in_fence {
            code_buf.push(line);
        } else if !line.trim().is_empty() {
            let (plain_text, img_refs) = split_line_and_sg_assets(line.trim_end());
            if !plain_text.trim().is_empty() {
                docx = docx.add_paragraph(body_paragraph(plain_text.trim_end()));
            }
            for (alt, asset_id) in img_refs {
                if let Some((mime, bytes)) = assets_map.get(&asset_id) {
                    if let Some(pic) = build_docx_pic(mime, bytes) {
                        docx = docx.add_paragraph(Paragraph::new().add_run(Run::new().add_image(pic)));
                        continue;
                    }
                }
                let caption = if alt.is_empty() {
                    "[Immagine allegata]".to_string()
                } else {
                    format!("[Immagine: {alt}]")
                };
                docx = docx.add_paragraph(muted_paragraph(&caption));
            }
        }
    }

    if in_fence && !code_buf.is_empty() {
        docx = docx.add_table(code_box_table(None, &code_buf.join("\n")));
    }

    docx
}

fn write_docx_file(docx: Docx, target_path: &Path) -> Result<(), AppError> {
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let file = File::create(target_path)?;
    docx.build()
        .pack(file)
        .map_err(|e| AppError::Internal(format!("Scrittura file .docx fallita: {e}")))?;
    Ok(())
}

/// Exports an exam definition to a native formatted Word `.docx` file.
/// When `include_solutions` is false, produces a clean student-ready handout;
/// when true, includes correct options, rubric criteria, reference solutions, and the grading grid.
pub fn export_exam_docx(
    exam: &ExamDetail,
    include_solutions: bool,
    target_path: &Path,
) -> Result<(), AppError> {
    export_exam_docx_with_assets(exam, &HashMap::new(), include_solutions, target_path)
}

pub fn export_exam_docx_with_assets(
    exam: &ExamDetail,
    assets_map: &HashMap<String, (String, Vec<u8>)>,
    include_solutions: bool,
    target_path: &Path,
) -> Result<(), AppError> {
    let total_points: f64 = queries::compute_slot_total_points(&exam.questions);
    let mode_tag = if include_solutions {
        "Copia Docente (con soluzioni e griglia)"
    } else {
        "Copia Studente"
    };

    let mut docx = Docx::new()
        .add_paragraph(heading_paragraph(&exam.title, 34, "111827"))
        .add_paragraph(muted_paragraph(&format!(
            "{} · Durata: {} min · Punteggio massimo: {:.2} pt · {}",
            if exam.subject.trim().is_empty() {
                "Materia non indicata"
            } else {
                exam.subject.trim()
            },
            exam.duration_minutes,
            total_points,
            mode_tag
        )));

    if !include_solutions {
        let student_header = Table::new(vec![TableRow::new(vec![
            value_cell("Cognome e Nome: ____________________________", 4680, false),
            value_cell("Classe: ____________", 2340, false),
            value_cell("Data: ____________", 2340, false),
        ])])
        .set_grid(vec![4680, 2340, 2340])
        .set_borders(subtle_borders("CBD5E1"));
        docx = docx.add_paragraph(Paragraph::new()).add_table(student_header);
    }

    docx = docx.add_paragraph(Paragraph::new());

    for (idx, q) in exam.questions.iter().enumerate() {
        let num = if q.position > 0 { q.position as usize } else { idx + 1 };
        let variant_suffix = if q.variant_label.trim().is_empty() {
            String::new()
        } else {
            format!(" (Variante {})", q.variant_label.trim())
        };
        let q_kind = match q.q_type {
            QuestionType::Closed => "Scelta multipla".to_string(),
            QuestionType::Open => "Domanda aperta".to_string(),
            QuestionType::Code => format!("Codice ({})", lang_label(q.code_language.as_ref())),
        };

        docx = docx.add_paragraph(heading_paragraph(
            &format!("Domanda {num}{variant_suffix} — {q_kind} ({:.2} pt)", q.max_points),
            24,
            "1E3A8A",
        ));
        docx = append_markdown_prompt_to_docx(docx, &q.prompt_md, assets_map);

        match q.q_type {
            QuestionType::Closed => {
                for (opt_idx, opt) in q.options.iter().enumerate() {
                    let is_correct = q.correct_option_indices.contains(&opt_idx);
                    let marker = if include_solutions && is_correct {
                        "☑"
                    } else {
                        "☐"
                    };
                    let letter = (b'A' + (opt_idx % 26) as u8) as char;
                    let mut run = Run::new()
                        .add_text(format!("{marker}  {letter}) {opt}"))
                        .fonts(sans_fonts())
                        .size(21)
                        .color("1F242D");
                    if include_solutions && is_correct {
                        run = run.bold().color("166534");
                    }
                    docx = docx.add_paragraph(Paragraph::new().add_run(run));
                }
            }
            QuestionType::Open => {
                if !include_solutions {
                    docx = docx.add_table(text_box_table(
                        Some("Spazio risposta"),
                        "\n\n\n\n",
                        "FFFFFF",
                    ));
                }
            }
            QuestionType::Code => {
                if let Some(ref starter) = q.starter_code {
                    if !starter.trim().is_empty() {
                        docx = docx.add_table(code_box_table(
                            Some(&format!(
                                "Codice iniziale ({})",
                                lang_label(q.code_language.as_ref())
                            )),
                            starter,
                        ));
                    }
                } else if !include_solutions {
                    docx = docx.add_table(code_box_table(
                        Some(&format!(
                            "Spazio codice ({})",
                            lang_label(q.code_language.as_ref())
                        )),
                        "\n\n\n\n",
                    ));
                }
            }
        }

        if include_solutions && q.q_type != QuestionType::Closed {
            if !q.rubric_criteria.is_empty() {
                let mut rows = vec![TableRow::new(vec![
                    header_cell("Criterio", 2800),
                    header_cell("Max pt", 1200),
                    header_cell("Descrizione", 5360),
                ])];
                for c in &q.rubric_criteria {
                    rows.push(TableRow::new(vec![
                        value_cell(&c.label, 2800, true),
                        value_cell(&format!("{:.2}", c.max_points), 1200, false),
                        value_cell(&c.description, 5360, false),
                    ]));
                }
                docx = docx.add_table(
                    Table::new(rows)
                        .set_grid(vec![2800, 1200, 5360])
                        .set_borders(subtle_borders("CBD5E1")),
                );
            } else if !q.rubric.trim().is_empty() {
                docx = docx.add_paragraph(muted_paragraph(&format!(
                    "Criteri: {}",
                    q.rubric.trim()
                )));
            }

            if !q.reference_solution.trim().is_empty() {
                if q.q_type == QuestionType::Code {
                    docx = docx.add_table(code_box_table(
                        Some("Soluzione di riferimento"),
                        &q.reference_solution,
                    ));
                } else {
                    docx = docx.add_table(text_box_table(
                        Some("Soluzione di riferimento"),
                        &q.reference_solution,
                        "F0FDF4",
                    ));
                }
            }
        }

        docx = docx.add_paragraph(Paragraph::new());
    }

    if include_solutions {
        docx = docx
            .add_paragraph(heading_paragraph("Griglia di Valutazione", 26, "111827"))
            .add_paragraph(muted_paragraph(&format!(
                "Modalità voto: {} · Sufficienza: {:.0}% · Arrotondamento: {} · Passo parziali: {}",
                match exam.grading_grid.scale_mode {
                    ScaleMode::Formula => "Formula lineare",
                    ScaleMode::Bands => "Fasce percentuali",
                },
                exam.pass_threshold_pct,
                exam.grade_rounding,
                exam.grading_grid.partial_step
            )));

        if !exam.grading_grid.general_guidelines.trim().is_empty() {
            docx = docx.add_paragraph(body_paragraph(
                exam.grading_grid.general_guidelines.trim(),
            ));
        }

        if !exam.grading_grid.bands.is_empty() {
            let mut rows = vec![TableRow::new(vec![
                header_cell("Soglia minima (%)", 2400),
                header_cell("Voto (1-10)", 2000),
                header_cell("Giudizio", 4960),
            ])];
            for band in &exam.grading_grid.bands {
                rows.push(TableRow::new(vec![
                    value_cell(&format!("{:.0}%", band.min_pct), 2400, false),
                    value_cell(&format!("{:.2}", band.grade), 2000, true),
                    value_cell(&band.label, 4960, false),
                ]));
            }
            docx = docx.add_table(
                Table::new(rows)
                    .set_grid(vec![2400, 2000, 4960])
                    .set_borders(subtle_borders("CBD5E1")),
            );
        }
    }

    write_docx_file(docx, target_path)
}

fn build_submission_docx_from_detail(
    detail: &SubmissionDetailRecord,
    assets_map: &HashMap<String, (String, Vec<u8>)>,
) -> Docx {
    let sub = &detail.submission;
    let student_full = format!("{} {}", sub.student_last_name, sub.student_first_name);
    let pct = if sub.max_points > 0.0 {
        ((sub.final_points / sub.max_points).clamp(0.0, 1.0)) * 100.0
    } else {
        0.0
    };
    let grade_str = sub
        .final_grade_tenths
        .map(|g| format!("{g:.2} / 10"))
        .unwrap_or_else(|| "Da valutare".to_string());
    let judgment = grading::compute_judgment_label(
        &detail.grading_grid,
        sub.final_points,
        sub.max_points,
        sub.final_grade_tenths,
    );

    let grades_map: HashMap<&str, &QuestionGradeRecord> = detail
        .grades
        .iter()
        .map(|g| (g.question_id.as_str(), g))
        .collect();

    let summary_table = Table::new(vec![
        TableRow::new(vec![
            header_cell("Studente", 3120),
            header_cell("Classe", 2080),
            header_cell("Stato consegna", 2080),
            header_cell("Voto finale", 2080),
        ]),
        TableRow::new(vec![
            value_cell(&student_full, 3120, true),
            value_cell(&detail.class_name, 2080, false),
            value_cell(status_label_it(&sub.status), 2080, false),
            value_cell(
                &if judgment.is_empty() {
                    grade_str.clone()
                } else {
                    format!("{grade_str} ({judgment})")
                },
                2080,
                true,
            ),
        ]),
        TableRow::new(vec![
            header_cell("Punti Chiuse", 3120),
            header_cell("Punti Aperte / Codice", 2080),
            header_cell("Punteggio Totale", 2080),
            header_cell("Percentuale", 2080),
        ]),
        TableRow::new(vec![
            value_cell(&format!("{:.2}", sub.closed_points), 3120, false),
            value_cell(&format!("{:.2}", sub.open_code_points), 2080, false),
            value_cell(&format!("{:.2} / {:.2}", sub.final_points, sub.max_points), 2080, true),
            value_cell(&format!("{pct:.1}%"), 2080, false),
        ]),
    ])
    .set_grid(vec![3120, 2080, 2080, 2080])
    .set_borders(subtle_borders("CBD5E1"));

    let mut docx = Docx::new()
        .add_paragraph(heading_paragraph(&detail.exam_title, 34, "111827"))
        .add_paragraph(muted_paragraph(&format!(
            "Compito consegnato · {student_full} · {}",
            sub.submitted_at
                .as_deref()
                .unwrap_or("Non ancora consegnato")
        )))
        .add_paragraph(Paragraph::new())
        .add_table(summary_table)
        .add_paragraph(Paragraph::new());

    for (idx, q) in detail.questions.iter().enumerate() {
        let num = idx + 1;
        let ans = detail.answers.get(&q.id);
        let grade = grades_map.get(q.id.as_str()).copied();
        let awarded = grade.map(|g| g.points_awarded).unwrap_or(0.0);

        let q_kind = match q.q_type {
            QuestionType::Closed => "Chiusa".to_string(),
            QuestionType::Open => "Aperta".to_string(),
            QuestionType::Code => format!("Codice ({})", lang_label(q.code_language.as_ref())),
        };

        let variant_suffix = if q.variant_label.trim().is_empty() {
            String::new()
        } else {
            format!(" (Variante {})", q.variant_label.trim())
        };
        docx = docx.add_paragraph(heading_paragraph(
            &format!(
                "Domanda {num}{variant_suffix} — {q_kind}   [{awarded:.2} / {:.2} pt]",
                q.max_points
            ),
            24,
            "1E3A8A",
        ));
        docx = append_markdown_prompt_to_docx(docx, &q.prompt_md, assets_map);

        match q.q_type {
            QuestionType::Closed => {
                let selected = ans.map(|a| a.selected_indices.as_slice()).unwrap_or(&[]);
                for (opt_idx, opt) in q.options.iter().enumerate() {
                    let is_selected = selected.contains(&opt_idx);
                    let is_correct = q.correct_option_indices.contains(&opt_idx);
                    let letter = (b'A' + (opt_idx % 26) as u8) as char;
                    let prefix = if is_selected { "●" } else { "○" };
                    let suffix = match (is_selected, is_correct) {
                        (true, true) => "  [Selezionata · Corretta]",
                        (true, false) => "  [Selezionata · Errata]",
                        (false, true) => "  [Corretta]",
                        (false, false) => "",
                    };
                    let color = match (is_selected, is_correct) {
                        (true, true) => "166534",
                        (true, false) => "991B1B",
                        (false, true) => "1E40AF",
                        (false, false) => "374151",
                    };
                    let mut run = Run::new()
                        .add_text(format!("{prefix} {letter}) {opt}{suffix}"))
                        .fonts(sans_fonts())
                        .size(20)
                        .color(color);
                    if is_selected || is_correct {
                        run = run.bold();
                    }
                    docx = docx.add_paragraph(Paragraph::new().add_run(run));
                }
            }
            QuestionType::Open => {
                let text = ans.map(|a| a.text.as_str()).unwrap_or("");
                docx = docx.add_table(text_box_table(
                    Some("Risposta dello studente"),
                    text,
                    "F9FAFB",
                ));
            }
            QuestionType::Code => {
                let code = ans.map(|a| a.text.as_str()).unwrap_or("");
                docx = docx.add_table(code_box_table(
                    Some(&format!(
                        "Codice dello studente ({})",
                        lang_label(q.code_language.as_ref())
                    )),
                    code,
                ));
            }
        }

        if let Some(g) = grade {
            if !g.criteria_breakdown.is_empty() {
                let mut rows = vec![TableRow::new(vec![
                    header_cell("Criterio", 2800),
                    header_cell("Punti", 1400),
                    header_cell("Note", 5160),
                ])];
                for c in &g.criteria_breakdown {
                    rows.push(TableRow::new(vec![
                        value_cell(&c.label, 2800, true),
                        value_cell(
                            &format!("{:.2} / {:.2}", c.points_awarded, c.max_points),
                            1400,
                            false,
                        ),
                        value_cell(&c.comment, 5160, false),
                    ]));
                }
                docx = docx.add_table(
                    Table::new(rows)
                        .set_grid(vec![2800, 1400, 5160])
                        .set_borders(subtle_borders("CBD5E1")),
                );
            }
            if !g.comment.trim().is_empty() {
                docx = docx.add_paragraph(
                    Paragraph::new().add_run(
                        Run::new()
                            .add_text(format!("Commento docente: {}", g.comment.trim()))
                            .fonts(sans_fonts())
                            .italic()
                            .size(20)
                            .color("374151"),
                    ),
                );
            }
        }

        docx = docx.add_paragraph(Paragraph::new());
    }

    if !sub.feedback_summary.trim().is_empty() {
        docx = docx.add_table(text_box_table(
            Some("Giudizio sintetico del docente"),
            sub.feedback_summary.trim(),
            "FEFCE8",
        ));
    }

    docx = docx.add_paragraph(
        Paragraph::new()
            .align(AlignmentType::Right)
            .add_run(
                Run::new()
                    .add_text("Generato da SafeGrade")
                    .fonts(sans_fonts())
                    .size(16)
                    .color("9CA3AF"),
            ),
    );

    docx
}

/// Exports a single student's submission to a formatted Word `.docx` file.
pub fn export_submission_docx(
    conn: &Connection,
    submission_id: &str,
    target_path: &Path,
) -> Result<(), AppError> {
    let detail = grading::get_submission_detail(conn, submission_id)?;
    let assets_map = assets::load_session_assets_map(conn, &detail.submission.session_id)?;
    let docx = build_submission_docx_from_detail(&detail, &assets_map);
    write_docx_file(docx, target_path)
}

/// Formats a single student's submission into clean Markdown with dynamic code fences.
pub fn format_submission_markdown(detail: &SubmissionDetailRecord) -> String {
    let sub = &detail.submission;
    let student_full = format!("{} {}", sub.student_last_name, sub.student_first_name);
    let pct = if sub.max_points > 0.0 {
        ((sub.final_points / sub.max_points).clamp(0.0, 1.0)) * 100.0
    } else {
        0.0
    };
    let grade_str = sub
        .final_grade_tenths
        .map(|g| format!("{g:.2}/10"))
        .unwrap_or_else(|| "Da valutare".to_string());
    let judgment = grading::compute_judgment_label(
        &detail.grading_grid,
        sub.final_points,
        sub.max_points,
        sub.final_grade_tenths,
    );

    let grades_map: HashMap<&str, &QuestionGradeRecord> = detail
        .grades
        .iter()
        .map(|g| (g.question_id.as_str(), g))
        .collect();

    let mut out = Vec::new();
    out.push(format!("# {} — {}", detail.exam_title, student_full));
    out.push(format!(
        "Classe: {} | Stato: {} | Consegna: {}",
        detail.class_name,
        status_label_it(&sub.status),
        sub.submitted_at.as_deref().unwrap_or("Non consegnato")
    ));
    out.push(format!(
        "Punteggio: **{:.2} / {:.2} pt** ({pct:.1}%) | Voto: **{}**{}",
        sub.final_points,
        sub.max_points,
        grade_str,
        if judgment.is_empty() {
            String::new()
        } else {
            format!(" ({judgment})")
        }
    ));
    out.push(String::new());

    for (idx, q) in detail.questions.iter().enumerate() {
        let num = idx + 1;
        let ans = detail.answers.get(&q.id);
        let grade = grades_map.get(q.id.as_str()).copied();
        let awarded = grade.map(|g| g.points_awarded).unwrap_or(0.0);

        let kind = match q.q_type {
            QuestionType::Closed => "Chiusa".to_string(),
            QuestionType::Open => "Aperta".to_string(),
            QuestionType::Code => format!("Codice: {}", lang_label(q.code_language.as_ref())),
        };

        out.push(format!(
            "## Domanda {num} ({kind} — {awarded:.2} / {:.2} pt)",
            q.max_points
        ));
        out.push(q.prompt_md.trim().to_string());
        out.push(String::new());

        match q.q_type {
            QuestionType::Closed => {
                let selected = ans.map(|a| a.selected_indices.as_slice()).unwrap_or(&[]);
                for (opt_idx, opt) in q.options.iter().enumerate() {
                    let is_sel = selected.contains(&opt_idx);
                    let is_ok = q.correct_option_indices.contains(&opt_idx);
                    let mark = if is_sel { "x" } else { " " };
                    let note = match (is_sel, is_ok) {
                        (true, true) => " *(corretta)*",
                        (true, false) => " *(errata)*",
                        (false, true) => " *(risposta attesa)*",
                        (false, false) => "",
                    };
                    out.push(format!("- [{mark}] {opt}{note}"));
                }
            }
            QuestionType::Open => {
                let text = ans.map(|a| a.text.trim()).unwrap_or("");
                out.push("**Risposta dello studente:**".to_string());
                if text.is_empty() {
                    out.push("*(Nessuna risposta fornita)*".to_string());
                } else {
                    out.push(text.to_string());
                }
            }
            QuestionType::Code => {
                let code = ans.map(|a| a.text.as_str()).unwrap_or("");
                let lang_tag = q
                    .code_language
                    .as_ref()
                    .map(|l| l.as_str())
                    .unwrap_or("");
                out.push("**Codice dello studente:**".to_string());
                out.push(dynamic_fence(code, lang_tag));
            }
        }

        if let Some(g) = grade {
            if !g.criteria_breakdown.is_empty() {
                out.push(String::new());
                out.push("| Criterio | Punti | Nota |".to_string());
                out.push("| --- | --- | --- |".to_string());
                for c in &g.criteria_breakdown {
                    out.push(format!(
                        "| {} | {:.2} / {:.2} | {} |",
                        c.label.replace('|', "\\|"),
                        c.points_awarded,
                        c.max_points,
                        c.comment.replace('|', "\\|")
                    ));
                }
            }
            if !g.comment.trim().is_empty() {
                out.push(String::new());
                out.push(format!("**Commento docente:** {}", g.comment.trim()));
            }
        }

        out.push(String::new());
    }

    if !sub.feedback_summary.trim().is_empty() {
        out.push("## Giudizio sintetico".to_string());
        out.push(sub.feedback_summary.trim().to_string());
        out.push(String::new());
    }

    out.join("\n")
}

/// Exports a single student's submission to Markdown (optionally writing to `target_path`).
pub fn export_submission_markdown(
    conn: &Connection,
    submission_id: &str,
    target_path: Option<&Path>,
) -> Result<String, AppError> {
    let detail = grading::get_submission_detail(conn, submission_id)?;
    let markdown = format_submission_markdown(&detail);
    if let Some(path) = target_path {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        std::fs::write(path, &markdown)?;
    }
    Ok(markdown)
}

/// Exports all submissions in a session into a sanitized folder as individual `.docx` or `.md` files (`G3`).
pub fn export_session_submissions_batch(
    conn: &Connection,
    session_id: &str,
    target_dir: &Path,
    format: &str,
) -> Result<ClassDocExportSummary, AppError> {
    let fmt = match format.trim().to_ascii_lowercase().as_str() {
        "docx" => "docx",
        "md" | "markdown" => "md",
        _ => {
            return Err(AppError::Validation(
                "Formato export non supportato. Usa docx oppure md.".to_string(),
            ));
        }
    };

    let session = queries::get_session_by_id(conn, session_id)?;
    let submissions = queries::list_session_submissions(conn, session_id)?;

    let folder_name = format!(
        "{}_{}_Compiti_{}",
        sanitize_filename_segment(&session.exam_title_snapshot),
        sanitize_filename_segment(&session.class_name_snapshot),
        fmt
    );
    let out_dir = target_dir.join(folder_name);
    std::fs::create_dir_all(&out_dir)?;

    let mut exported_count = 0usize;
    for sub in &submissions {
        let short_id: String = sub
            .id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(6)
            .collect();
        let file_stem = format!(
            "{}_{}_{}",
            sanitize_filename_segment(&sub.student_last_name),
            sanitize_filename_segment(&sub.student_first_name),
            if short_id.is_empty() { "sub" } else { &short_id }
        );
        let file_path = out_dir.join(format!("{file_stem}.{fmt}"));

        if fmt == "docx" {
            export_submission_docx(conn, &sub.id, &file_path)?;
        } else {
            export_submission_markdown(conn, &sub.id, Some(&file_path))?;
        }
        exported_count += 1;
    }

    Ok(ClassDocExportSummary {
        output_dir: out_dir.to_string_lossy().to_string(),
        exported_count,
        format: fmt.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use crate::importer::extract_docx_to_markdown;
    use crate::models::{
        ExamGradingGrid, NetworkMode, RubricCriterion, SaveExamInput, SaveQuestionInput,
        StartSessionInput, StudentAnswer, UpdateQuestionGradeInput,
    };

    #[tokio::test]
    async fn test_exam_and_submission_docx_roundtrip_and_batch_sanitization() {
        let db = Database::open_in_memory().expect("in_memory");
        let dir = tempfile::tempdir().expect("tempdir");

        let (exam, session_id, submission_id) = db
            .call(|conn| {
                let cls = queries::create_class(conn, "4A Informatica", "2026/2027")?;
                let st = queries::create_student(conn, &cls.id, "../Rossi", "Mario CON")?;
                let exam = queries::save_exam_with_questions(
                    conn,
                    SaveExamInput {
                        id: None,
                        title: "Verifica Python".to_string(),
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
                                prompt_md: "Quale parola chiave definisce una funzione?".to_string(),
                                options: vec!["func".to_string(), "def".to_string()],
                                correct_option_indices: vec![1],
                                code_language: None,
                                starter_code: None,
                                allow_code_run: false,
                                code_setup_script: String::new(),
                                sample_stdin: String::new(),
                                max_points: 2.0,
                                rubric: String::new(),
                                rubric_criteria: Vec::new(),
                                reference_solution: String::new(),
                                variant_group_id: String::new(),
                                variant_label: String::new(),
                            },
                            SaveQuestionInput {
                                id: None,
                                q_type: QuestionType::Code,
                                prompt_md: "Scrivi una funzione somma(a, b).".to_string(),
                                options: Vec::new(),
                                correct_option_indices: Vec::new(),
                                code_language: Some(CodeLanguage::Python),
                                starter_code: Some("def somma(a, b):\n    pass".to_string()),
                                allow_code_run: true,
                                code_setup_script: String::new(),
                                sample_stdin: String::new(),
                                max_points: 4.0,
                                rubric: String::new(),
                                rubric_criteria: vec![RubricCriterion {
                                    id: "crit_1".to_string(),
                                    label: "Logica".to_string(),
                                    max_points: 4.0,
                                    description: "Ritorna a + b".to_string(),
                                }],
                                reference_solution: "def somma(a, b):\n    return a + b".to_string(),
                                variant_group_id: String::new(),
                                variant_label: String::new(),
                            },
                        ],
                    },
                )?;

                let sess = queries::create_session_with_submissions(
                    conn,
                    &StartSessionInput {
                        exam_id: exam.id.clone(),
                        class_id: cls.id.clone(),
                        network_mode: NetworkMode::Localhost,
                        tunnel_provider: None,
                        lan_ip: None,
                        seb_quit_password: "secret".to_string(),
                        require_seb_header: false,
                        allow_auto_reauth: true,
                        allowed_run_languages: Vec::new(),
                        auto_close_on_expiry: true,
                        seb_kiosk_mode: "create_new_desktop".to_string(),
                    },
                )?;

                let subs = queries::list_session_submissions(conn, &sess.id)?;
                let sub = subs.into_iter().find(|s| s.student_id.as_deref() == Some(&st.id)).unwrap();
                let mut answers = HashMap::new();
                answers.insert(
                    exam.questions[0].id.clone(),
                    StudentAnswer {
                        selected_indices: vec![1],
                        text: String::new(),
                    },
                );
                answers.insert(
                    exam.questions[1].id.clone(),
                    StudentAnswer {
                        selected_indices: Vec::new(),
                        text: "def somma(a, b):\n    return a + b".to_string(),
                    },
                );
                let answers_json = serde_json::to_string(&answers)?;
                conn.execute(
                    "UPDATE submissions SET status = 'submitted', answers_json = ?1, submitted_at = '2026-12-12T10:00:00Z' WHERE id = ?2",
                    rusqlite::params![answers_json, sub.id],
                )?;

                let internal = queries::get_session_internal_by_id(conn, &sess.id)?;
                grading::auto_grade_closed_questions(conn, &sub.id, &internal.snapshot, &answers)?;
                grading::update_teacher_question_grade(
                    conn,
                    UpdateQuestionGradeInput {
                        submission_id: sub.id.clone(),
                        question_id: exam.questions[1].id.clone(),
                        points_awarded: 4.0,
                        criteria_breakdown: Vec::new(),
                        comment: "Perfetto".to_string(),
                    },
                )?;
                grading::finalize_submission_review(conn, &sub.id, "Ottimo lavoro!")?;

                Ok((exam, sess.id, sub.id))
            })
            .await
            .expect("seed db");

        // 1. Export Exam DOCX (student + teacher)
        let student_exam_path = dir.path().join("verifica_studente.docx");
        let teacher_exam_path = dir.path().join("verifica_docente.docx");
        export_exam_docx(&exam, false, &student_exam_path).expect("export student docx");
        export_exam_docx(&exam, true, &teacher_exam_path).expect("export teacher docx");

        let student_md =
            extract_docx_to_markdown(&std::fs::read(&student_exam_path).unwrap()).unwrap();
        assert!(student_md.contains("Verifica Python"));
        assert!(!student_md.contains("return a + b"));

        let teacher_md =
            extract_docx_to_markdown(&std::fs::read(&teacher_exam_path).unwrap()).unwrap();
        assert!(teacher_md.contains("return a + b"));
        assert!(teacher_md.contains("Griglia di Valutazione"));

        // 2. Export single submission DOCX & MD + class batch export
        let sub_docx_path = dir.path().join("rossi.docx");
        let sub_md_path = dir.path().join("rossi.md");
        let batch_dir = dir.path().join("batch_out");

        let (md_out, batch_summary) = db
            .call({
                let sid = session_id.clone();
                let sub_id = submission_id.clone();
                let s_docx = sub_docx_path.clone();
                let s_md = sub_md_path.clone();
                let b_dir = batch_dir.clone();
                move |conn| {
                    export_submission_docx(conn, &sub_id, &s_docx)?;
                    let md = export_submission_markdown(conn, &sub_id, Some(&s_md))?;
                    let batch = export_session_submissions_batch(conn, &sid, &b_dir, "docx")?;
                    Ok((md, batch))
                }
            })
            .await
            .expect("export submission");

        assert!(md_out.contains("def somma(a, b):"));
        assert!(md_out.contains("Ottimo lavoro!"));
        assert_eq!(batch_summary.exported_count, 1);

        let sub_docx_text =
            extract_docx_to_markdown(&std::fs::read(&sub_docx_path).unwrap()).unwrap();
        assert!(sub_docx_text.contains("def somma(a, b):"));
        assert!(sub_docx_text.contains("Ottimo lavoro!"));

        // Verify sanitized filename (no `..` traversal)
        let entries: Vec<_> = std::fs::read_dir(&batch_summary.output_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(entries.len(), 1);
        let fname = entries[0].file_name().to_string_lossy().to_string();
        assert!(!fname.contains(".."));
        assert!(fname.ends_with(".docx"));
    }
}
