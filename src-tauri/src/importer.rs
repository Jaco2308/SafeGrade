use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;
use regex::Regex;
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

use crate::error::AppError;
use crate::models::{
    AiImportProfile, CodeLanguage, DocumentExtractResult, ExamDetail, ExamGradingGrid, GradeBand,
    GridDescriptor, QuestionType, RubricCriterion, SaveExamInput, SaveQuestionInput, ScaleMode,
};

pub const MAX_DOCX_FILE_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_PDF_FILE_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_DOCUMENT_XML_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_EXTRACTED_TEXT_CHARS: usize = 200_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamImportPreview {
    pub exam: SaveExamInput,
    pub warnings: Vec<String>,
    #[serde(default)]
    pub extracted_source: String,
    #[serde(default)]
    pub used_ai: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GridImportPreview {
    pub grading_grid: Option<ExamGradingGrid>,
    pub question_criteria: HashMap<usize, Vec<RubricCriterion>>,
    pub warnings: Vec<String>,
}

/// Extracts a `.docx`, `.pdf`, `.md`, or `.txt` file into normalized Markdown/text
/// while enforcing file-size limits, anti-XXE XML guards, and PDF panic isolation (`I11`).
pub fn extract_document_to_markdown(path: &Path) -> Result<DocumentExtractResult, AppError> {
    let meta = std::fs::metadata(path)?;
    if meta.len() > MAX_DOCX_FILE_BYTES as u64 {
        return Err(AppError::Validation(
            "Il file supera il limite massimo di 20 MB.".to_string(),
        ));
    }

    let bytes = std::fs::read(path)?;
    if bytes.len() > MAX_DOCX_FILE_BYTES {
        return Err(AppError::Validation(
            "Il file supera il limite massimo di 20 MB.".to_string(),
        ));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    let (raw_text, source_kind, mut warnings) = match ext.as_str() {
        "docx" => (
            extract_docx_to_markdown(&bytes)?,
            "docx".to_string(),
            Vec::new(),
        ),
        "pdf" => {
            let (text, pdf_warnings) = extract_pdf_bytes_to_text(&bytes)?;
            (text, "pdf".to_string(), pdf_warnings)
        }
        "md" | "markdown" => {
            let text = String::from_utf8(bytes).map_err(|_| {
                AppError::Validation("Il file Markdown deve essere codificato in UTF-8.".to_string())
            })?;
            (text, "markdown".to_string(), Vec::new())
        }
        _ => {
            let text = String::from_utf8(bytes).map_err(|_| {
                AppError::Validation("Il file di testo deve essere codificato in UTF-8.".to_string())
            })?;
            (text, "text".to_string(), Vec::new())
        }
    };

    let char_count = raw_text.chars().count();
    let (markdown_text, truncated) = if char_count > MAX_EXTRACTED_TEXT_CHARS {
        warnings.push(format!(
            "Documento molto lungo ({char_count} caratteri): estratti i primi {MAX_EXTRACTED_TEXT_CHARS} caratteri."
        ));
        (
            raw_text.chars().take(MAX_EXTRACTED_TEXT_CHARS).collect(),
            true,
        )
    } else {
        (raw_text, false)
    };

    Ok(DocumentExtractResult {
        markdown_text,
        source_kind,
        warnings,
        truncated,
    })
}

pub fn read_import_file_to_markdown(path: &Path) -> Result<String, AppError> {
    Ok(extract_document_to_markdown(path)?.markdown_text)
}

/// Extracts text from PDF bytes safely (<= 20 MB, `%PDF-` header check, `catch_unwind` isolation).
pub fn extract_pdf_bytes_to_text(bytes: &[u8]) -> Result<(String, Vec<String>), AppError> {
    if bytes.len() > MAX_PDF_FILE_BYTES {
        return Err(AppError::Validation(
            "Il file .pdf supera il limite massimo di 20 MB.".to_string(),
        ));
    }
    if bytes.len() < 5 || !bytes.starts_with(b"%PDF-") {
        return Err(AppError::Validation(
            "Il file selezionato non è un PDF valido (intestazione %PDF- mancante).".to_string(),
        ));
    }

    let extracted = catch_unwind(AssertUnwindSafe(|| pdf_extract::extract_text_from_mem(bytes)))
        .map_err(|_| {
            AppError::Validation(
                "Impossibile leggere il file PDF: struttura interna corrotta o non supportata."
                    .to_string(),
            )
        })?
        .map_err(|e| {
            AppError::Validation(format!("Errore estrazione testo dal file PDF: {e}"))
        })?;

    let mut warnings = Vec::new();
    let cleaned = clean_extracted_pdf_text(&extracted);
    if cleaned.trim().is_empty() {
        warnings.push(
            "Nessun testo selezionabile trovato nel PDF (potrebbe essere una scansione immagine)."
                .to_string(),
        );
    }
    Ok((cleaned, warnings))
}

fn clean_extracted_pdf_text(raw: &str) -> String {
    let normalized = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\u{00A0}', " ")
        .replace('\u{00AD}', "");
    let mut out_lines: Vec<String> = Vec::new();
    let mut prev_blank = false;

    for line in normalized.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim().is_empty() {
            if !prev_blank {
                out_lines.push(String::new());
            }
            prev_blank = true;
        } else {
            out_lines.push(trimmed.to_string());
            prev_blank = false;
        }
    }
    out_lines.join("\n").trim().to_string()
}

// ---------------------------------------------------------------------------
// Native OOXML `.docx` Reader (styles.xml + numbering.xml + document.xml)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct DocxStyleInfo {
    name: String,
    outline_lvl: Option<u8>,
    is_code: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NumberingKind {
    Decimal,
    UpperLetter,
    LowerLetter,
    Bullet,
}

fn read_bounded_zip_xml(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    entry_name: &str,
    required: bool,
) -> Result<Option<String>, AppError> {
    let xml_entry = match archive.by_name(entry_name) {
        Ok(entry) => entry,
        Err(_) if !required => return Ok(None),
        Err(_) => {
            return Err(AppError::Validation(format!(
                "Il file .docx non contiene {entry_name}."
            )));
        }
    };

    if xml_entry.size() > MAX_DOCUMENT_XML_BYTES as u64 {
        return Err(AppError::Validation(format!(
            "{entry_name} supera il limite di sicurezza di 10 MB."
        )));
    }

    let mut xml_bytes = Vec::new();
    xml_entry
        .take((MAX_DOCUMENT_XML_BYTES + 1) as u64)
        .read_to_end(&mut xml_bytes)?;

    if xml_bytes.len() > MAX_DOCUMENT_XML_BYTES {
        return Err(AppError::Validation(format!(
            "{entry_name} supera il limite di sicurezza di 10 MB decompressi."
        )));
    }

    let xml_str = String::from_utf8(xml_bytes).map_err(|_| {
        AppError::Validation(format!("{entry_name} contiene UTF-8 non valido."))
    })?;

    let xml_upper = xml_str.to_ascii_uppercase();
    if xml_upper.contains("<!DOCTYPE") || xml_upper.contains("<!ENTITY") {
        return Err(AppError::Validation(format!(
            "Dichiarazioni DTD o ENTITY non consentite in {entry_name}."
        )));
    }

    Ok(Some(xml_str))
}

fn xml_attr_val(e: &quick_xml::events::BytesStart<'_>, local: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.local_name().as_ref() == local {
            if let Ok(v) = attr.unescape_value() {
                return Some(v.into_owned());
            }
        }
    }
    None
}

fn is_monospace_font(font_name: &str) -> bool {
    let low = font_name.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    low.contains("courier")
        || low.contains("consolas")
        || low.contains("menlo")
        || low.contains("monaco")
        || low.contains("mono")
        || low.contains("fira code")
        || low.contains("source code")
        || low.contains("lucida console")
        || low.contains("inconsolata")
        || low.contains("hack")
}

fn is_code_style_name(name: &str) -> bool {
    let low = name.trim().to_ascii_lowercase();
    low.contains("code")
        || low.contains("codice")
        || low.contains("preformatted")
        || low.contains("verbatim")
        || low.contains("source")
        || low.contains("listing")
}

fn parse_docx_styles_xml(xml_str: &str) -> Result<HashMap<String, DocxStyleInfo>, AppError> {
    let mut styles = HashMap::new();
    let mut reader = Reader::from_str(xml_str);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();

    let mut cur_id: Option<String> = None;
    let mut cur_info = DocxStyleInfo::default();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Eof) => break,
            Ok(Event::DocType(_)) => {
                return Err(AppError::Validation(
                    "Dichiarazione DOCTYPE non consentita in word/styles.xml.".to_string(),
                ));
            }
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                let name = e.local_name();
                match name.as_ref() {
                    b"style" => {
                        cur_id = xml_attr_val(e, b"styleId");
                        cur_info = DocxStyleInfo::default();
                    }
                    b"name" if cur_id.is_some() => {
                        if let Some(v) = xml_attr_val(e, b"val") {
                            if is_code_style_name(&v) {
                                cur_info.is_code = true;
                            }
                            cur_info.name = v;
                        }
                    }
                    b"outlineLvl" if cur_id.is_some() => {
                        cur_info.outline_lvl =
                            xml_attr_val(e, b"val").and_then(|v| v.parse::<u8>().ok());
                    }
                    b"rFonts" if cur_id.is_some() => {
                        let ascii = xml_attr_val(e, b"ascii").unwrap_or_default();
                        let hansi = xml_attr_val(e, b"hAnsi").unwrap_or_default();
                        let cs = xml_attr_val(e, b"cs").unwrap_or_default();
                        if is_monospace_font(&ascii)
                            || is_monospace_font(&hansi)
                            || is_monospace_font(&cs)
                        {
                            cur_info.is_code = true;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                if e.local_name().as_ref() == b"style" {
                    if let Some(id) = cur_id.take() {
                        if is_code_style_name(&id) {
                            cur_info.is_code = true;
                        }
                        styles.insert(id, std::mem::take(&mut cur_info));
                    }
                }
            }
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    Ok(styles)
}

fn parse_docx_numbering_xml(
    xml_str: &str,
) -> Result<HashMap<(String, u8), NumberingKind>, AppError> {
    let mut abstract_levels: HashMap<(String, u8), NumberingKind> = HashMap::new();
    let mut num_to_abstract: HashMap<String, String> = HashMap::new();

    let mut reader = Reader::from_str(xml_str);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();

    let mut cur_abstract: Option<String> = None;
    let mut cur_ilvl: Option<u8> = None;
    let mut cur_num: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Eof) => break,
            Ok(Event::DocType(_)) => {
                return Err(AppError::Validation(
                    "Dichiarazione DOCTYPE non consentita in word/numbering.xml.".to_string(),
                ));
            }
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                let name = e.local_name();
                match name.as_ref() {
                    b"abstractNum" => {
                        cur_abstract = xml_attr_val(e, b"abstractNumId");
                        cur_ilvl = None;
                    }
                    b"lvl" if cur_abstract.is_some() => {
                        cur_ilvl = xml_attr_val(e, b"ilvl").and_then(|v| v.parse::<u8>().ok());
                    }
                    b"numFmt" => {
                        if let (Some(abs_id), Some(ilvl), Some(fmt)) =
                            (cur_abstract.as_ref(), cur_ilvl, xml_attr_val(e, b"val"))
                        {
                            let kind = match fmt.as_str() {
                                "decimal" | "decimalZero" => NumberingKind::Decimal,
                                "upperLetter" => NumberingKind::UpperLetter,
                                "lowerLetter" => NumberingKind::LowerLetter,
                                _ => NumberingKind::Bullet,
                            };
                            abstract_levels.insert((abs_id.clone(), ilvl), kind);
                        }
                    }
                    b"num" => {
                        cur_num = xml_attr_val(e, b"numId");
                    }
                    b"abstractNumId" if cur_num.is_some() => {
                        if let (Some(num_id), Some(abs_id)) =
                            (cur_num.as_ref(), xml_attr_val(e, b"val"))
                        {
                            num_to_abstract.insert(num_id.clone(), abs_id);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"abstractNum" => {
                    cur_abstract = None;
                    cur_ilvl = None;
                }
                b"lvl" => {
                    cur_ilvl = None;
                }
                b"num" => {
                    cur_num = None;
                }
                _ => {}
            },
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let mut resolved = HashMap::new();
    for (num_id, abs_id) in num_to_abstract {
        for ((a, ilvl), kind) in &abstract_levels {
            if a == &abs_id {
                resolved.insert((num_id.clone(), *ilvl), *kind);
            }
        }
    }
    Ok(resolved)
}

#[derive(Debug, Clone)]
struct DocxRun {
    text: String,
    bold: bool,
    italic: bool,
    monospace: bool,
    highlighted: bool,
}

#[derive(Debug, Clone)]
struct DocxParagraph {
    runs: Vec<DocxRun>,
    style_id: Option<String>,
    outline_lvl: Option<u8>,
    num_id: Option<String>,
    ilvl: u8,
    has_num_pr: bool,
    shaded: bool,
}

impl DocxParagraph {
    fn plain_text(&self) -> String {
        let mut s = String::new();
        for r in &self.runs {
            s.push_str(&r.text);
        }
        s.replace('\u{00A0}', " ")
    }

    fn is_code_paragraph(&self, styles: &HashMap<String, DocxStyleInfo>) -> bool {
        if let Some(sid) = self.style_id.as_deref() {
            if is_code_style_name(sid) {
                return true;
            }
            if let Some(info) = styles.get(sid) {
                if info.is_code {
                    return true;
                }
            }
        }

        let mut total_non_ws = 0usize;
        let mut mono_non_ws = 0usize;
        for r in &self.runs {
            let count = r.text.chars().filter(|c| !c.is_whitespace()).count();
            total_non_ws += count;
            if r.monospace {
                mono_non_ws += count;
            }
        }
        if total_non_ws > 0 && mono_non_ws * 10 >= total_non_ws * 8 {
            return true;
        }
        if self.shaded && total_non_ws > 0 {
            let plain = self.plain_text();
            if looks_like_code_line(&plain) {
                return true;
            }
        }
        false
    }

    fn is_mostly_bold_or_highlighted(&self) -> bool {
        let mut total = 0usize;
        let mut emph = 0usize;
        for r in &self.runs {
            let count = r.text.chars().filter(|c| !c.is_whitespace()).count();
            total += count;
            if r.bold || r.highlighted {
                emph += count;
            }
        }
        total > 0 && emph * 10 >= total * 7
    }

    fn formatted_markdown_inline(&self) -> String {
        let mut out = String::new();
        for r in &self.runs {
            let cleaned = r.text.replace('\u{00A0}', " ");
            if cleaned.is_empty() {
                continue;
            }
            if cleaned.trim().is_empty() {
                out.push_str(&cleaned);
                continue;
            }
            let lead_len = cleaned.len() - cleaned.trim_start().len();
            let trail_len = cleaned.len() - cleaned.trim_end().len();
            let lead = &cleaned[..lead_len];
            let trail = &cleaned[cleaned.len() - trail_len..];
            let core = cleaned.trim();

            out.push_str(lead);
            if r.monospace && !core.contains('`') && !core.contains('\n') {
                out.push('`');
                out.push_str(core);
                out.push('`');
            } else if r.bold || r.highlighted {
                out.push_str("**");
                out.push_str(core);
                out.push_str("**");
            } else if r.italic {
                out.push('*');
                out.push_str(core);
                out.push('*');
            } else {
                out.push_str(core);
            }
            out.push_str(trail);
        }
        // Collapse adjacent bold markers produced by split Word runs: `**foo****bar**` -> `**foobar**`
        out.replace("****", "")
    }
}

fn looks_like_code_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return false;
    }
    t.starts_with("def ")
        || t.starts_with("class ")
        || t.starts_with("import ")
        || t.starts_with("#include")
        || t.starts_with("SELECT ")
        || t.starts_with("select ")
        || t.starts_with("INSERT ")
        || t.starts_with("CREATE TABLE")
        || t.starts_with("public ")
        || t.starts_with("function ")
        || t.starts_with("const ")
        || t.starts_with("let ")
        || t.starts_with("for (")
        || t.starts_with("while (")
        || t.starts_with("if (")
        || t.starts_with("<?php")
        || t.starts_with("<!DOCTYPE html")
        || t.ends_with(';')
        || t.ends_with('{')
        || t.ends_with('}')
}

fn resolve_docx_heading_level(
    style_id: Option<&str>,
    outline_lvl: Option<u8>,
    styles: &HashMap<String, DocxStyleInfo>,
) -> Option<u8> {
    let check_name = |raw: &str| -> Option<u8> {
        let low = raw.trim().to_ascii_lowercase();
        match low.as_str() {
            "heading1" | "heading 1" | "title" | "titolo1" | "titolo 1" | "titolo"
            | "intestazione1" | "intestazione 1" => Some(1),
            "heading2" | "heading 2" | "titolo2" | "titolo 2" | "intestazione2"
            | "intestazione 2" => Some(2),
            "heading3" | "heading 3" | "titolo3" | "titolo 3" | "intestazione3"
            | "intestazione 3" => Some(3),
            _ => None,
        }
    };

    if let Some(sid) = style_id {
        if let Some(lvl) = check_name(sid) {
            return Some(lvl);
        }
        if let Some(info) = styles.get(sid) {
            if let Some(lvl) = check_name(&info.name) {
                return Some(lvl);
            }
            if let Some(ol) = info.outline_lvl {
                if ol <= 2 {
                    return Some(ol + 1);
                }
            }
        }
    }

    match outline_lvl {
        Some(0) => Some(1),
        Some(1) => Some(2),
        Some(2) => Some(3),
        _ => None,
    }
}

pub fn extract_docx_to_markdown(bytes: &[u8]) -> Result<String, AppError> {
    if bytes.len() > MAX_DOCX_FILE_BYTES {
        return Err(AppError::Validation(
            "Il file .docx supera il limite massimo di 20 MB.".to_string(),
        ));
    }

    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| AppError::Validation(format!("Archivio .docx non valido: {e}")))?;

    let styles = match read_bounded_zip_xml(&mut archive, "word/styles.xml", false)? {
        Some(s) => parse_docx_styles_xml(&s)?,
        None => HashMap::new(),
    };
    let numbering = match read_bounded_zip_xml(&mut archive, "word/numbering.xml", false)? {
        Some(n) => parse_docx_numbering_xml(&n)?,
        None => HashMap::new(),
    };
    let xml_str = read_bounded_zip_xml(&mut archive, "word/document.xml", true)?
        .ok_or_else(|| AppError::Validation("Il file .docx non contiene word/document.xml.".to_string()))?;

    let mut reader = Reader::from_str(&xml_str);
    reader.config_mut().trim_text(false);

    let mut buf = Vec::new();
    let mut out_lines: Vec<String> = Vec::new();
    let mut pending_code_lines: Vec<String> = Vec::new();
    let mut list_counters: HashMap<(String, u8), usize> = HashMap::new();

    let flush_code_block = |pending: &mut Vec<String>, out: &mut Vec<String>| {
        if pending.is_empty() {
            return;
        }
        let body = pending.join("\n");
        let lang = detect_code_language_from_snippet(&body)
            .map(|l| l.as_str())
            .unwrap_or("");
        out.push(dynamic_fence(&body, lang));
        pending.clear();
    };

    let mut tbl_depth = 0usize;
    let mut in_tr = false;
    let mut in_tc = false;
    let mut in_p = false;
    let mut in_ppr = false;
    let mut in_numpr = false;
    let mut in_r = false;
    let mut in_rpr = false;
    let mut in_t = false;

    let mut current_p = DocxParagraph {
        runs: Vec::new(),
        style_id: None,
        outline_lvl: None,
        num_id: None,
        ilvl: 0,
        has_num_pr: false,
        shaded: false,
    };
    let mut current_run = DocxRun {
        text: String::new(),
        bold: false,
        italic: false,
        monospace: false,
        highlighted: false,
    };

    let mut current_cell_paragraphs: Vec<DocxParagraph> = Vec::new();
    let mut current_row: Vec<Vec<DocxParagraph>> = Vec::new();
    let mut table_rows: Vec<Vec<Vec<DocxParagraph>>> = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Eof) => break,
            Ok(Event::DocType(_)) => {
                return Err(AppError::Validation(
                    "Dichiarazione DOCTYPE non consentita in word/document.xml.".to_string(),
                ));
            }
            Ok(Event::Start(ref e)) => {
                let name = e.local_name();
                match name.as_ref() {
                    b"tbl" => {
                        if tbl_depth == 0 {
                            flush_code_block(&mut pending_code_lines, &mut out_lines);
                            table_rows.clear();
                        }
                        tbl_depth += 1;
                    }
                    b"tr" if tbl_depth == 1 => {
                        in_tr = true;
                        current_row.clear();
                    }
                    b"tc" if tbl_depth == 1 && in_tr => {
                        in_tc = true;
                        current_cell_paragraphs.clear();
                    }
                    b"p" => {
                        in_p = true;
                        in_ppr = false;
                        in_numpr = false;
                        current_p = DocxParagraph {
                            runs: Vec::new(),
                            style_id: None,
                            outline_lvl: None,
                            num_id: None,
                            ilvl: 0,
                            has_num_pr: false,
                            shaded: false,
                        };
                    }
                    b"pPr" if in_p => {
                        in_ppr = true;
                    }
                    b"numPr" if in_ppr => {
                        in_numpr = true;
                        current_p.has_num_pr = true;
                    }
                    b"pStyle" if in_ppr => {
                        current_p.style_id = xml_attr_val(e, b"val");
                    }
                    b"outlineLvl" if in_ppr => {
                        current_p.outline_lvl =
                            xml_attr_val(e, b"val").and_then(|v| v.parse::<u8>().ok());
                    }
                    b"numId" if in_numpr => {
                        current_p.num_id = xml_attr_val(e, b"val");
                    }
                    b"ilvl" if in_numpr => {
                        current_p.ilvl = xml_attr_val(e, b"val")
                            .and_then(|v| v.parse::<u8>().ok())
                            .unwrap_or(0);
                    }
                    b"shd" if in_ppr && !in_rpr => {
                        if let Some(fill) = xml_attr_val(e, b"fill") {
                            let low = fill.to_ascii_lowercase();
                            if !low.is_empty() && low != "auto" && low != "ffffff" {
                                current_p.shaded = true;
                            }
                        }
                    }
                    b"r" if in_p => {
                        in_r = true;
                        in_rpr = false;
                        current_run = DocxRun {
                            text: String::new(),
                            bold: false,
                            italic: false,
                            monospace: false,
                            highlighted: false,
                        };
                    }
                    b"rPr" if in_r => {
                        in_rpr = true;
                    }
                    b"b" if in_rpr => {
                        let off = xml_attr_val(e, b"val")
                            .map(|v| v == "0" || v.eq_ignore_ascii_case("false"))
                            .unwrap_or(false);
                        if !off {
                            current_run.bold = true;
                        }
                    }
                    b"i" if in_rpr => {
                        let off = xml_attr_val(e, b"val")
                            .map(|v| v == "0" || v.eq_ignore_ascii_case("false"))
                            .unwrap_or(false);
                        if !off {
                            current_run.italic = true;
                        }
                    }
                    b"highlight" if in_rpr => {
                        let none = xml_attr_val(e, b"val")
                            .map(|v| v.eq_ignore_ascii_case("none"))
                            .unwrap_or(false);
                        if !none {
                            current_run.highlighted = true;
                        }
                    }
                    b"shd" if in_rpr => {
                        if let Some(fill) = xml_attr_val(e, b"fill") {
                            let low = fill.to_ascii_lowercase();
                            if !low.is_empty() && low != "auto" && low != "ffffff" {
                                current_run.highlighted = true;
                            }
                        }
                    }
                    b"rStyle" if in_rpr => {
                        if let Some(val) = xml_attr_val(e, b"val") {
                            if is_code_style_name(&val)
                                || styles.get(&val).is_some_and(|s| s.is_code)
                            {
                                current_run.monospace = true;
                            }
                        }
                    }
                    b"rFonts" if in_rpr => {
                        let ascii = xml_attr_val(e, b"ascii").unwrap_or_default();
                        let hansi = xml_attr_val(e, b"hAnsi").unwrap_or_default();
                        let cs = xml_attr_val(e, b"cs").unwrap_or_default();
                        if is_monospace_font(&ascii)
                            || is_monospace_font(&hansi)
                            || is_monospace_font(&cs)
                        {
                            current_run.monospace = true;
                        }
                    }
                    b"t" if in_r => {
                        in_t = true;
                    }
                    b"br" | b"cr" if in_r => {
                        current_run.text.push('\n');
                    }
                    b"tab" if in_r => {
                        current_run.text.push_str("    ");
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name = e.local_name();
                match name.as_ref() {
                    b"pStyle" if in_ppr => {
                        current_p.style_id = xml_attr_val(e, b"val");
                    }
                    b"outlineLvl" if in_ppr => {
                        current_p.outline_lvl =
                            xml_attr_val(e, b"val").and_then(|v| v.parse::<u8>().ok());
                    }
                    b"numPr" if in_ppr => {
                        current_p.has_num_pr = true;
                    }
                    b"numId" if in_numpr => {
                        current_p.num_id = xml_attr_val(e, b"val");
                    }
                    b"ilvl" if in_numpr => {
                        current_p.ilvl = xml_attr_val(e, b"val")
                            .and_then(|v| v.parse::<u8>().ok())
                            .unwrap_or(0);
                    }
                    b"shd" if in_ppr && !in_rpr => {
                        if let Some(fill) = xml_attr_val(e, b"fill") {
                            let low = fill.to_ascii_lowercase();
                            if !low.is_empty() && low != "auto" && low != "ffffff" {
                                current_p.shaded = true;
                            }
                        }
                    }
                    b"b" if in_rpr => {
                        let off = xml_attr_val(e, b"val")
                            .map(|v| v == "0" || v.eq_ignore_ascii_case("false"))
                            .unwrap_or(false);
                        if !off {
                            current_run.bold = true;
                        }
                    }
                    b"i" if in_rpr => {
                        let off = xml_attr_val(e, b"val")
                            .map(|v| v == "0" || v.eq_ignore_ascii_case("false"))
                            .unwrap_or(false);
                        if !off {
                            current_run.italic = true;
                        }
                    }
                    b"highlight" if in_rpr => {
                        let none = xml_attr_val(e, b"val")
                            .map(|v| v.eq_ignore_ascii_case("none"))
                            .unwrap_or(false);
                        if !none {
                            current_run.highlighted = true;
                        }
                    }
                    b"shd" if in_rpr => {
                        if let Some(fill) = xml_attr_val(e, b"fill") {
                            let low = fill.to_ascii_lowercase();
                            if !low.is_empty() && low != "auto" && low != "ffffff" {
                                current_run.highlighted = true;
                            }
                        }
                    }
                    b"rStyle" if in_rpr => {
                        if let Some(val) = xml_attr_val(e, b"val") {
                            if is_code_style_name(&val)
                                || styles.get(&val).is_some_and(|s| s.is_code)
                            {
                                current_run.monospace = true;
                            }
                        }
                    }
                    b"rFonts" if in_rpr => {
                        let ascii = xml_attr_val(e, b"ascii").unwrap_or_default();
                        let hansi = xml_attr_val(e, b"hAnsi").unwrap_or_default();
                        let cs = xml_attr_val(e, b"cs").unwrap_or_default();
                        if is_monospace_font(&ascii)
                            || is_monospace_font(&hansi)
                            || is_monospace_font(&cs)
                        {
                            current_run.monospace = true;
                        }
                    }
                    b"br" | b"cr" if in_r => {
                        current_run.text.push('\n');
                    }
                    b"tab" if in_r => {
                        current_run.text.push_str("    ");
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) if in_t => {
                let text = e
                    .unescape()
                    .map_err(|err| AppError::Validation(format!("XML non valido: {err}")))?;
                current_run.text.push_str(&text);
            }
            Ok(Event::End(ref e)) => {
                let name = e.local_name();
                match name.as_ref() {
                    b"t" => {
                        in_t = false;
                    }
                    b"rPr" => {
                        in_rpr = false;
                    }
                    b"r" if in_r => {
                        in_r = false;
                        if !current_run.text.is_empty() {
                            current_p.runs.push(std::mem::replace(
                                &mut current_run,
                                DocxRun {
                                    text: String::new(),
                                    bold: false,
                                    italic: false,
                                    monospace: false,
                                    highlighted: false,
                                },
                            ));
                        }
                    }
                    b"numPr" => {
                        in_numpr = false;
                    }
                    b"pPr" => {
                        in_ppr = false;
                    }
                    b"p" if in_p => {
                        in_p = false;
                        let finished_p = std::mem::replace(
                            &mut current_p,
                            DocxParagraph {
                                runs: Vec::new(),
                                style_id: None,
                                outline_lvl: None,
                                num_id: None,
                                ilvl: 0,
                                has_num_pr: false,
                                shaded: false,
                            },
                        );

                        if in_tc && tbl_depth == 1 {
                            if !finished_p.plain_text().trim().is_empty() {
                                current_cell_paragraphs.push(finished_p);
                            }
                        } else if tbl_depth == 0 {
                            emit_docx_body_paragraph(
                                &finished_p,
                                &styles,
                                &numbering,
                                &mut list_counters,
                                &mut pending_code_lines,
                                &mut out_lines,
                            );
                        }
                    }
                    b"tc" if in_tc && tbl_depth == 1 => {
                        in_tc = false;
                        current_row.push(std::mem::take(&mut current_cell_paragraphs));
                    }
                    b"tr" if in_tr && tbl_depth == 1 => {
                        in_tr = false;
                        if !current_row.is_empty() {
                            table_rows.push(std::mem::take(&mut current_row));
                        }
                    }
                    b"tbl" => {
                        if tbl_depth == 1 {
                            emit_docx_table(&table_rows, &styles, &mut out_lines);
                            table_rows.clear();
                        }
                        tbl_depth = tbl_depth.saturating_sub(1);
                    }
                    _ => {}
                }
            }
            Err(err) => {
                return Err(AppError::Validation(format!(
                    "Errore lettura XML .docx: {err}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    flush_code_block(&mut pending_code_lines, &mut out_lines);
    Ok(out_lines.join("\n"))
}

fn emit_docx_body_paragraph(
    p: &DocxParagraph,
    styles: &HashMap<String, DocxStyleInfo>,
    numbering: &HashMap<(String, u8), NumberingKind>,
    list_counters: &mut HashMap<(String, u8), usize>,
    pending_code_lines: &mut Vec<String>,
    out_lines: &mut Vec<String>,
) {
    let plain = p.plain_text();
    let trimmed = plain.trim();

    if trimmed.is_empty() {
        if !pending_code_lines.is_empty() {
            let body = pending_code_lines.join("\n");
            let lang = detect_code_language_from_snippet(&body)
                .map(|l| l.as_str())
                .unwrap_or("");
            out_lines.push(dynamic_fence(&body, lang));
            pending_code_lines.clear();
        }
        return;
    }

    let heading_level = resolve_docx_heading_level(p.style_id.as_deref(), p.outline_lvl, styles);
    if heading_level.is_none() && p.is_code_paragraph(styles) {
        for l in plain.lines() {
            pending_code_lines.push(l.trim_end().to_string());
        }
        return;
    }

    if !pending_code_lines.is_empty() {
        let body = pending_code_lines.join("\n");
        let lang = detect_code_language_from_snippet(&body)
            .map(|l| l.as_str())
            .unwrap_or("");
        out_lines.push(dynamic_fence(&body, lang));
        pending_code_lines.clear();
    }

    if let Some(level) = heading_level {
        let without_hashes = trimmed.trim_start_matches('#').trim();
        let prefix = match level {
            1 => "#",
            2 => "##",
            _ => "###",
        };
        out_lines.push(format!("{prefix} {without_hashes}"));
        return;
    }

    // Preserve explicit checkbox symbols in Word
    if let Some(rest) = trimmed
        .strip_prefix('☐')
        .or_else(|| trimmed.strip_prefix("□"))
    {
        out_lines.push(format!("- [ ] {}", rest.trim()));
        return;
    }
    if let Some(rest) = trimmed
        .strip_prefix('☑')
        .or_else(|| trimmed.strip_prefix('☒'))
    {
        out_lines.push(format!("- [x] {}", rest.trim()));
        return;
    }

    let formatted = p.formatted_markdown_inline();
    let formatted_trimmed = formatted.trim();

    if p.has_num_pr
        && !trimmed.starts_with("- ")
        && !trimmed.starts_with("* ")
        && !trimmed.starts_with('#')
    {
        if let Some(rest) = trimmed
            .strip_prefix("[ ]")
            .or_else(|| trimmed.strip_prefix("[]"))
        {
            out_lines.push(format!("- [ ] {}", rest.trim()));
            return;
        }
        if let Some(rest) = trimmed
            .strip_prefix("[x]")
            .or_else(|| trimmed.strip_prefix("[X]"))
        {
            out_lines.push(format!("- [x] {}", rest.trim()));
            return;
        }

        let num_key = (
            p.num_id.clone().unwrap_or_else(|| "default".to_string()),
            p.ilvl,
        );
        let kind = numbering
            .get(&num_key)
            .copied()
            .unwrap_or(NumberingKind::Bullet);

        let item_body = if p.is_mostly_bold_or_highlighted() {
            format!("**{}**", trimmed.trim_matches('*').trim())
        } else {
            formatted_trimmed.to_string()
        };

        match kind {
            NumberingKind::Decimal => {
                let n = list_counters.entry(num_key).or_insert(0);
                *n += 1;
                out_lines.push(format!("{n}. {item_body}"));
            }
            NumberingKind::UpperLetter => {
                let n = list_counters.entry(num_key).or_insert(0);
                let letter = (b'A' + ((*n) % 26) as u8) as char;
                *n += 1;
                out_lines.push(format!("{letter}) {item_body}"));
            }
            NumberingKind::LowerLetter => {
                let n = list_counters.entry(num_key).or_insert(0);
                let letter = (b'a' + ((*n) % 26) as u8) as char;
                *n += 1;
                out_lines.push(format!("{letter}) {item_body}"));
            }
            NumberingKind::Bullet => {
                out_lines.push(format!("- {item_body}"));
            }
        }
        return;
    }

    for line in formatted.lines() {
        let l = line.trim_end();
        if !l.trim().is_empty() {
            out_lines.push(l.to_string());
        }
    }
}

fn emit_docx_table(
    rows: &[Vec<Vec<DocxParagraph>>],
    styles: &HashMap<String, DocxStyleInfo>,
    out: &mut Vec<String>,
) {
    if rows.is_empty() {
        return;
    }

    // Single-cell code container box (common in Word exams)
    if rows.len() == 1 && rows[0].len() == 1 {
        let cell_ps = &rows[0][0];
        let all_code = !cell_ps.is_empty()
            && cell_ps
                .iter()
                .all(|p| p.is_code_paragraph(styles) || looks_like_code_line(&p.plain_text()));
        if all_code {
            let body = cell_ps
                .iter()
                .map(|p| p.plain_text().trim_end().to_string())
                .collect::<Vec<_>>()
                .join("\n");
            let lang = detect_code_language_from_snippet(&body)
                .map(|l| l.as_str())
                .unwrap_or("");
            out.push(dynamic_fence(&body, lang));
            return;
        }
    }

    let text_rows: Vec<Vec<String>> = rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|cell_ps| {
                    cell_ps
                        .iter()
                        .map(|p| p.plain_text().trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                        .replace('|', "\\|")
                })
                .collect()
        })
        .collect();

    emit_markdown_table(&text_rows, out);
}

fn emit_markdown_table(rows: &[Vec<String>], out: &mut Vec<String>) {
    if rows.is_empty() {
        return;
    }
    let col_count = rows.iter().map(|r| r.len()).max().unwrap_or(0);
    if col_count == 0 {
        return;
    }

    let format_row = |r: &[String]| -> String {
        let mut cells = Vec::with_capacity(col_count);
        for i in 0..col_count {
            cells.push(r.get(i).cloned().unwrap_or_default());
        }
        format!("| {} |", cells.join(" | "))
    };

    out.push(format_row(&rows[0]));
    let sep = vec!["---".to_string(); col_count];
    out.push(format!("| {} |", sep.join(" | ")));
    for row in rows.iter().skip(1) {
        out.push(format_row(row));
    }
}

// ---------------------------------------------------------------------------
// Tolerant Markdown / Extracted Document Exam Parser
// ---------------------------------------------------------------------------

fn normalize_prose_line(line: &str) -> String {
    line.replace('\u{00A0}', " ")
        .replace(['“', '”'], "\"")
        .replace(['‘', '’'], "'")
        .replace(['—', '–'], "-")
}

pub fn normalize_language_alias(raw: &str) -> Option<CodeLanguage> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "python" | "py" | "python3" => Some(CodeLanguage::Python),
        "c" | "clang" | "ansi c" | "linguaggio c" => Some(CodeLanguage::C),
        "c_posix" | "c-posix" | "c posix" | "posix" | "posix c" => Some(CodeLanguage::CPosix),
        "cpp" | "c++" | "cxx" => Some(CodeLanguage::Cpp),
        "java" => Some(CodeLanguage::Java),
        "javascript" | "js" | "node" | "nodejs" => Some(CodeLanguage::Javascript),
        "sql" | "mysql" | "sqlite" | "postgresql" | "postgres" => Some(CodeLanguage::Sql),
        "php" => Some(CodeLanguage::Php),
        "html" | "css" | "html/css" | "html_css" | "html-css" => Some(CodeLanguage::HtmlCss),
        _ => None,
    }
}

pub fn detect_code_language_from_snippet(snippet: &str) -> Option<CodeLanguage> {
    let low = snippet.to_ascii_lowercase();
    if low.contains("select ") && low.contains(" from ")
        || low.contains("create table")
        || low.contains("insert into")
    {
        return Some(CodeLanguage::Sql);
    }
    if low.contains("<?php") || (low.contains("$_") && low.contains(';')) {
        return Some(CodeLanguage::Php);
    }
    if low.contains("#include <iostream>")
        || low.contains("std::")
        || low.contains("cout <<")
        || low.contains("cin >>")
        || low.contains("using namespace std")
    {
        return Some(CodeLanguage::Cpp);
    }
    if low.contains("#include <unistd.h>")
        || low.contains("#include <sys/wait.h>")
        || low.contains("fork(")
        || low.contains("pthread_create(")
    {
        return Some(CodeLanguage::CPosix);
    }
    if low.contains("#include <stdio.h>")
        || low.contains("#include <stdlib.h>")
        || low.contains("printf(")
        || low.contains("scanf(")
    {
        return Some(CodeLanguage::C);
    }
    if low.contains("#include") {
        return Some(CodeLanguage::Cpp);
    }
    if low.contains("public static void main")
        || low.contains("system.out.println")
        || low.contains("public class ")
    {
        return Some(CodeLanguage::Java);
    }
    if low.contains("<html") || low.contains("<div") || low.contains("<!doctype html") {
        return Some(CodeLanguage::HtmlCss);
    }
    if low.contains("console.log") || low.contains("function ") || low.contains("const ") {
        return Some(CodeLanguage::Javascript);
    }
    if low.contains("def ") || low.contains("elif ") || low.contains("print(") {
        return Some(CodeLanguage::Python);
    }
    None
}

fn detect_code_language_from_prompt(prompt: &str) -> Option<CodeLanguage> {
    let low = prompt.to_ascii_lowercase();
    if low.contains("python") {
        Some(CodeLanguage::Python)
    } else if low.contains("c++") || low.contains("cpp") {
        Some(CodeLanguage::Cpp)
    } else if low.contains("c posix") || low.contains("fork(") || low.contains("processi in c") {
        Some(CodeLanguage::CPosix)
    } else if low.contains("linguaggio c")
        || low.contains("in c ")
        || low.contains("in c,")
        || low.contains("in c.")
        || low.contains("codice c ")
        || low.contains("programma c ")
    {
        Some(CodeLanguage::C)
    } else if low.contains("javascript") {
        Some(CodeLanguage::Javascript)
    } else if low.contains("java") {
        Some(CodeLanguage::Java)
    } else if low.contains("sql") || low.contains("query") {
        Some(CodeLanguage::Sql)
    } else if low.contains("php") {
        Some(CodeLanguage::Php)
    } else if low.contains("html") || low.contains("css") {
        Some(CodeLanguage::HtmlCss)
    } else {
        None
    }
}

fn parse_bool_it(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "si" | "sì" | "yes" | "true" | "1" => Some(true),
        "no" | "false" | "0" => Some(false),
        _ => None,
    }
}

fn parse_points_token(raw: &str) -> Option<f64> {
    let cleaned = raw
        .trim()
        .to_ascii_lowercase()
        .replace("punti", "")
        .replace("punto", "")
        .replace("pts", "")
        .replace("pt.", "")
        .replace("pt", "")
        .replace("p.", "")
        .replace(',', ".")
        .trim()
        .to_string();
    cleaned.parse::<f64>().ok().filter(|v| *v > 0.0 && *v <= 500.0)
}

#[derive(Debug)]
struct QuestionBlock {
    header_raw: String,
    lines: Vec<String>,
}

fn strip_markdown_emphasis(s: &str) -> &str {
    let t = s.trim();
    if let Some(inner) = t.strip_prefix("**").and_then(|x| x.strip_suffix("**")) {
        return inner.trim();
    }
    if let Some(inner) = t.strip_prefix("__").and_then(|x| x.strip_suffix("__")) {
        return inner.trim();
    }
    t
}

fn is_grid_heading(text: &str) -> bool {
    let trimmed = text.trim();
    let is_md_heading = trimmed.starts_with('#');
    let clean = strip_markdown_emphasis(trimmed.trim_start_matches('#').trim())
        .trim_end_matches(':')
        .to_ascii_lowercase();
    if is_md_heading {
        clean.starts_with("griglia di valutazione")
            || clean == "griglia"
            || clean.starts_with("tabella di valutazione")
            || clean.starts_with("criteri di valutazione")
    } else {
        clean == "griglia di valutazione"
            || clean == "tabella di valutazione"
            || clean == "criteri di valutazione"
    }
}

/// Detects natural question header lines when a document does not use `## ` headings.
fn detect_natural_question_header(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('|') || trimmed.starts_with("- ") || trimmed.starts_with("* ") {
        return None;
    }

    // Markdown headings ## / ### / ####
    if let Some(rest) = trimmed
        .strip_prefix("#### ")
        .or_else(|| trimmed.strip_prefix("### "))
        .or_else(|| trimmed.strip_prefix("## "))
    {
        let clean = strip_markdown_emphasis(rest.trim());
        let low = clean.to_ascii_lowercase();
        // Do not treat subsection headings like `### Soluzione` or `### Griglia` as new questions
        if matches!(
            low.trim_end_matches(':'),
            "soluzione"
                | "risposta modello"
                | "risposta corretta"
                | "griglia"
                | "criteri"
                | "rubrica"
                | "template"
                | "codice iniziale"
        ) {
            return None;
        }
        return Some(clean.to_string());
    }

    let unwrapped = strip_markdown_emphasis(trimmed);
    let was_bold = unwrapped.len() < trimmed.len();
    let low = unwrapped.to_ascii_lowercase();

    // Explicit Italian prefixes: "Domanda 1:", "Quesito 2 -", "Esercizio 3."
    for prefix in ["domanda ", "quesito ", "esercizio ", "problema ", "parte "] {
        if let Some(after) = low.strip_prefix(prefix) {
            if after
                .trim_start()
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit())
            {
                return Some(unwrapped.to_string());
            }
        }
    }

    // Numbered question line: `1. Testo...` or `1) Testo...` (accept if bold, or ends with `?`, or has points, or long enough and not a sub-option)
    let bytes = unwrapped.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i <= 2 && i < bytes.len() && (bytes[i] == b'.' || bytes[i] == b')') {
        let rest = unwrapped[i + 1..].trim();
        if !rest.is_empty() {
            let has_meta = rest.contains('[') && rest.contains(']')
                || extract_trailing_points(rest).is_some();
            if was_bold || has_meta || rest.ends_with('?') || rest.len() >= 18 {
                return Some(unwrapped.to_string());
            }
        }
    }

    None
}

pub fn parse_exam_markdown(md: &str) -> Result<ExamImportPreview, AppError> {
    parse_exam_markdown_with_profile(md, &AiImportProfile::default())
}

pub fn parse_exam_markdown_with_profile(
    md: &str,
    profile: &AiImportProfile,
) -> Result<ExamImportPreview, AppError> {
    let normalized_newlines = md.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized_newlines.lines().collect();

    // Check if the document already uses standard `## ` question headings
    let has_h2_questions = {
        let mut fence = false;
        let mut found = false;
        for l in &lines {
            let ts = l.trim_start();
            if ts.starts_with("```") {
                fence = !fence;
                continue;
            }
            if !fence {
                if let Some(rest) = ts.strip_prefix("## ") {
                    if !is_grid_heading(rest) {
                        found = true;
                        break;
                    }
                }
            }
        }
        found
    };

    let mut warnings = Vec::new();
    let mut title = String::new();
    let mut subject = String::new();
    let mut duration_minutes: i64 = 60;
    let mut pass_threshold_pct: f64 = 60.0;
    let mut grade_rounding: f64 = 0.25;
    let mut shuffle_questions = false;
    let mut shuffle_options = false;

    let mut blocks: Vec<QuestionBlock> = Vec::new();
    let mut grid_lines: Vec<String> = Vec::new();
    let mut in_grid_section = false;
    let mut in_code_fence = false;
    let mut in_frontmatter = false;

    for (line_idx, raw_line) in lines.iter().enumerate() {
        let trimmed_start = raw_line.trim_start();

        // Optional YAML frontmatter at top of Markdown
        if line_idx == 0 && trimmed_start.trim() == "---" {
            in_frontmatter = true;
            continue;
        }
        if in_frontmatter {
            if trimmed_start.trim() == "---" {
                in_frontmatter = false;
            } else {
                let norm = normalize_prose_line(raw_line);
                if let Some((k, v)) = norm.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim().trim_matches('"').trim_matches('\'');
                    if matches!(key.as_str(), "title" | "titolo") && title.is_empty() {
                        title = val.to_string();
                    } else {
                        parse_metadata_line(
                            &norm,
                            &mut subject,
                            &mut duration_minutes,
                            &mut pass_threshold_pct,
                            &mut grade_rounding,
                            &mut shuffle_questions,
                            &mut shuffle_options,
                        );
                    }
                }
            }
            continue;
        }

        if trimmed_start.starts_with("```") {
            in_code_fence = !in_code_fence;
            if in_grid_section {
                grid_lines.push((*raw_line).to_string());
            } else if let Some(last) = blocks.last_mut() {
                last.lines.push((*raw_line).to_string());
            }
            continue;
        }

        if !in_code_fence {
            let norm = normalize_prose_line(raw_line);
            let t = norm.trim();

            if t.is_empty() {
                if in_grid_section {
                    grid_lines.push(String::new());
                } else if let Some(last) = blocks.last_mut() {
                    last.lines.push(String::new());
                }
                continue;
            }

            if let Some(rest) = t.strip_prefix("# ") {
                if title.is_empty() {
                    title = strip_markdown_emphasis(rest.trim()).to_string();
                }
                continue;
            }

            if is_grid_heading(t) {
                in_grid_section = true;
                continue;
            }

            if has_h2_questions {
                if let Some(rest) = t.strip_prefix("## ") {
                    in_grid_section = false;
                    blocks.push(QuestionBlock {
                        header_raw: strip_markdown_emphasis(rest.trim()).to_string(),
                        lines: Vec::new(),
                    });
                    continue;
                }
            } else if let Some(header) = detect_natural_question_header(t) {
                in_grid_section = false;
                blocks.push(QuestionBlock {
                    header_raw: header,
                    lines: Vec::new(),
                });
                continue;
            }

            if in_grid_section {
                grid_lines.push(norm);
                continue;
            }

            if blocks.is_empty() {
                let low = t.to_ascii_lowercase();
                if low.contains("materia:")
                    || low.contains("durata:")
                    || low.contains("sufficienza:")
                    || low.contains("arrotondamento:")
                    || low.contains("subject:")
                    || low.contains("duration:")
                {
                    parse_metadata_line(
                        t,
                        &mut subject,
                        &mut duration_minutes,
                        &mut pass_threshold_pct,
                        &mut grade_rounding,
                        &mut shuffle_questions,
                        &mut shuffle_options,
                    );
                } else if title.is_empty() && t.len() <= 120 {
                    title = strip_markdown_emphasis(t).to_string();
                }
                continue;
            }

            if let Some(last) = blocks.last_mut() {
                last.lines.push(norm);
            }
        } else if in_grid_section {
            grid_lines.push((*raw_line).to_string());
        } else if let Some(last) = blocks.last_mut() {
            last.lines.push((*raw_line).to_string());
        }
    }

    if title.is_empty() {
        title = "Verifica importata".to_string();
        warnings.push(
            "Titolo principale (# Titolo) mancante: impostato “Verifica importata”.".to_string(),
        );
    }

    if blocks.is_empty() {
        return Err(AppError::Validation(
            "Nessuna domanda riconosciuta dal parser rapido. Prova la modalità “Interpreta con AI (safegrade-docente)” oppure usa domande numerate (`1. ...` / `## 1. ...`).".to_string(),
        ));
    }

    let mut questions = Vec::with_capacity(blocks.len());
    for (idx, block) in blocks.into_iter().enumerate() {
        let q_num = idx + 1;
        let q = parse_question_block(q_num, &block.header_raw, &block.lines, profile, &mut warnings)?;
        questions.push(q);
    }

    let mut grading_grid = ExamGradingGrid {
        pass_threshold_pct,
        grade_rounding,
        ..ExamGradingGrid::default()
    };

    if !grid_lines.is_empty() {
        if let Ok(grid_preview) = parse_grid_sections(&grid_lines) {
            warnings.extend(grid_preview.warnings);
            if let Some(parsed_grid) = grid_preview.grading_grid {
                grading_grid = parsed_grid;
                grading_grid.pass_threshold_pct = pass_threshold_pct;
                grading_grid.grade_rounding = grade_rounding;
            }
            apply_criteria_map(&mut questions, grid_preview.question_criteria, &mut warnings);
        }
    }

    Ok(ExamImportPreview {
        exam: SaveExamInput {
            id: None,
            title,
            subject,
            duration_minutes,
            pass_threshold_pct,
            grade_rounding,
            shuffle_questions,
            shuffle_options,
            lock_sections: false,
            render_prompt_code_as_image: false,
            grading_grid,
            questions,
        },
        warnings,
        extracted_source: md.to_string(),
        used_ai: false,
    })
}

fn parse_metadata_line(
    line: &str,
    subject: &mut String,
    duration_minutes: &mut i64,
    pass_threshold_pct: &mut f64,
    grade_rounding: &mut f64,
    shuffle_questions: &mut bool,
    shuffle_options: &mut bool,
) {
    let cleaned_line = line.replace("**", "");
    for part in cleaned_line.split(['|', ';']) {
        let Some((k, v)) = part.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "materia" | "subject" | "disciplina" => *subject = val.to_string(),
            "durata" | "duration" | "tempo" => {
                let digits: String = val
                    .chars()
                    .skip_while(|c| !c.is_ascii_digit())
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if let Ok(mins) = digits.parse::<i64>() {
                    if mins > 0 {
                        *duration_minutes = mins;
                    }
                }
            }
            "sufficienza" | "soglia" => {
                let cleaned = val.trim_end_matches('%').replace(',', ".").trim().to_string();
                if let Ok(pct) = cleaned.parse::<f64>() {
                    if (1.0..=99.0).contains(&pct) {
                        *pass_threshold_pct = pct;
                    }
                }
            }
            "arrotondamento" | "rounding" => {
                if let Ok(step) = val.replace(',', ".").parse::<f64>() {
                    if step > 0.0 && step <= 1.0 {
                        *grade_rounding = step;
                    }
                }
            }
            "mescola domande" => {
                if let Some(b) = parse_bool_it(val) {
                    *shuffle_questions = b;
                }
            }
            "mescola opzioni" => {
                if let Some(b) = parse_bool_it(val) {
                    *shuffle_options = b;
                }
            }
            _ => {}
        }
    }
}

fn strip_leading_question_number(s: &str) -> &str {
    let trimmed = s.trim();
    let low = trimmed.to_ascii_lowercase();
    for prefix in ["domanda ", "quesito ", "esercizio ", "problema "] {
        if low.starts_with(prefix) {
            let rest = trimmed[prefix.len()..].trim_start();
            let bytes = rest.as_bytes();
            let mut i = 0;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i > 0 {
                let after = rest[i..].trim_start();
                let stripped = after
                    .strip_prefix(':')
                    .or_else(|| after.strip_prefix('.'))
                    .or_else(|| after.strip_prefix(')'))
                    .or_else(|| after.strip_prefix('-'))
                    .unwrap_or(after);
                return stripped.trim();
            }
        }
    }

    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i < bytes.len() && (bytes[i] == b'.' || bytes[i] == b')') {
        return trimmed[i + 1..].trim();
    }
    trimmed
}

fn extract_trailing_points(text: &str) -> Option<(String, f64)> {
    // Matches trailing `(4 pt)`, `(4 punti)`, `[4pt]`, `[punti 4]`, `- 4 punti`
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let Some(o) = text.rfind(open) {
            if let Some(c_rel) = text[o..].rfind(close) {
                let end_idx = o + c_rel + 1;
                if text[end_idx..].trim().is_empty() {
                    let inner = &text[o + 1..o + c_rel];
                    if let Some(pts) = parse_points_token(inner) {
                        return Some((text[..o].trim().to_string(), pts));
                    }
                }
            }
        }
    }
    if let Some((head, tail)) = text.rsplit_once(" - ") {
        if let Some(pts) = parse_points_token(tail) {
            return Some((head.trim().to_string(), pts));
        }
    }
    None
}

fn parse_question_header(
    q_num: usize,
    header_raw: &str,
    warnings: &mut Vec<String>,
) -> (String, Option<QuestionType>, Option<CodeLanguage>, Option<f64>) {
    let mut title_part = header_raw.trim();
    let mut meta_part = "";

    if let Some(open_idx) = header_raw.rfind('[') {
        if let Some(close_rel) = header_raw[open_idx..].rfind(']') {
            let candidate = header_raw[open_idx + 1..open_idx + close_rel].trim();
            let low = candidate.to_ascii_lowercase();
            let looks_like_meta = candidate.contains('|')
                || parse_points_token(candidate).is_some()
                || low.contains("chiusa")
                || low.contains("aperta")
                || low.contains("codice")
                || low.contains("closed")
                || low.contains("open")
                || low.contains("code");
            if looks_like_meta {
                meta_part = candidate;
                title_part = header_raw[..open_idx].trim();
            }
        }
    }

    let mut q_type: Option<QuestionType> = None;
    let mut code_language: Option<CodeLanguage> = None;
    let mut max_points: Option<f64> = None;

    if !meta_part.is_empty() {
        for token in meta_part.split('|') {
            let t = token.trim();
            let lower = t.to_ascii_lowercase();
            if let Some(pt) = parse_points_token(t) {
                max_points = Some(pt);
            } else if lower == "chiusa" || lower == "closed" || lower == "multipla" {
                q_type = Some(QuestionType::Closed);
            } else if lower == "aperta" || lower == "open" {
                q_type = Some(QuestionType::Open);
            } else if let Some(lang_raw) = lower
                .strip_prefix("codice:")
                .or_else(|| lower.strip_prefix("code:"))
            {
                q_type = Some(QuestionType::Code);
                code_language = normalize_language_alias(lang_raw);
                if code_language.is_none() {
                    warnings.push(format!(
                        "Domanda {q_num}: linguaggio “{}” non riconosciuto; impostato Python.",
                        lang_raw.trim()
                    ));
                    code_language = Some(CodeLanguage::Python);
                }
            } else if lower == "codice" || lower == "code" {
                q_type = Some(QuestionType::Code);
                code_language = Some(CodeLanguage::Python);
                warnings.push(format!(
                    "Domanda {q_num}: linguaggio codice non specificato; impostato Python."
                ));
            }
        }
    }

    let mut prompt_title = strip_leading_question_number(title_part).to_string();
    if max_points.is_none() {
        if let Some((clean_title, pts)) = extract_trailing_points(&prompt_title) {
            prompt_title = clean_title;
            max_points = Some(pts);
        }
    }

    (prompt_title, q_type, code_language, max_points)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QuestionSubSection {
    Prompt,
    Template,
    Rubric,
    Solution,
}

#[derive(Debug)]
struct ParsedOption {
    text: String,
    explicit_correct: bool,
    was_bold: bool,
    letter: Option<char>,
}

fn parse_any_option(trimmed: &str) -> Option<ParsedOption> {
    // 1. Standard Markdown checkbox `- [ ]` / `- [x]` / `* [x]`
    if let Some((correct, text)) = parse_checkbox_option(trimmed) {
        let was_bold = text.starts_with("**") && text.ends_with("**") && text.len() > 4;
        return Some(ParsedOption {
            text: strip_option_correct_markers(strip_markdown_emphasis(&text)).0,
            explicit_correct: correct,
            was_bold,
            letter: None,
        });
    }

    // 2. Lettered option: `A) testo`, `a) testo`, `A. testo`, `- A) testo`, `**B) testo**`
    let unbullet = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .unwrap_or(trimmed)
        .trim();
    let unwrapped = strip_markdown_emphasis(unbullet);
    let was_outer_bold = unwrapped.len() < unbullet.len();

    let chars: Vec<char> = unwrapped.chars().collect();
    if chars.len() >= 3
        && chars[0].is_ascii_alphabetic()
        && matches!(chars[1], ')' | '.' | '-')
        && chars[2].is_whitespace()
    {
        let letter = chars[0].to_ascii_uppercase();
        if ('A'..='H').contains(&letter) {
            let raw_body: String = chars[2..].iter().collect();
            let raw_body = raw_body.trim();
            let inner_unwrapped = strip_markdown_emphasis(raw_body);
            let was_bold = was_outer_bold || inner_unwrapped.len() < raw_body.len();
            let (clean_text, marker_correct) = strip_option_correct_markers(inner_unwrapped);
            if !clean_text.is_empty() {
                return Some(ParsedOption {
                    text: clean_text,
                    explicit_correct: marker_correct,
                    was_bold,
                    letter: Some(letter),
                });
            }
        }
    }

    None
}

fn strip_option_correct_markers(raw: &str) -> (String, bool) {
    let mut s = raw.trim().to_string();
    let mut is_correct = false;

    for marker in [
        "(corretta)",
        "[corretta]",
        "(esatta)",
        "[esatta]",
        "(giusta)",
        "[v]",
        "[x]",
        "✓",
        "✅",
    ] {
        let low = s.to_ascii_lowercase();
        if low.ends_with(marker) {
            let cut = s.len() - marker.len();
            s = s[..cut].trim().to_string();
            is_correct = true;
        }
    }

    if let Some(rest) = s.strip_prefix('*') {
        if !rest.starts_with('*') && !rest.trim().is_empty() {
            s = rest.trim().to_string();
            is_correct = true;
        }
    }
    if let Some(rest) = s.strip_suffix('*') {
        if !rest.ends_with('*') && !rest.trim().is_empty() {
            s = rest.trim().to_string();
            is_correct = true;
        }
    }

    (s, is_correct)
}

fn parse_correct_answer_key_line(trimmed: &str) -> Option<Vec<char>> {
    let clean = strip_markdown_emphasis(trimmed);
    let rest = strip_label_ci(
        clean,
        &[
            "risposta corretta:",
            "risposta esatta:",
            "risposta giusta:",
            "opzione corretta:",
            "corretta:",
            "answer:",
        ],
    )?;
    let letters: Vec<char> = rest
        .split([',', ';', ' '])
        .filter_map(|tok| {
            let t = tok.trim().trim_end_matches([')', '.']);
            let mut cs = t.chars();
            let first = cs.next()?;
            if cs.next().is_none() && first.is_ascii_alphabetic() {
                let up = first.to_ascii_uppercase();
                if ('A'..='H').contains(&up) {
                    return Some(up);
                }
            }
            None
        })
        .collect();
    if letters.is_empty() {
        None
    } else {
        Some(letters)
    }
}

fn parse_question_block(
    q_num: usize,
    header_raw: &str,
    lines: &[String],
    profile: &AiImportProfile,
    warnings: &mut Vec<String>,
) -> Result<SaveQuestionInput, AppError> {
    let (header_prompt, mut explicit_type, mut code_language, mut max_points_opt) =
        parse_question_header(q_num, header_raw, warnings);

    let mut prompt_lines: Vec<String> = Vec::new();
    if !header_prompt.is_empty() {
        prompt_lines.push(header_prompt);
    }
    let mut parsed_options: Vec<ParsedOption> = Vec::new();
    let mut key_correct_letters: Vec<char> = Vec::new();
    let mut template_lines: Vec<String> = Vec::new();
    let mut rubric_lines: Vec<String> = Vec::new();
    let mut rubric_criteria: Vec<RubricCriterion> = Vec::new();
    let mut solution_lines: Vec<String> = Vec::new();
    let mut fence_lang_seen: Option<CodeLanguage> = None;

    let mut section = QuestionSubSection::Prompt;
    let mut in_fence = false;

    for raw in lines {
        let trimmed = raw.trim();
        if trimmed.starts_with("```") {
            if !in_fence {
                let lang_hint = trimmed.trim_start_matches('`').trim();
                if !lang_hint.is_empty() && fence_lang_seen.is_none() {
                    fence_lang_seen = normalize_language_alias(lang_hint);
                }
            }
            in_fence = !in_fence;
            match section {
                QuestionSubSection::Prompt => prompt_lines.push(raw.clone()),
                QuestionSubSection::Template => template_lines.push(raw.clone()),
                QuestionSubSection::Rubric => rubric_lines.push(raw.clone()),
                QuestionSubSection::Solution => solution_lines.push(raw.clone()),
            }
            continue;
        }

        if !in_fence {
            let label_clean = strip_markdown_emphasis(trimmed.trim_start_matches('#').trim());

            if max_points_opt.is_none() {
                if let Some(rest) = strip_label_ci(label_clean, &["punti:", "punteggio:"]) {
                    if let Some(pt) = parse_points_token(rest) {
                        max_points_opt = Some(pt);
                        continue;
                    }
                }
            }

            if let Some(rest) = strip_label_ci(
                label_clean,
                &["template:", "codice iniziale:", "starter code:"],
            ) {
                section = QuestionSubSection::Template;
                if !rest.is_empty() {
                    template_lines.push(rest.to_string());
                }
                continue;
            }
            if let Some(rest) =
                strip_label_ci(label_clean, &["griglia:", "rubrica:", "criteri:"])
            {
                section = QuestionSubSection::Rubric;
                if !rest.is_empty() {
                    if let Some(crit) = parse_criterion_line(rest, rubric_criteria.len() + 1) {
                        rubric_criteria.push(crit);
                    }
                    rubric_lines.push(rest.to_string());
                }
                continue;
            }
            if let Some(letters) = parse_correct_answer_key_line(trimmed) {
                key_correct_letters.extend(letters);
                continue;
            }
            if let Some(rest) = strip_label_ci(
                label_clean,
                &["soluzione:", "risposta modello:", "modello:", "soluzione proposta:"],
            ) {
                section = QuestionSubSection::Solution;
                if !rest.is_empty() {
                    solution_lines.push(rest.to_string());
                }
                continue;
            }

            if section == QuestionSubSection::Prompt {
                if let Some(opt) = parse_any_option(trimmed) {
                    parsed_options.push(opt);
                    continue;
                }
            }

            if section == QuestionSubSection::Rubric {
                let lower = trimmed.to_ascii_lowercase();
                if lower.starts_with("- ") || lower.starts_with("* ") {
                    let body = trimmed[2..].trim();
                    if let Some(crit) = parse_criterion_line(body, rubric_criteria.len() + 1) {
                        rubric_criteria.push(crit);
                    }
                }
                rubric_lines.push(raw.clone());
                continue;
            }
        }

        match section {
            QuestionSubSection::Prompt => prompt_lines.push(raw.clone()),
            QuestionSubSection::Template => template_lines.push(raw.clone()),
            QuestionSubSection::Rubric => rubric_lines.push(raw.clone()),
            QuestionSubSection::Solution => solution_lines.push(raw.clone()),
        }
    }

    let prompt_md = prompt_lines.join("\n").trim().to_string();
    let starter_code_raw = strip_fences(&template_lines.join("\n"));
    let starter_code = if starter_code_raw.is_empty() {
        None
    } else {
        Some(starter_code_raw)
    };
    let reference_solution = strip_fences(&solution_lines.join("\n"));

    // Auto-infer question type when `[tipo]` tag was omitted
    let q_type = match explicit_type.take() {
        Some(t) => t,
        None => {
            if parsed_options.len() >= 2 {
                QuestionType::Closed
            } else if starter_code.is_some()
                || fence_lang_seen.is_some()
                || looks_like_coding_prompt(&prompt_md)
            {
                if code_language.is_none() {
                    code_language = fence_lang_seen
                        .clone()
                        .or_else(|| detect_code_language_from_prompt(&prompt_md))
                        .or_else(|| detect_code_language_from_snippet(&reference_solution))
                        .or(Some(CodeLanguage::Python));
                }
                QuestionType::Code
            } else {
                QuestionType::Open
            }
        }
    };

    let max_points = match max_points_opt {
        Some(p) => p,
        None => {
            if !rubric_criteria.is_empty() {
                let crit_sum: f64 = rubric_criteria.iter().map(|c| c.max_points).sum();
                if crit_sum > 0.0 {
                    crit_sum
                } else {
                    warnings.push(format!(
                        "Domanda {q_num}: punteggio non specificato; impostato 2 punti."
                    ));
                    2.0
                }
            } else {
                warnings.push(format!(
                    "Domanda {q_num}: punteggio non specificato; impostato 2 punti."
                ));
                2.0
            }
        }
    };

    if q_type == QuestionType::Closed {
        let any_explicit = parsed_options.iter().any(|o| o.explicit_correct);
        let all_bold = !parsed_options.is_empty() && parsed_options.iter().all(|o| o.was_bold);

        let mut options = Vec::with_capacity(parsed_options.len());
        let mut correct_option_indices = Vec::new();
        for (idx, opt) in parsed_options.into_iter().enumerate() {
            let letter_hit = opt
                .letter
                .is_some_and(|l| key_correct_letters.contains(&l));
            let bold_hit =
                !any_explicit && key_correct_letters.is_empty() && profile.bold_means_correct && !all_bold && opt.was_bold;
            if opt.explicit_correct || letter_hit || bold_hit {
                correct_option_indices.push(idx);
            }
            options.push(opt.text);
        }

        if !rubric_criteria.is_empty() || !rubric_lines.join("").trim().is_empty() {
            warnings.push(format!(
                "Domanda {q_num}: è chiusa (valutazione tutto-o-niente); criteri e rubrica sono stati ignorati."
            ));
        }
        if options.len() < 2 {
            warnings.push(format!(
                "Domanda {q_num}: meno di 2 opzioni trovate per domanda chiusa."
            ));
        }
        if correct_option_indices.is_empty() {
            warnings.push(format!(
                "Domanda {q_num}: nessuna opzione corretta contrassegnata."
            ));
        }
        return Ok(SaveQuestionInput {
            id: None,
            q_type,
            prompt_md,
            options,
            correct_option_indices,
            code_language: None,
            starter_code: None,
            allow_code_run: false,
            code_setup_script: String::new(),
            sample_stdin: String::new(),
            max_points,
            rubric: String::new(),
            rubric_criteria: Vec::new(),
            reference_solution,
            variant_group_id: String::new(),
            variant_label: String::new(),
        });
    }

    if q_type == QuestionType::Code && code_language.is_none() {
        code_language = fence_lang_seen
            .or_else(|| detect_code_language_from_prompt(&prompt_md))
            .or(Some(CodeLanguage::Python));
    }

    if !rubric_criteria.is_empty() {
        let sum: f64 = rubric_criteria.iter().map(|c| c.max_points).sum();
        if (sum - max_points).abs() > 0.01 {
            warnings.push(format!(
                "Domanda {q_num}: la somma dei criteri ({sum:.2} pt) non coincide con il punteggio massimo ({max_points:.2} pt)."
            ));
        }
    }

    let allow_code_run = q_type == QuestionType::Code;
    Ok(SaveQuestionInput {
        id: None,
        q_type,
        prompt_md,
        options: Vec::new(),
        correct_option_indices: Vec::new(),
        code_language,
        starter_code,
        allow_code_run,
        code_setup_script: String::new(),
        sample_stdin: String::new(),
        max_points,
        rubric: rubric_lines.join("\n").trim().to_string(),
        rubric_criteria,
        reference_solution,
        variant_group_id: String::new(),
        variant_label: String::new(),
    })
}

fn looks_like_coding_prompt(prompt: &str) -> bool {
    let low = prompt.to_ascii_lowercase();
    let cue = low.contains("scrivi una funzione")
        || low.contains("scrivi un programma")
        || low.contains("scrivi una query")
        || low.contains("scrivi il codice")
        || low.contains("implementa la funzione")
        || low.contains("implementa una classe")
        || low.contains("completa il codice");
    cue || (low.contains("```") && detect_code_language_from_prompt(&low).is_some())
}

fn strip_label_ci<'a>(line: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    let lower = line.to_ascii_lowercase();
    for p in prefixes {
        if lower.starts_with(p) {
            return Some(line[p.len()..].trim());
        }
    }
    None
}

fn parse_checkbox_option(trimmed: &str) -> Option<(bool, String)> {
    let body = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))?
        .trim();
    if let Some(rest) = body.strip_prefix("[ ]") {
        Some((false, rest.trim().to_string()))
    } else if let Some(rest) = body
        .strip_prefix("[x]")
        .or_else(|| body.strip_prefix("[X]"))
    {
        Some((true, rest.trim().to_string()))
    } else {
        None
    }
}

fn parse_criterion_line(body: &str, idx: usize) -> Option<RubricCriterion> {
    let cleaned = body.trim().trim_start_matches(['-', '*']).trim();
    if cleaned.is_empty() {
        return None;
    }

    let (head, desc) = match cleaned.split_once(':') {
        Some((h, d)) => (h.trim(), d.trim().to_string()),
        None => (cleaned, String::new()),
    };

    let (label, pts) = extract_points_in_brackets(head).unwrap_or((head.to_string(), 0.0));
    let label = strip_markdown_emphasis(&label).to_string();
    if label.is_empty() {
        return None;
    }
    Some(RubricCriterion {
        id: format!("crit_{idx}"),
        label,
        max_points: pts,
        description: desc,
    })
}

fn extract_points_in_brackets(text: &str) -> Option<(String, f64)> {
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let Some(o) = text.rfind(open) {
            if let Some(c_rel) = text[o..].rfind(close) {
                let inner = &text[o + 1..o + c_rel];
                if let Some(pts) = parse_points_token(inner) {
                    let label = text[..o].trim().to_string();
                    return Some((label, pts));
                }
            }
        }
    }
    None
}

fn strip_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.starts_with("```") {
        return trimmed.to_string();
    }
    let mut lines: Vec<&str> = trimmed.lines().collect();
    if !lines.is_empty() && lines[0].trim_start().starts_with("```") {
        lines.remove(0);
    }
    if !lines.is_empty() && lines.last().is_some_and(|l| l.trim().starts_with("```")) {
        lines.pop();
    }
    lines.join("\n").trim().to_string()
}

pub fn parse_grid_markdown(md: &str) -> Result<GridImportPreview, AppError> {
    let normalized = md.replace("\r\n", "\n");
    let lines: Vec<String> = normalized
        .lines()
        .map(normalize_prose_line)
        .collect();
    parse_grid_sections(&lines)
}

fn parse_grid_sections(lines: &[String]) -> Result<GridImportPreview, AppError> {
    let mut warnings = Vec::new();
    let mut grid = ExamGradingGrid::default();
    let mut has_grid_meta = false;
    let mut question_criteria: HashMap<usize, Vec<RubricCriterion>> = HashMap::new();
    let mut current_q: Option<usize> = None;
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        if let Some(heading_raw) = trimmed
            .strip_prefix("### ")
            .or_else(|| trimmed.strip_prefix("## "))
        {
            let h = strip_markdown_emphasis(heading_raw.trim());
            let lower = h.to_ascii_lowercase();
            if lower.starts_with("griglia") {
                current_q = None;
                has_grid_meta = true;
            } else if let Some(q_num) = parse_question_number_from_heading(h) {
                current_q = Some(q_num);
            }
            i += 1;
            continue;
        }

        if trimmed.starts_with('|') {
            let mut table_block = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with('|') {
                table_block.push(lines[i].trim().to_string());
                i += 1;
            }
            parse_grid_markdown_table(
                &table_block,
                &mut grid,
                &mut has_grid_meta,
                &mut question_criteria,
                &mut warnings,
            );
            continue;
        }

        if let Some(q_num) = current_q {
            if trimmed.starts_with("- ") || trimmed.starts_with("* ") {
                let entry = question_criteria.entry(q_num).or_default();
                if let Some(crit) = parse_criterion_line(trimmed[2..].trim(), entry.len() + 1) {
                    entry.push(crit);
                }
            }
            i += 1;
            continue;
        }

        let lower = trimmed.to_ascii_lowercase();
        if let Some((k, v)) = trimmed.replace("**", "").split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match key.as_str() {
                "modalita voto" | "modalità voto" | "scala" => {
                    has_grid_meta = true;
                    let v_low = val.to_ascii_lowercase();
                    if v_low.contains("fasc") || v_low.contains("band") {
                        grid.scale_mode = ScaleMode::Bands;
                    } else {
                        grid.scale_mode = ScaleMode::Formula;
                    }
                }
                "passo parziali" | "passo" => {
                    has_grid_meta = true;
                    if let Ok(step) = val.replace(',', ".").parse::<f64>() {
                        if step > 0.0 && step <= 2.0 {
                            grid.partial_step = step;
                        }
                    }
                }
                "linee guida" | "criteri generali" => {
                    has_grid_meta = true;
                    grid.general_guidelines = val.to_string();
                }
                _ if !lower.starts_with('#') => {}
                _ => {}
            }
        }

        i += 1;
    }

    if !has_grid_meta && question_criteria.is_empty() {
        return Err(AppError::Validation(
            "Nessuna griglia valida trovata nel file selezionato.".to_string(),
        ));
    }

    Ok(GridImportPreview {
        grading_grid: if has_grid_meta { Some(grid) } else { None },
        question_criteria,
        warnings,
    })
}

fn parse_question_number_from_heading(heading: &str) -> Option<usize> {
    let cleaned = heading
        .trim()
        .trim_start_matches(|c: char| !c.is_ascii_digit());
    let digits: String = cleaned.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<usize>().ok().filter(|n| *n > 0)
}

fn parse_grid_markdown_table(
    rows: &[String],
    grid: &mut ExamGradingGrid,
    has_grid_meta: &mut bool,
    question_criteria: &mut HashMap<usize, Vec<RubricCriterion>>,
    warnings: &mut Vec<String>,
) {
    if rows.len() < 2 {
        return;
    }

    let split_row = |line: &str| -> Vec<String> {
        line.trim_matches('|')
            .split('|')
            .map(|c| c.trim().to_string())
            .collect()
    };

    let headers: Vec<String> = split_row(&rows[0])
        .into_iter()
        .map(|h| h.to_ascii_lowercase())
        .collect();
    if headers.is_empty() {
        return;
    }

    let data_start = if rows[1].contains("---") { 2 } else { 1 };
    if headers[0].contains("min") && headers.get(1).is_some_and(|h| h.contains("voto")) {
        let mut bands = Vec::new();
        for row_str in rows.iter().skip(data_start) {
            let cols = split_row(row_str);
            if cols.len() < 2 {
                continue;
            }
            let min_pct = cols[0]
                .trim_end_matches('%')
                .replace(',', ".")
                .trim()
                .parse::<f64>();
            let grade = cols[1].replace(',', ".").trim().parse::<f64>();
            if let (Ok(m), Ok(g)) = (min_pct, grade) {
                bands.push(GradeBand {
                    min_pct: m,
                    grade: g,
                    label: cols.get(2).cloned().unwrap_or_default(),
                });
            }
        }
        if !bands.is_empty() {
            bands.sort_by(|a, b| a.min_pct.total_cmp(&b.min_pct));
            grid.bands = bands;
            *has_grid_meta = true;
        }
    } else if headers[0].contains("domanda")
        && headers.get(1).is_some_and(|h| h.contains("criter"))
    {
        for row_str in rows.iter().skip(data_start) {
            let cols = split_row(row_str);
            if cols.len() < 3 {
                continue;
            }
            let Some(q_num) = parse_question_number_from_heading(&cols[0]) else {
                warnings.push(format!(
                    "Riga griglia ignorata: numero domanda “{}” non valido.",
                    cols[0]
                ));
                continue;
            };
            let pts = parse_points_token(&cols[2]).unwrap_or(0.0);
            let entry = question_criteria.entry(q_num).or_default();
            entry.push(RubricCriterion {
                id: format!("crit_{}", entry.len() + 1),
                label: cols[1].clone(),
                max_points: pts,
                description: cols.get(3).cloned().unwrap_or_default(),
            });
        }
    } else if headers[0].contains("livello")
        && headers.get(1).is_some_and(|h| h.contains("descriz"))
    {
        let mut descriptors = Vec::new();
        for row_str in rows.iter().skip(data_start) {
            let cols = split_row(row_str);
            if cols.len() >= 2 && !cols[0].is_empty() {
                descriptors.push(GridDescriptor {
                    level: cols[0].clone(),
                    description: cols[1].clone(),
                });
            }
        }
        if !descriptors.is_empty() {
            grid.descriptors = descriptors;
            *has_grid_meta = true;
        }
    }
}

fn apply_criteria_map(
    questions: &mut [SaveQuestionInput],
    criteria_map: HashMap<usize, Vec<RubricCriterion>>,
    warnings: &mut Vec<String>,
) {
    let mut keys: Vec<usize> = criteria_map.keys().copied().collect();
    keys.sort_unstable();
    for q_num in keys {
        let Some(criteria) = criteria_map.get(&q_num) else {
            continue;
        };
        if q_num == 0 || q_num > questions.len() {
            warnings.push(format!(
                "La griglia referenzia la domanda {q_num}, che non esiste nella verifica."
            ));
            continue;
        }
        let q = &mut questions[q_num - 1];
        if q.q_type == QuestionType::Closed {
            warnings.push(format!(
                "La domanda {q_num} è chiusa (tutto-o-niente): i criteri della griglia per questa domanda sono stati ignorati."
            ));
            continue;
        }
        q.rubric_criteria = criteria.clone();
        let sum: f64 = q.rubric_criteria.iter().map(|c| c.max_points).sum();
        if (sum - q.max_points).abs() > 0.01 {
            warnings.push(format!(
                "Domanda {q_num}: la somma dei criteri della griglia ({sum:.2} pt) differisce da max_points ({:.2} pt).",
                q.max_points
            ));
        }
    }
}

pub fn merge_grid_into_preview(
    exam: &mut SaveExamInput,
    grid_preview: GridImportPreview,
) -> Vec<String> {
    let mut warnings = grid_preview.warnings;
    if let Some(grid) = grid_preview.grading_grid {
        exam.grading_grid = grid;
        exam.pass_threshold_pct = exam.grading_grid.pass_threshold_pct;
        exam.grade_rounding = exam.grading_grid.grade_rounding;
    }
    apply_criteria_map(&mut exam.questions, grid_preview.question_criteria, &mut warnings);
    warnings
}

pub fn dynamic_fence(content: &str, lang: &str) -> String {
    let mut max_run = 2usize;
    let mut current = 0usize;
    for ch in content.chars() {
        if ch == '`' {
            current += 1;
            max_run = max_run.max(current);
        } else {
            current = 0;
        }
    }
    let ticks = "`".repeat(max_run + 1);
    format!("{ticks}{lang}\n{content}\n{ticks}")
}

pub fn export_exam_markdown(exam: &ExamDetail) -> String {
    let mut out = Vec::new();
    out.push(format!("# {}", exam.title));
    out.push(format!(
        "Materia: {} | Durata: {} min | Sufficienza: {}% | Arrotondamento: {} | Mescola domande: {} | Mescola opzioni: {}",
        exam.subject,
        exam.duration_minutes,
        exam.pass_threshold_pct,
        exam.grade_rounding,
        if exam.shuffle_questions { "si" } else { "no" },
        if exam.shuffle_options { "si" } else { "no" },
    ));
    out.push(String::new());

    for (idx, q) in exam.questions.iter().enumerate() {
        let num = idx + 1;
        let tag = match q.q_type {
            QuestionType::Closed => format!("chiusa | {}pt", q.max_points),
            QuestionType::Open => format!("aperta | {}pt", q.max_points),
            QuestionType::Code => {
                let lang = q
                    .code_language
                    .as_ref()
                    .map(|l| l.as_str())
                    .unwrap_or("python");
                format!("codice:{lang} | {}pt", q.max_points)
            }
        };

        let mut prompt_lines = q.prompt_md.lines();
        let first_line = prompt_lines.next().unwrap_or("");
        out.push(format!("## {num}. {first_line} [{tag}]"));
        for extra_line in prompt_lines {
            out.push(extra_line.to_string());
        }

        if q.q_type == QuestionType::Closed {
            for (opt_idx, opt) in q.options.iter().enumerate() {
                let mark = if q.correct_option_indices.contains(&opt_idx) {
                    "x"
                } else {
                    " "
                };
                out.push(format!("- [{mark}] {opt}"));
            }
        } else {
            let lang_tag = q
                .code_language
                .as_ref()
                .map(|l| l.as_str())
                .unwrap_or("");
            if let Some(ref starter) = q.starter_code {
                if !starter.trim().is_empty() {
                    out.push("Template:".to_string());
                    out.push(dynamic_fence(starter, lang_tag));
                }
            }
            if !q.rubric_criteria.is_empty() {
                out.push("Griglia:".to_string());
                for crit in &q.rubric_criteria {
                    if crit.description.trim().is_empty() {
                        out.push(format!("- {} ({}pt)", crit.label, crit.max_points));
                    } else {
                        out.push(format!(
                            "- {} ({}pt): {}",
                            crit.label, crit.max_points, crit.description
                        ));
                    }
                }
            } else if !q.rubric.trim().is_empty() {
                out.push(format!("Griglia: {}", q.rubric.trim()));
            }
            if !q.reference_solution.trim().is_empty() {
                out.push("Soluzione:".to_string());
                if q.q_type == QuestionType::Code {
                    out.push(dynamic_fence(&q.reference_solution, lang_tag));
                } else {
                    out.push(q.reference_solution.trim().to_string());
                }
            }
        }
        out.push(String::new());
    }

    out.push("## Griglia di Valutazione".to_string());
    out.push(format!(
        "Modalità voto: {}",
        match exam.grading_grid.scale_mode {
            ScaleMode::Formula => "formula",
            ScaleMode::Bands => "fasce",
        }
    ));
    out.push(format!(
        "Passo parziali: {}",
        exam.grading_grid.partial_step
    ));
    if !exam.grading_grid.general_guidelines.trim().is_empty() {
        out.push(format!(
            "Linee guida: {}",
            exam.grading_grid.general_guidelines.trim()
        ));
    }
    if !exam.grading_grid.bands.is_empty() {
        out.push(String::new());
        out.push("| Min % | Voto | Giudizio |".to_string());
        out.push("| --- | --- | --- |".to_string());
        for band in &exam.grading_grid.bands {
            out.push(format!(
                "| {} | {} | {} |",
                band.min_pct, band.grade, band.label
            ));
        }
    }
    if !exam.grading_grid.descriptors.is_empty() {
        out.push(String::new());
        out.push("| Livello | Descrizione |".to_string());
        out.push("| --- | --- |".to_string());
        for desc in &exam.grading_grid.descriptors {
            out.push(format!("| {} | {} |", desc.level, desc.description));
        }
    }

    out.join("\n")
}

pub fn ai_prompt_template() -> String {
    r#"Genera una verifica scolastica in formato Markdown compatibile con SafeGrade seguendo esattamente questa sintassi:

# Titolo della Verifica
Materia: Informatica | Durata: 50 min | Sufficienza: 60% | Arrotondamento: 0.25 | Mescola domande: no | Mescola opzioni: no

Regole obbligatorie:
1. Domande chiuse: `[chiusa | Xpt]` con opzioni `- [ ]` (errata) e `- [x]` (corretta). Le domande chiuse sono valutate tutto-o-niente senza punteggi parziali.
2. Domande aperte: `[aperta | Xpt]` con blocco `Griglia:` contenente criteri parziali nel formato `- Nome criterio (Ypt): descrizione` (la somma dei criteri deve coincidere con `Xpt`) e `Soluzione:`.
3. Domande di codice: `[codice:<linguaggio> | Xpt]` dove `<linguaggio>` è uno tra: `python`, `c`, `cpp`, `java`, `javascript`, `sql`, `php`, `html_css`. Includere `Template:` (opzionale), `Griglia:` con criteri parziali e `Soluzione:`.
4. Chiudere sempre con la sezione `## Griglia di Valutazione` indicando `Modalità voto: formula` (oppure `fasce`), `Passo parziali: 0.25`, `Linee guida: ...` e la tabella `| Min % | Voto | Giudizio |`.

Esempio compatto:
## 1. Testo domanda chiusa [chiusa | 2pt]
- [ ] Risposta errata
- [x] Risposta esatta

## 2. Testo domanda aperta [aperta | 4pt]
Griglia:
- Correttezza concettuale (2.5pt): Spiega il meccanismo senza errori.
- Chiarezza ed esempio (1.5pt): Fornisce un esempio coerente.
Soluzione: Risposta di riferimento.

## 3. Esercizio di programmazione [codice:python | 6pt]
Template:
```python
def risolvi(valori):
    pass
```
Griglia:
- Firma e tipo di ritorno (1.5pt): Parametri corretti.
- Logica principale (3.5pt): Calcolo corretto su input standard.
- Casi limite (1pt): Gestisce lista vuota.
Soluzione:
```python
def risolvi(valori):
    return sum(valori)
```

## Griglia di Valutazione
Modalità voto: formula
Passo parziali: 0.25
Linee guida: Punteggi parziali solo su domande aperte e codice; chiuse tutto-o-niente.

| Min % | Voto | Giudizio |
| --- | --- | --- |
| 0 | 2.0 | Gravemente insufficiente |
| 45 | 5.0 | Insufficiente |
| 60 | 6.0 | Sufficiente |
| 75 | 7.5 | Discreto / Buono |
| 90 | 9.0 | Ottimo |"#
        .to_string()
}

/// Helper used to strip extra Markdown emphasis/syntax when rendering plain labels.
pub fn strip_simple_markdown(raw: &str) -> String {
    let re_code = Regex::new(r"`([^`]+)`").unwrap();
    let step1 = re_code.replace_all(raw, "$1");
    step1.replace("**", "").replace("__", "").trim().to_string()
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;
    use crate::db::queries::parse_students_text;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn build_synthetic_docx(document_xml: &str) -> Vec<u8> {
        build_synthetic_docx_full(document_xml, None, None)
    }

    fn build_synthetic_docx_full(
        document_xml: &str,
        styles_xml: Option<&str>,
        numbering_xml: Option<&str>,
    ) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            writer
                .start_file("word/document.xml", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(document_xml.as_bytes()).unwrap();
            if let Some(s) = styles_xml {
                writer
                    .start_file("word/styles.xml", SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(s.as_bytes()).unwrap();
            }
            if let Some(n) = numbering_xml {
                writer
                    .start_file("word/numbering.xml", SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(n.as_bytes()).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn test_parse_exam_markdown_all_types_and_7_languages() {
        let md = r#"# Verifica Laboratorio
Materia: Sistemi | Durata: 90 min | Sufficienza: 65% | Arrotondamento: 0.5 | Mescola domande: sì | Mescola opzioni: no

## 1. Domanda chiusa [chiusa | 2pt]
- [ ] Sbagliata
- [x] Corretta

## 2. Domanda aperta [aperta | 4pt]
Spiega la differenza tra processo e thread.
Griglia:
- Definizione processo (2pt): Spazio di indirizzamento isolato.
- Definizione thread (2pt): Flusso condiviso.
Soluzione: Il processo ha memoria isolata, il thread condivide la memoria.

## 3. Codice Python [codice:py | 3pt]
## 4. Codice C++ [codice:c++ | 3pt]
## 5. Codice Java [codice:java | 3pt]
## 6. Codice JS [codice:js | 3pt]
## 7. Codice SQL [codice:sql | 3pt]
## 8. Codice PHP [codice:php | 3pt]
## 9. Codice HTML/CSS [codice:html/css | 3pt]

## Griglia di Valutazione
Modalità voto: fasce
Passo parziali: 0.5
Linee guida: Punteggi parziali solo su aperte e codice.

| Min % | Voto | Giudizio |
| --- | --- | --- |
| 0 | 2.0 | Grave |
| 65 | 6.0 | Sufficiente |
| 90 | 9.5 | Ottimo |
"#;

        let parsed = parse_exam_markdown(md).expect("parse md");
        assert_eq!(parsed.exam.title, "Verifica Laboratorio");
        assert_eq!(parsed.exam.subject, "Sistemi");
        assert_eq!(parsed.exam.duration_minutes, 90);
        assert_eq!(parsed.exam.pass_threshold_pct, 65.0);
        assert!(parsed.exam.shuffle_questions);
        assert!(!parsed.exam.shuffle_options);
        assert_eq!(parsed.exam.questions.len(), 9);
        assert_eq!(parsed.exam.questions[0].q_type, QuestionType::Closed);
        assert_eq!(parsed.exam.questions[1].rubric_criteria.len(), 2);
        assert_eq!(parsed.exam.questions[2].code_language, Some(CodeLanguage::Python));
        assert_eq!(parsed.exam.questions[3].code_language, Some(CodeLanguage::Cpp));
        assert_eq!(parsed.exam.questions[4].code_language, Some(CodeLanguage::Java));
        assert_eq!(
            parsed.exam.questions[5].code_language,
            Some(CodeLanguage::Javascript)
        );
        assert_eq!(parsed.exam.questions[6].code_language, Some(CodeLanguage::Sql));
        assert_eq!(parsed.exam.questions[7].code_language, Some(CodeLanguage::Php));
        assert_eq!(parsed.exam.questions[8].code_language, Some(CodeLanguage::HtmlCss));
        assert_eq!(parsed.exam.grading_grid.scale_mode, ScaleMode::Bands);
        assert_eq!(parsed.exam.grading_grid.bands.len(), 3);
    }

    #[test]
    fn test_warnings_on_closed_criteria_and_mismatch_sum() {
        let md = r#"# Test Avvisi
## 1. Chiusa con rubrica vietata [chiusa | 2pt]
- [x] Si
- [ ] No
Griglia:
- Criterio indebito (2pt): Non consentito

## 2. Aperta sbilanciata [aperta | 5pt]
Griglia:
- Parte A (2pt): Solo due punti
"#;
        let parsed = parse_exam_markdown(md).expect("parse");
        assert!(parsed.exam.questions[0].rubric_criteria.is_empty());
        assert!(parsed
            .warnings
            .iter()
            .any(|w| w.contains("tutto-o-niente")));
        assert!(parsed
            .warnings
            .iter()
            .any(|w| w.contains("non coincide con il punteggio massimo")));
    }

    #[test]
    fn test_separate_grid_table_merge() {
        let exam_md = r#"# Verifica SQL
## 1. Quante forme normali base? [chiusa | 2pt]
- [ ] 1
- [x] 3

## 2. Scrivi una query JOIN [codice:sql | 5pt]
"#;
        let grid_md = r#"## Griglia di Valutazione
Modalità voto: formula
Passo parziali: 0.25

| Domanda | Criterio | Punti | Descrizione |
| --- | --- | --- | --- |
| 1 | Ignorato | 2pt | Chiusa |
| 2 | Sintassi SELECT | 2pt | Colonne corrette |
| 2 | Clausola JOIN | 3pt | Chiavi esatte |
"#;
        let mut preview = parse_exam_markdown(exam_md).expect("exam");
        let grid = parse_grid_markdown(grid_md).expect("grid");
        let warnings = merge_grid_into_preview(&mut preview.exam, grid);
        assert!(preview.exam.questions[0].rubric_criteria.is_empty());
        assert_eq!(preview.exam.questions[1].rubric_criteria.len(), 2);
        assert_eq!(preview.exam.questions[1].rubric_criteria[1].max_points, 3.0);
        assert!(warnings.iter().any(|w| w.contains("chiusa")));
    }

    #[test]
    fn test_docx_italian_styles_and_tables() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Titolo1"/></w:pPr><w:r><w:t>Verifica Reti</w:t></w:r></w:p>
    <w:p><w:r><w:t>Materia: Sistemi | Durata: 45 min</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Titolo2"/></w:pPr><w:r><w:t>1. Cos’è un router? [aperta | 4pt]</w:t></w:r></w:p>
    <w:p><w:r><w:t>Spiega instradamento</w:t><w:br/><w:t>e tabelle di routing.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Titolo2"/></w:pPr><w:r><w:t>Griglia di Valutazione</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Domanda</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Criterio</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Punti</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Descrizione</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Concetto L3</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>4pt</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Inoltro pacchetti IP</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;
        let docx_bytes = build_synthetic_docx(xml);
        let md = extract_docx_to_markdown(&docx_bytes).expect("extract docx");
        let parsed = parse_exam_markdown(&md).expect("parse md");
        assert_eq!(parsed.exam.title, "Verifica Reti");
        assert_eq!(parsed.exam.duration_minutes, 45);
        assert_eq!(parsed.exam.questions.len(), 1);
        assert_eq!(parsed.exam.questions[0].rubric_criteria.len(), 1);
        assert_eq!(parsed.exam.questions[0].rubric_criteria[0].max_points, 4.0);
    }

    #[test]
    fn test_docx_styles_numbering_bold_correct_and_code_blocks() {
        let styles = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style>
</w:styles>"#;
        let numbering = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="10">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
    <w:lvl w:ilvl="1"><w:numFmt w:val="upperLetter"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
</w:numbering>"#;
        let doc = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>Verifica Python Naturale</w:t></w:r></w:p>
    <w:p><w:r><w:t>Materia: Informatica | Durata: 50 min</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Quale struttura mantiene l'ordine di inserimento? (2 punti)</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>set</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>list</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Esercizio 2: Scrivi una funzione Python per calcolare la media (6 punti)</w:t></w:r></w:p>
    <w:p><w:r><w:t>Template:</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:rFonts w:ascii="Courier New"/></w:rPr><w:t>def media(valori):</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:rFonts w:ascii="Courier New"/></w:rPr><w:t>    return 0</w:t></w:r></w:p>
  </w:body>
</w:document>"#;

        let bytes = build_synthetic_docx_full(doc, Some(styles), Some(numbering));
        let md = extract_docx_to_markdown(&bytes).expect("extract natural docx");
        let parsed = parse_exam_markdown(&md).expect("parse natural docx");
        assert_eq!(parsed.exam.title, "Verifica Python Naturale");
        assert_eq!(parsed.exam.questions.len(), 2);
        assert_eq!(parsed.exam.questions[0].q_type, QuestionType::Closed);
        assert_eq!(parsed.exam.questions[0].max_points, 2.0);
        assert_eq!(parsed.exam.questions[0].options, vec!["set", "list"]);
        assert_eq!(parsed.exam.questions[0].correct_option_indices, vec![1]);
        assert_eq!(parsed.exam.questions[1].q_type, QuestionType::Code);
        assert_eq!(parsed.exam.questions[1].code_language, Some(CodeLanguage::Python));
        assert_eq!(parsed.exam.questions[1].max_points, 6.0);
        assert!(parsed.exam.questions[1]
            .starter_code
            .as_deref()
            .unwrap_or("")
            .contains("def media(valori):"));
    }

    #[test]
    fn test_markdown_tolerant_parsing_natural_syntax() {
        let md = r#"---
titolo: Verifica SQL Base
materia: Basi di Dati
durata: 45
---

### Domanda 1: Quale clausola filtra i gruppi? (2 punti)
A) WHERE
B) HAVING
C) ORDER BY
Risposta corretta: B

### Esercizio 2: Scrivi una query SQL per trovare gli studenti con media > 7 (5 pt)
**Griglia:**
- Clausola SELECT (2pt): Seleziona i campi richiesti
- Condizione WHERE/HAVING (3pt): Filtro corretto
**Soluzione:**
```sql
SELECT nome FROM studenti WHERE media > 7;
```
"#;
        let parsed = parse_exam_markdown(md).expect("parse natural md");
        assert_eq!(parsed.exam.title, "Verifica SQL Base");
        assert_eq!(parsed.exam.subject, "Basi di Dati");
        assert_eq!(parsed.exam.duration_minutes, 45);
        assert_eq!(parsed.exam.questions.len(), 2);
        assert_eq!(parsed.exam.questions[0].q_type, QuestionType::Closed);
        assert_eq!(parsed.exam.questions[0].correct_option_indices, vec![1]);
        assert_eq!(parsed.exam.questions[1].q_type, QuestionType::Code);
        assert_eq!(parsed.exam.questions[1].code_language, Some(CodeLanguage::Sql));
        assert_eq!(parsed.exam.questions[1].max_points, 5.0);
        assert_eq!(parsed.exam.questions[1].rubric_criteria.len(), 2);
    }

    #[test]
    fn test_pdf_reader_rejects_oversize_and_invalid_magic() {
        let err_bad = extract_pdf_bytes_to_text(b"not a pdf file").unwrap_err();
        assert!(err_bad.to_string().contains("%PDF-"));

        let huge = vec![b'0'; MAX_PDF_FILE_BYTES + 16];
        let err_huge = extract_pdf_bytes_to_text(&huge).unwrap_err();
        assert!(err_huge.to_string().contains("20 MB"));
    }

    #[test]
    fn test_docx_rejects_zip_bomb_over_10mb() {
        let huge_text = "A".repeat(MAX_DOCUMENT_XML_BYTES + 2048);
        let xml = format!(
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{huge_text}</w:t></w:r></w:p></w:body></w:document>"#
        );
        let docx_bytes = build_synthetic_docx(&xml);
        let err = extract_docx_to_markdown(&docx_bytes).unwrap_err();
        assert!(err.to_string().contains("10 MB"));
    }

    #[test]
    fn test_docx_rejects_doctype_and_entity() {
        let xml = r#"<?xml version="1.0"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>"#;
        let docx_bytes = build_synthetic_docx(&xml);
        let err = extract_docx_to_markdown(&docx_bytes).unwrap_err();
        assert!(err.to_string().contains("DTD") || err.to_string().contains("DOCTYPE"));
    }

    #[test]
    fn test_export_markdown_roundtrip_and_parse_students_text() {
        let detail = ExamDetail {
            id: "ex1".to_string(),
            title: "Verifica C++".to_string(),
            subject: "Informatica".to_string(),
            duration_minutes: 60,
            pass_threshold_pct: 60.0,
            grade_rounding: 0.25,
            shuffle_questions: false,
            shuffle_options: true,
            lock_sections: false,
            render_prompt_code_as_image: false,
            grading_grid: ExamGradingGrid::default(),
            questions: vec![crate::models::QuestionRecord {
                id: "q1".to_string(),
                exam_id: "ex1".to_string(),
                position: 1,
                q_type: QuestionType::Code,
                prompt_md: "Calcola il massimo.".to_string(),
                options: Vec::new(),
                correct_option_indices: Vec::new(),
                code_language: Some(CodeLanguage::Cpp),
                starter_code: Some("int maxVal(int a, int b) {}".to_string()),
                allow_code_run: true,
                code_setup_script: String::new(),
                sample_stdin: String::new(),
                max_points: 4.0,
                rubric: String::new(),
                rubric_criteria: vec![RubricCriterion {
                    id: "crit_1".to_string(),
                    label: "Logica".to_string(),
                    max_points: 4.0,
                    description: "Confronto esatto".to_string(),
                }],
                reference_solution: "return a > b ? a : b;".to_string(),
                variant_group_id: String::new(),
                variant_label: String::new(),
            }],
            created_at: "2026-01-01".to_string(),
            updated_at: "2026-01-01".to_string(),
        };
        let md = export_exam_markdown(&detail);
        let parsed = parse_exam_markdown(&md).expect("roundtrip");
        assert_eq!(parsed.exam.title, "Verifica C++");
        assert_eq!(parsed.exam.questions.len(), 1);
        assert_eq!(parsed.exam.questions[0].code_language, Some(CodeLanguage::Cpp));
        assert_eq!(parsed.exam.questions[0].rubric_criteria.len(), 1);

        let students = parse_students_text(
            "Cognome, Nome\nRossi, Mario\nBianchi Lucia\n\"Verdi\";\"Anna Maria\"\n",
        );
        assert_eq!(students.len(), 3);
        assert_eq!(students[0], ("Rossi".to_string(), "Mario".to_string()));
        assert_eq!(students[1], ("Bianchi".to_string(), "Lucia".to_string()));
        assert_eq!(students[2], ("Verdi".to_string(), "Anna Maria".to_string()));
    }
}
