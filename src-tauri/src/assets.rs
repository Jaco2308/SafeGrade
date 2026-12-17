use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::AppError;
use crate::models::{AssetBinaryPayload, ExamAssetMeta};

pub const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_ASSETS_PER_EXAM: usize = 30;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedRasterImage {
    pub mime_type: &'static str,
    pub sha256: String,
    pub width: u32,
    pub height: u32,
}

fn is_valid_uuid_v4_like(raw: &str) -> bool {
    raw.len() == 36
        && raw
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Validates a raster image strictly by magic bytes (`I28`):
/// only PNG, JPEG, and WebP are accepted; SVG, HTML, XML, GIF, and spoofed files are rejected.
pub fn validate_raster_image(bytes: &[u8]) -> Result<ValidatedRasterImage, AppError> {
    if bytes.len() < 12 {
        return Err(AppError::Validation(
            "File immagine non valido o corrotto.".to_string(),
        ));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(AppError::Validation(
            "L’immagine supera il limite massimo consentito di 2 MB.".to_string(),
        ));
    }

    let (mime_type, width, height) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.len() >= 24
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w == 0 || h == 0 || w > 16384 || h > 16384 {
            return Err(AppError::Validation(
                "Dimensioni immagine PNG non valide.".to_string(),
            ));
        }
        ("image/png", w, h)
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        let (w, h) = parse_jpeg_dimensions(bytes).unwrap_or((0, 0));
        ("image/jpeg", w, h)
    } else if bytes.len() >= 16 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let (w, h) = parse_webp_dimensions(bytes).unwrap_or((0, 0));
        ("image/webp", w, h)
    } else {
        return Err(AppError::Validation(
            "Formato immagine non consentito: carica solo PNG, JPEG o WebP (SVG disabilitato per sicurezza)."
                .to_string(),
        ));
    };

    let sha256 = hex::encode(Sha256::digest(bytes));
    Ok(ValidatedRasterImage {
        mime_type,
        sha256,
        width,
        height,
    })
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        if matches!(
            marker,
            0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
        ) && seg_len >= 7
        {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return Some((w, h));
        }
        i += seg_len;
    }
    None
}

fn parse_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 {
        return None;
    }
    let chunk = &bytes[12..16];
    if chunk == b"VP8X" && bytes.len() >= 30 {
        let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
        let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
        return Some((w, h));
    }
    if chunk == b"VP8 " && bytes.len() >= 30 && bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A {
        let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
        let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
        return Some((w, h));
    }
    if chunk == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2F {
        let b0 = bytes[21] as u32;
        let b1 = bytes[22] as u32;
        let b2 = bytes[23] as u32;
        let b3 = bytes[24] as u32;
        let w = 1 + (b0 | ((b1 & 0x3F) << 8));
        let h = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10));
        return Some((w, h));
    }
    None
}

/// Extracts all unique `sg-asset://<uuid>` IDs referenced in Markdown text.
pub fn extract_sg_asset_ids(markdown: &str) -> Vec<String> {
    let mut out = Vec::new();
    let needle = "sg-asset://";
    let mut rest = markdown;
    while let Some(pos) = rest.find(needle) {
        let after = &rest[pos + needle.len()..];
        let cand: String = after
            .chars()
            .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
            .collect();
        if is_valid_uuid_v4_like(&cand) && !out.contains(&cand) {
            out.push(cand);
        }
        rest = after;
    }
    out
}

pub fn upload_exam_asset(
    conn: &Connection,
    exam_id: &str,
    filename: &str,
    bytes_base64: &str,
) -> Result<ExamAssetMeta, AppError> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM exams WHERE id = ?1",
        params![exam_id],
        |r| r.get(0),
    )?;
    if exists == 0 {
        return Err(AppError::NotFound(
            "Salva la verifica prima di caricare immagini.".to_string(),
        ));
    }

    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM exam_assets WHERE exam_id = ?1",
        params![exam_id],
        |r| r.get(0),
    )?;
    if count as usize >= MAX_ASSETS_PER_EXAM {
        return Err(AppError::Validation(format!(
            "Raggiunto il limite massimo di {MAX_ASSETS_PER_EXAM} immagini per verifica."
        )));
    }

    let cleaned_b64 = bytes_base64
        .trim()
        .split_once(",")
        .map(|(_, tail)| tail)
        .unwrap_or(bytes_base64.trim());
    if cleaned_b64.len() > (MAX_IMAGE_BYTES * 4) / 3 + 64 {
        return Err(AppError::Validation(
            "L’immagine supera il limite massimo consentito di 2 MB.".to_string(),
        ));
    }

    let raw = BASE64_STANDARD
        .decode(cleaned_b64)
        .map_err(|_| AppError::Validation("Codifica base64 immagine non valida.".to_string()))?;
    let validated = validate_raster_image(&raw)?;

    let safe_name = {
        let base = std::path::Path::new(filename)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("immagine");
        let trimmed: String = base
            .chars()
            .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
            .take(80)
            .collect();
        if trimmed.is_empty() {
            "immagine".to_string()
        } else {
            trimmed
        }
    };

    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO exam_assets (id, exam_id, filename, mime_type, sha256, bytes, width, height, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            exam_id,
            safe_name,
            validated.mime_type,
            validated.sha256,
            raw,
            validated.width as i64,
            validated.height as i64,
            created_at
        ],
    )?;

    Ok(ExamAssetMeta {
        id,
        exam_id: exam_id.to_string(),
        filename: safe_name,
        mime_type: validated.mime_type.to_string(),
        size_bytes: raw.len() as u64,
        width: validated.width,
        height: validated.height,
        created_at,
    })
}

pub fn list_exam_assets(conn: &Connection, exam_id: &str) -> Result<Vec<ExamAssetMeta>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, exam_id, filename, mime_type, LENGTH(bytes), width, height, created_at
         FROM exam_assets
         WHERE exam_id = ?1
         ORDER BY created_at ASC",
    )?;
    let rows = stmt.query_map(params![exam_id], |r| {
        Ok(ExamAssetMeta {
            id: r.get(0)?,
            exam_id: r.get(1)?,
            filename: r.get(2)?,
            mime_type: r.get(3)?,
            size_bytes: r.get::<_, i64>(4)?.max(0) as u64,
            width: r.get::<_, i64>(5)?.max(0) as u32,
            height: r.get::<_, i64>(6)?.max(0) as u32,
            created_at: r.get(7)?,
        })
    })?;
    let mut items = Vec::new();
    for r in rows {
        items.push(r?);
    }
    Ok(items)
}

pub fn read_exam_asset_raw(
    conn: &Connection,
    asset_id: &str,
) -> Result<(String, Vec<u8>), AppError> {
    if !is_valid_uuid_v4_like(asset_id) {
        return Err(AppError::NotFound("Immagine non trovata.".to_string()));
    }
    conn.query_row(
        "SELECT mime_type, bytes FROM exam_assets WHERE id = ?1",
        params![asset_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound("Immagine non trovata.".to_string()))
}

pub fn read_exam_asset(conn: &Connection, asset_id: &str) -> Result<AssetBinaryPayload, AppError> {
    let (mime_type, bytes) = read_exam_asset_raw(conn, asset_id)?;
    Ok(AssetBinaryPayload {
        id: asset_id.to_string(),
        mime_type,
        data_base64: BASE64_STANDARD.encode(&bytes),
    })
}

pub fn delete_exam_asset(
    conn: &Connection,
    exam_id: &str,
    asset_id: &str,
) -> Result<(), AppError> {
    conn.execute(
        "DELETE FROM exam_assets WHERE id = ?1 AND exam_id = ?2",
        params![asset_id, exam_id],
    )?;
    Ok(())
}

pub fn copy_exam_assets_to_session(
    conn: &Connection,
    exam_id: &str,
    session_id: &str,
) -> Result<(), AppError> {
    conn.execute(
        "INSERT OR IGNORE INTO session_assets (id, session_id, mime_type, bytes)
         SELECT id, ?1, mime_type, bytes
         FROM exam_assets
         WHERE exam_id = ?2",
        params![session_id, exam_id],
    )?;
    Ok(())
}

pub fn read_session_asset_raw(
    conn: &Connection,
    session_id: &str,
    asset_id: &str,
) -> Result<Option<(String, Vec<u8>)>, AppError> {
    if !is_valid_uuid_v4_like(asset_id) {
        return Ok(None);
    }
    conn.query_row(
        "SELECT mime_type, bytes FROM session_assets WHERE session_id = ?1 AND id = ?2",
        params![session_id, asset_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
    )
    .optional()
    .map_err(AppError::from)
}

pub fn read_session_asset(
    conn: &Connection,
    session_id: &str,
    asset_id: &str,
) -> Result<AssetBinaryPayload, AppError> {
    let Some((mime_type, bytes)) = read_session_asset_raw(conn, session_id, asset_id)? else {
        return Err(AppError::NotFound("Immagine sessione non trovata.".to_string()));
    };
    Ok(AssetBinaryPayload {
        id: asset_id.to_string(),
        mime_type,
        data_base64: BASE64_STANDARD.encode(&bytes),
    })
}

pub fn load_exam_assets_map(
    conn: &Connection,
    exam_id: &str,
) -> Result<HashMap<String, (String, Vec<u8>)>, AppError> {
    let mut stmt = conn.prepare("SELECT id, mime_type, bytes FROM exam_assets WHERE exam_id = ?1")?;
    let rows = stmt.query_map(params![exam_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Vec<u8>>(2)?))
    })?;
    let mut map = HashMap::new();
    for r in rows {
        let (id, mime, bytes) = r?;
        map.insert(id, (mime, bytes));
    }
    Ok(map)
}

pub fn load_session_assets_map(
    conn: &Connection,
    session_id: &str,
) -> Result<HashMap<String, (String, Vec<u8>)>, AppError> {
    let mut stmt =
        conn.prepare("SELECT id, mime_type, bytes FROM session_assets WHERE session_id = ?1")?;
    let rows = stmt.query_map(params![session_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Vec<u8>>(2)?))
    })?;
    let mut map = HashMap::new();
    for r in rows {
        let (id, mime, bytes) = r?;
        map.insert(id, (mime, bytes));
    }
    Ok(map)
}

/// Deletes any `exam_assets` rows for `exam_id` that are no longer referenced by any question
/// prompt or option (`sg-asset://<uuid>`), preventing orphan buildup toward `MAX_ASSETS_PER_EXAM`.
pub fn prune_unused_exam_assets(
    conn: &Connection,
    exam_id: &str,
    referenced_ids: &std::collections::HashSet<String>,
) -> Result<usize, AppError> {
    let mut stmt = conn.prepare("SELECT id FROM exam_assets WHERE exam_id = ?1")?;
    let rows = stmt.query_map(params![exam_id], |r| r.get::<_, String>(0))?;
    let mut to_delete = Vec::new();
    for row in rows {
        let id = row?;
        if !referenced_ids.contains(&id) {
            to_delete.push(id);
        }
    }
    drop(stmt);

    let mut deleted = 0usize;
    for id in to_delete {
        deleted += conn.execute(
            "DELETE FROM exam_assets WHERE exam_id = ?1 AND id = ?2",
            params![exam_id, id],
        )?;
    }
    Ok(deleted)
}

/// Clones all assets belonging to `source_exam_id` into `target_exam_id` with fresh UUIDs,
/// returning a mapping `old_id -> new_id` for rewriting `sg-asset://` references.
pub fn clone_exam_assets(
    conn: &Connection,
    source_exam_id: &str,
    target_exam_id: &str,
) -> Result<HashMap<String, String>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, filename, mime_type, sha256, bytes, width, height
         FROM exam_assets WHERE exam_id = ?1",
    )?;
    let rows = stmt.query_map(params![source_exam_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Vec<u8>>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, i64>(6)?,
        ))
    })?;
    let mut collected = Vec::new();
    for r in rows {
        collected.push(r?);
    }
    drop(stmt);

    let now = Utc::now().to_rfc3339();
    let mut remap = HashMap::new();
    for (old_id, filename, mime_type, sha256, bytes, width, height) in collected {
        let new_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO exam_assets (id, exam_id, filename, mime_type, sha256, bytes, width, height, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![new_id, target_exam_id, filename, mime_type, sha256, bytes, width, height, now],
        )?;
        remap.insert(old_id, new_id);
    }
    Ok(remap)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{queries, Database};
    use crate::models::{ExamGradingGrid, SaveExamInput};

    fn tiny_png() -> Vec<u8> {
        // Minimal valid 1x1 PNG header + IHDR
        let mut buf = Vec::new();
        buf.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        buf.extend_from_slice(&13u32.to_be_bytes());
        buf.extend_from_slice(b"IHDR");
        buf.extend_from_slice(&1u32.to_be_bytes());
        buf.extend_from_slice(&1u32.to_be_bytes());
        buf.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
        buf
    }

    #[test]
    fn test_asset_upload_accepts_png_jpeg_webp_and_rejects_svg_or_spoofed_mime() {
        let png = tiny_png();
        let v_png = validate_raster_image(&png).expect("valid png");
        assert_eq!(v_png.mime_type, "image/png");
        assert_eq!((v_png.width, v_png.height), (1, 1));

        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01];
        assert_eq!(validate_raster_image(&jpeg).unwrap().mime_type, "image/jpeg");

        let mut webp = b"RIFF\x10\x00\x00\x00WEBP".to_vec();
        webp.extend_from_slice(&[0u8; 8]);
        assert_eq!(validate_raster_image(&webp).unwrap().mime_type, "image/webp");

        // SVG with script MUST be rejected even with `.png` extension (`I28`)
        let svg = b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>";
        assert!(validate_raster_image(svg).is_err());

        // HTML spoofed payload MUST be rejected
        let html = b"<!doctype html><html><body>xss</body></html>";
        assert!(validate_raster_image(html).is_err());
    }

    #[test]
    fn test_asset_size_and_count_limits() {
        let oversized = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut big = oversized;
        big.resize(MAX_IMAGE_BYTES + 1, 0);
        assert!(validate_raster_image(&big).is_err());

        let db = Database::open_in_memory().unwrap();
        let mut conn = db.lock_conn_sync();
        let exam = queries::save_exam_with_questions(
            &mut conn,
            SaveExamInput {
                id: None,
                title: "Esame Immagini".into(),
                subject: "Sistemi".into(),
                duration_minutes: 45,
                pass_threshold_pct: 60.0,
                grade_rounding: 0.25,
                shuffle_questions: false,
                shuffle_options: false,
                lock_sections: false,
                render_prompt_code_as_image: false,
                grading_grid: ExamGradingGrid::default(),
                questions: vec![],
            },
        )
        .unwrap();

        let png_b64 = BASE64_STANDARD.encode(tiny_png());
        for i in 0..MAX_ASSETS_PER_EXAM {
            let meta = upload_exam_asset(&conn, &exam.id, &format!("img_{i}.png"), &png_b64).unwrap();
            assert_eq!(meta.mime_type, "image/png");
        }
        // 31st image must be rejected
        assert!(upload_exam_asset(&conn, &exam.id, "overflow.png", &png_b64).is_err());

        // Pruning keeps referenced assets and removes orphans
        let all = list_exam_assets(&conn, &exam.id).unwrap();
        let kept_id = all[0].id.clone();
        let mut refs = std::collections::HashSet::new();
        refs.insert(kept_id.clone());
        let deleted = prune_unused_exam_assets(&conn, &exam.id, &refs).unwrap();
        assert_eq!(deleted, MAX_ASSETS_PER_EXAM - 1);
        let remaining = list_exam_assets(&conn, &exam.id).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, kept_id);
    }
}
