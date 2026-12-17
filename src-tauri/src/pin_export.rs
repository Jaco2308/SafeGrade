use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};

use chrono::Local;
use docx_rs::{
    AlignmentType, BorderType, BreakType, Docx, Paragraph, Run, RunFonts, Shading, ShdType, Table,
    TableBorder, TableBorderPosition, TableBorders, TableCell, TableRow, WidthType,
};
use rusqlite::Connection;

use crate::db::queries;
use crate::error::AppError;
use crate::models::{sanitize_filename_segment, ClassRecord, StudentRecord};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinPrintLayout {
    /// Single compact table listing all selected students and their PINs.
    Roster,
    /// Cuttable 2-column A4 cards (one slip per student, dashed cutting lines).
    Cards,
    /// One slip per printed page (useful for single-student PDFs or direct handouts).
    CardsPerPage,
}

impl PinPrintLayout {
    pub fn from_str(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "roster" | "list" => Ok(Self::Roster),
            "cards" | "slips" => Ok(Self::Cards),
            "cards_page" | "single_page" => Ok(Self::CardsPerPage),
            _ => Err(AppError::Validation(
                "Formato stampa PIN non valido (usa roster, cards o cards_page).".to_string(),
            )),
        }
    }
}

fn escape_html(input: &str) -> String {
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

fn load_class_and_filtered_students(
    conn: &Connection,
    class_id: &str,
    student_ids: Option<&[String]>,
) -> Result<(ClassRecord, Vec<StudentRecord>), AppError> {
    let classes = queries::list_classes(conn)?;
    let cls = classes
        .into_iter()
        .find(|c| c.id == class_id)
        .ok_or_else(|| AppError::NotFound("Classe non trovata.".to_string()))?;

    let all_students = queries::list_students(conn, class_id)?;
    let selected: Vec<StudentRecord> = match student_ids {
        Some(ids) if !ids.is_empty() => {
            let wanted: HashSet<&str> = ids.iter().map(|s| s.trim()).collect();
            all_students
                .into_iter()
                .filter(|st| wanted.contains(st.id.as_str()))
                .collect()
        }
        _ => all_students,
    };

    if selected.is_empty() {
        return Err(AppError::Validation(
            "Nessuno studente selezionato per la stampa dei PIN.".to_string(),
        ));
    }

    Ok((cls, selected))
}

/// Renders a zero-script, strict-CSP, light-paper printable HTML document for student PINs.
pub fn render_class_pins_html(
    cls: &ClassRecord,
    students: &[StudentRecord],
    layout: PinPrintLayout,
) -> String {
    let class_label = escape_html(&cls.name);
    let year_label = escape_html(&cls.academic_year);
    let date_label = Local::now().format("%d/%m/%Y").to_string();
    let count = students.len();

    let subtitle = if year_label.is_empty() {
        format!("Classe {class_label} · {count} studenti · {date_label}")
    } else {
        format!("Classe {class_label} ({year_label}) · {count} studenti · {date_label}")
    };

    let mut body = String::new();

    match layout {
        PinPrintLayout::Roster => {
            body.push_str(&format!(
                "<header class=\"sheet-header\">\
                 <div><div class=\"brand\">SafeGrade · Elenco PIN</div>\
                 <h1>Classe {class_label}</h1>\
                 <p class=\"meta\">{subtitle}</p></div>\
                 </header>\
                 <table class=\"roster\"><thead><tr>\
                 <th class=\"col-num\">#</th>\
                 <th>Cognome</th>\
                 <th>Nome</th>\
                 <th class=\"col-pin\">PIN personale</th>\
                 </tr></thead><tbody>"
            ));
            for (idx, st) in students.iter().enumerate() {
                body.push_str(&format!(
                    "<tr>\
                     <td class=\"col-num\">{}</td>\
                     <td>{}</td>\
                     <td>{}</td>\
                     <td class=\"col-pin\"><span class=\"pin-pill\">{}</span></td>\
                     </tr>",
                    idx + 1,
                    escape_html(&st.last_name),
                    escape_html(&st.first_name),
                    escape_html(&st.pin_code)
                ));
            }
            body.push_str("</tbody></table>");
        }
        PinPrintLayout::Cards => {
            body.push_str(&format!(
                "<header class=\"sheet-header no-print-compact\">\
                 <div><div class=\"brand\">SafeGrade · Bigliettini PIN tagliabili</div>\
                 <h1>Classe {class_label}</h1>\
                 <p class=\"meta\">{subtitle}</p></div>\
                 </header>\
                 <section class=\"cards-grid\">"
            ));
            for st in students {
                body.push_str(&format!(
                    "<article class=\"pin-card\">\
                     <div class=\"pin-card-top\">\
                       <span class=\"pin-card-brand\">SafeGrade</span>\
                       <span class=\"pin-card-class\">{class_label}</span>\
                     </div>\
                     <div class=\"pin-card-name\">{} {}</div>\
                     <div class=\"pin-card-box\">\
                       <span class=\"pin-card-label\">PIN PERSONALE</span>\
                       <span class=\"pin-card-code\">{}</span>\
                     </div>\
                     <div class=\"pin-card-foot\">Codice personale e riservato per l’accesso alla verifica</div>\
                     </article>",
                    escape_html(&st.last_name),
                    escape_html(&st.first_name),
                    escape_html(&st.pin_code)
                ));
            }
            body.push_str("</section>");
        }
        PinPrintLayout::CardsPerPage => {
            for (idx, st) in students.iter().enumerate() {
                let page_cls = if idx + 1 < students.len() {
                    "single-page-slip page-break"
                } else {
                    "single-page-slip"
                };
                body.push_str(&format!(
                    "<section class=\"{page_cls}\">\
                     <article class=\"pin-card pin-card--large\">\
                     <div class=\"pin-card-top\">\
                       <span class=\"pin-card-brand\">SafeGrade · Credenziali verifica</span>\
                       <span class=\"pin-card-class\">{class_label}</span>\
                     </div>\
                     <div class=\"pin-card-name\">{} {}</div>\
                     <div class=\"pin-card-box\">\
                       <span class=\"pin-card-label\">PIN PERSONALE</span>\
                       <span class=\"pin-card-code\">{}</span>\
                     </div>\
                     <div class=\"pin-card-foot\">Conserva questo PIN: ti servirà per accedere alle verifiche in laboratorio.</div>\
                     </article>\
                     </section>",
                    escape_html(&st.last_name),
                    escape_html(&st.first_name),
                    escape_html(&st.pin_code)
                ));
            }
        }
    }

    format!(
        "<!doctype html>\n\
<html lang=\"it\">\n\
<head>\n\
<meta charset=\"utf-8\">\n\
<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline';\">\n\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n\
<title>PIN Classe {class_label} · SafeGrade</title>\n\
<style>\n\
@page {{ size: A4; margin: 14mm; }}\n\
* {{ box-sizing: border-box; }}\n\
body {{ margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #111827; background: #f3f4f6; line-height: 1.4; }}\n\
.print-banner {{ position: sticky; top: 0; z-index: 10; background: #181b21; color: #f9fafb; padding: 12px 20px; display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 14px; border-bottom: 1px solid #2b303a; }}\n\
.print-banner strong {{ color: #e5b857; }}\n\
.sheet {{ max-width: 210mm; margin: 18px auto 36px; background: #ffffff; padding: 14mm; border: 1px solid #d1d5db; border-radius: 8px; }}\n\
.sheet-header {{ border-bottom: 2px solid #111827; padding-bottom: 10px; margin-bottom: 16px; }}\n\
.brand {{ font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; font-weight: 700; }}\n\
h1 {{ margin: 2px 0 4px; font-size: 20px; }}\n\
.meta {{ margin: 0; font-size: 12px; color: #4b5563; }}\n\
table.roster {{ width: 100%; border-collapse: collapse; font-size: 13.5px; }}\n\
table.roster th, table.roster td {{ border-bottom: 1px solid #d1d5db; padding: 8px 10px; text-align: left; }}\n\
table.roster thead th {{ background: #f3f4f6; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #374151; border-bottom: 2px solid #9ca3af; }}\n\
.col-num {{ width: 42px; color: #6b7280; font-variant-numeric: tabular-nums; }}\n\
.col-pin {{ width: 150px; text-align: right !important; }}\n\
.pin-pill {{ display: inline-block; font-family: ui-monospace, 'SF Mono', Consolas, monospace; font-size: 15px; font-weight: 700; letter-spacing: 0.14em; background: #f9fafb; border: 1px solid #9ca3af; border-radius: 5px; padding: 3px 10px; }}\n\
.cards-grid {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }}\n\
.pin-card {{ border: 1.5px dashed #6b7280; border-radius: 8px; padding: 12px 14px; background: #ffffff; break-inside: avoid; page-break-inside: avoid; display: flex; flex-direction: column; gap: 8px; }}\n\
.pin-card--large {{ max-width: 130mm; margin: 24mm auto 0; padding: 20px 24px; border-style: solid; border-color: #111827; }}\n\
.pin-card-top {{ display: flex; justify-content: space-between; align-items: center; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #4b5563; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }}\n\
.pin-card-brand {{ font-weight: 700; }}\n\
.pin-card-name {{ font-size: 16px; font-weight: 700; color: #111827; }}\n\
.pin-card-box {{ display: flex; align-items: center; justify-content: space-between; background: #f9fafb; border: 1px solid #9ca3af; border-radius: 6px; padding: 8px 12px; }}\n\
.pin-card-label {{ font-size: 10.5px; letter-spacing: 0.08em; color: #4b5563; font-weight: 600; }}\n\
.pin-card-code {{ font-family: ui-monospace, 'SF Mono', Consolas, monospace; font-size: 22px; font-weight: 700; letter-spacing: 0.18em; color: #111827; }}\n\
.pin-card-foot {{ font-size: 10.5px; color: #6b7280; }}\n\
.single-page-slip {{ padding-block: 10px; }}\n\
.page-break {{ break-after: page; page-break-after: always; }}\n\
@media print {{\n\
  body {{ background: #ffffff; }}\n\
  .print-banner {{ display: none !important; }}\n\
  .sheet {{ max-width: none; margin: 0; padding: 0; border: none; border-radius: 0; }}\n\
  .no-print-compact {{ margin-bottom: 10px; }}\n\
}}\n\
</style>\n\
</head>\n\
<body>\n\
<div class=\"print-banner\">\n\
  <span><strong>SafeGrade · Scheda di stampa PIN</strong> — Classe {class_label} ({count} studenti)</span>\n\
  <span>Premi <strong>Cmd + P</strong> (macOS) o <strong>Ctrl + P</strong> (Windows / Linux) per stampare o salvare in PDF.</span>\n\
</div>\n\
<main class=\"sheet\">\n\
{body}\n\
</main>\n\
</body>\n\
</html>\n"
    )
}

/// Removes stale temporary PIN print files from `cache_dir/prints/` (best-effort privacy hygiene).
pub fn cleanup_stale_print_files(cache_dir: &Path) {
    let prints_dir = cache_dir.join("prints");
    if let Ok(entries) = std::fs::read_dir(&prints_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

/// Generates a clean printable HTML sheet for the selected students inside `cache_dir/prints/`
/// with restrictive Unix permissions (`0700`/`0600`) and returns the generated file path.
pub fn write_class_pins_print_html(
    conn: &Connection,
    cache_dir: &Path,
    class_id: &str,
    student_ids: Option<&[String]>,
    layout: PinPrintLayout,
) -> Result<PathBuf, AppError> {
    let (cls, students) = load_class_and_filtered_students(conn, class_id, student_ids)?;
    let html = render_class_pins_html(&cls, &students, layout);

    let prints_dir = cache_dir.join("prints");
    std::fs::create_dir_all(&prints_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&prints_dir, std::fs::Permissions::from_mode(0o700));
    }

    cleanup_stale_print_files(cache_dir);

    let safe_cls = sanitize_filename_segment(&cls.name);
    let ts = Local::now().format("%Y%m%d_%H%M%S");
    let target = prints_dir.join(format!("SafeGrade_PIN_{safe_cls}_{ts}.html"));
    std::fs::write(&target, html)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
    }

    Ok(target)
}

fn sans_fonts() -> RunFonts {
    RunFonts::new()
        .ascii("Calibri")
        .hi_ansi("Calibri")
        .cs("Calibri")
}

fn mono_fonts() -> RunFonts {
    RunFonts::new()
        .ascii("Courier New")
        .hi_ansi("Courier New")
        .cs("Courier New")
}

fn card_borders(dashed: bool) -> TableBorders {
    let bt = if dashed {
        BorderType::Dashed
    } else {
        BorderType::Single
    };
    let color = if dashed { "6B7280" } else { "D1D5DB" };
    TableBorders::new()
        .set(TableBorder::new(TableBorderPosition::Top).border_type(bt).size(6).color(color))
        .set(TableBorder::new(TableBorderPosition::Bottom).border_type(bt).size(6).color(color))
        .set(TableBorder::new(TableBorderPosition::Left).border_type(bt).size(6).color(color))
        .set(TableBorder::new(TableBorderPosition::Right).border_type(bt).size(6).color(color))
        .set(TableBorder::new(TableBorderPosition::InsideH).border_type(bt).size(4).color(color))
        .set(TableBorder::new(TableBorderPosition::InsideV).border_type(bt).size(4).color(color))
}

fn build_pin_card_cell(class_name: &str, student: &StudentRecord, width_dxa: usize) -> TableCell {
    TableCell::new()
        .width(width_dxa, WidthType::Dxa)
        .add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(format!("SAFEGRADE · CLASSE {class_name}"))
                    .fonts(sans_fonts())
                    .size(16)
                    .color("4B5563"),
            ),
        )
        .add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(format!("{} {}", student.last_name, student.first_name))
                    .fonts(sans_fonts())
                    .bold()
                    .size(26)
                    .color("111827"),
            ),
        )
        .add_paragraph(
            Paragraph::new()
                .add_run(
                    Run::new()
                        .add_text("PIN personale:  ")
                        .fonts(sans_fonts())
                        .size(20)
                        .color("4B5563"),
                )
                .add_run(
                    Run::new()
                        .add_text(&student.pin_code)
                        .fonts(mono_fonts())
                        .bold()
                        .size(34)
                        .color("111827"),
                ),
        )
        .add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text("Codice riservato per l’accesso alle verifiche in laboratorio.")
                    .fonts(sans_fonts())
                    .size(16)
                    .color("6B7280"),
            ),
        )
}

/// Exports selected student PINs to a Word (`.docx`) document in roster, cuttable-cards, or per-page mode.
pub fn export_class_pins_docx(
    conn: &Connection,
    class_id: &str,
    student_ids: Option<&[String]>,
    layout: PinPrintLayout,
    target_path: &Path,
) -> Result<(), AppError> {
    let (cls, students) = load_class_and_filtered_students(conn, class_id, student_ids)?;
    let date_label = Local::now().format("%d/%m/%Y").to_string();

    let mut docx = Docx::new();

    match layout {
        PinPrintLayout::Roster => {
            docx = docx
                .add_paragraph(
                    Paragraph::new().add_run(
                        Run::new()
                            .add_text(format!("SafeGrade — Elenco PIN classe {}", cls.name))
                            .fonts(sans_fonts())
                            .bold()
                            .size(30)
                            .color("111827"),
                    ),
                )
                .add_paragraph(
                    Paragraph::new().add_run(
                        Run::new()
                            .add_text(format!(
                                "Anno scolastico: {} · {} studenti · {}",
                                if cls.academic_year.is_empty() {
                                    "Non indicato"
                                } else {
                                    cls.academic_year.as_str()
                                },
                                students.len(),
                                date_label
                            ))
                            .fonts(sans_fonts())
                            .size(20)
                            .color("4B5563"),
                    ),
                );

            let header = TableRow::new(vec![
                TableCell::new()
                    .width(700, WidthType::Dxa)
                    .shading(Shading::new().shd_type(ShdType::Clear).fill("F3F4F6"))
                    .add_paragraph(Paragraph::new().add_run(Run::new().add_text("#").fonts(sans_fonts()).bold().size(20))),
                TableCell::new()
                    .width(3400, WidthType::Dxa)
                    .shading(Shading::new().shd_type(ShdType::Clear).fill("F3F4F6"))
                    .add_paragraph(Paragraph::new().add_run(Run::new().add_text("Cognome").fonts(sans_fonts()).bold().size(20))),
                TableCell::new()
                    .width(3400, WidthType::Dxa)
                    .shading(Shading::new().shd_type(ShdType::Clear).fill("F3F4F6"))
                    .add_paragraph(Paragraph::new().add_run(Run::new().add_text("Nome").fonts(sans_fonts()).bold().size(20))),
                TableCell::new()
                    .width(1800, WidthType::Dxa)
                    .shading(Shading::new().shd_type(ShdType::Clear).fill("F3F4F6"))
                    .add_paragraph(
                        Paragraph::new()
                            .align(AlignmentType::Right)
                            .add_run(Run::new().add_text("PIN").fonts(sans_fonts()).bold().size(20)),
                    ),
            ]);

            let mut rows = vec![header];
            for (idx, st) in students.iter().enumerate() {
                rows.push(TableRow::new(vec![
                    TableCell::new()
                        .width(700, WidthType::Dxa)
                        .add_paragraph(Paragraph::new().add_run(Run::new().add_text((idx + 1).to_string()).fonts(sans_fonts()).size(20))),
                    TableCell::new()
                        .width(3400, WidthType::Dxa)
                        .add_paragraph(Paragraph::new().add_run(Run::new().add_text(&st.last_name).fonts(sans_fonts()).size(20))),
                    TableCell::new()
                        .width(3400, WidthType::Dxa)
                        .add_paragraph(Paragraph::new().add_run(Run::new().add_text(&st.first_name).fonts(sans_fonts()).size(20))),
                    TableCell::new()
                        .width(1800, WidthType::Dxa)
                        .add_paragraph(
                            Paragraph::new()
                                .align(AlignmentType::Right)
                                .add_run(Run::new().add_text(&st.pin_code).fonts(mono_fonts()).bold().size(24)),
                        ),
                ]));
            }

            docx = docx.add_table(Table::new(rows).set_borders(card_borders(false)));
        }
        PinPrintLayout::Cards => {
            docx = docx.add_paragraph(
                Paragraph::new().add_run(
                    Run::new()
                        .add_text(format!(
                            "SafeGrade — Bigliettini PIN classe {} ({} studenti · {})",
                            cls.name,
                            students.len(),
                            date_label
                        ))
                        .fonts(sans_fonts())
                        .bold()
                        .size(26)
                        .color("111827"),
                ),
            );

            let mut rows = Vec::new();
            for chunk in students.chunks(2) {
                let left = build_pin_card_cell(&cls.name, &chunk[0], 4650);
                let right = if chunk.len() > 1 {
                    build_pin_card_cell(&cls.name, &chunk[1], 4650)
                } else {
                    TableCell::new()
                        .width(4650, WidthType::Dxa)
                        .add_paragraph(Paragraph::new())
                };
                rows.push(TableRow::new(vec![left, right]));
            }
            docx = docx.add_table(Table::new(rows).set_borders(card_borders(true)));
        }
        PinPrintLayout::CardsPerPage => {
            for (idx, st) in students.iter().enumerate() {
                let table = Table::new(vec![TableRow::new(vec![build_pin_card_cell(
                    &cls.name, st, 9300,
                )])])
                .set_borders(card_borders(false));
                docx = docx.add_table(table);
                if idx + 1 < students.len() {
                    docx = docx.add_paragraph(
                        Paragraph::new().add_run(Run::new().add_break(BreakType::Page)),
                    );
                }
            }
        }
    }

    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = File::create(target_path)?;
    docx.build()
        .pack(file)
        .map_err(|e| AppError::Internal(format!("Errore generazione Word PIN: {e}")))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(target_path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[test]
    fn test_pin_html_export_modes_filtering_and_xss_escape() {
        let db = Database::open_in_memory().unwrap();
        let conn = db.lock_conn_sync();
        let cls = queries::create_class(&conn, "4CI <script>", "2026/27").unwrap();
        let s1 = queries::create_student(&conn, &cls.id, "Rossi", "Mario").unwrap();
        let s2 = queries::create_student(&conn, &cls.id, "Bianchi", "<b>Luca</b>").unwrap();

        let dir = tempfile::tempdir().unwrap();

        // 1. Filtered subset in cards mode
        let path_cards = write_class_pins_print_html(
            &conn,
            dir.path(),
            &cls.id,
            Some(std::slice::from_ref(&s2.id)),
            PinPrintLayout::Cards,
        )
        .unwrap();
        let html_cards = std::fs::read_to_string(&path_cards).unwrap();
        assert!(html_cards.contains("default-src 'none'"));
        assert!(html_cards.contains("&lt;script&gt;"));
        assert!(html_cards.contains("&lt;b&gt;Luca&lt;/b&gt;"));
        assert!(html_cards.contains(&s2.pin_code));
        assert!(!html_cards.contains(&s1.pin_code));

        // 2. Full roster mode
        let path_roster = write_class_pins_print_html(
            &conn,
            dir.path(),
            &cls.id,
            None,
            PinPrintLayout::Roster,
        )
        .unwrap();
        let html_roster = std::fs::read_to_string(&path_roster).unwrap();
        assert!(html_roster.contains(&s1.pin_code));
        assert!(html_roster.contains(&s2.pin_code));

        // 3. Word .docx export for cards & per-page
        let docx_path = dir.path().join("pins_cards.docx");
        export_class_pins_docx(&conn, &cls.id, None, PinPrintLayout::Cards, &docx_path).unwrap();
        assert!(std::fs::metadata(&docx_path).unwrap().len() > 500);

        let docx_single = dir.path().join("pins_single.docx");
        export_class_pins_docx(
            &conn,
            &cls.id,
            Some(std::slice::from_ref(&s1.id)),
            PinPrintLayout::CardsPerPage,
            &docx_single,
        )
        .unwrap();
        assert!(std::fs::metadata(&docx_single).unwrap().len() > 500);
    }
}
