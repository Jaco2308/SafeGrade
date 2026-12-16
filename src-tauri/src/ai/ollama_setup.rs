//! 1-click Ollama setup using the embedded `Modelfile.safegrade-docente` (`POST /api/pull` + `POST /api/create`).
//!
//! Allows any teacher without a cloned repo or terminal experience to provision
//! `safegrade-docente:latest` from either `gemma4:e4b` (light, 8 GB RAM) or `gemma4:12b` (16+ GB RAM).

use std::sync::Arc;
use std::time::Duration;

use tokio::process::Child;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::ai_author::{self, build_ollama_streaming_client, SleepInhibitor};
use crate::error::AppError;
use crate::grading::validate_ollama_base_url;
use crate::models::OllamaSetupProgressEvent;

pub const EMBEDDED_MODELFILE: &str = include_str!("../../../ai/Modelfile.safegrade-docente");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OllamaProfileTier {
    Light,
    Balanced,
}

impl OllamaProfileTier {
    pub fn from_str(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "light" | "e4b" | "8gb" => Ok(Self::Light),
            "balanced" | "12b" | "16gb" => Ok(Self::Balanced),
            _ => Err(AppError::Validation(
                "Profilo Ollama non valido (usa 'light' o 'balanced').".to_string(),
            )),
        }
    }

    pub fn base_model(self) -> &'static str {
        match self {
            Self::Light => "gemma4:e4b",
            Self::Balanced => "gemma4:12b",
        }
    }

    pub fn num_ctx(self) -> u32 {
        match self {
            Self::Light => 16_384,
            Self::Balanced => 32_768,
        }
    }
}

/// Extracts the `SYSTEM """..."""` prompt verbatim from the embedded Modelfile.
pub fn extract_embedded_system_prompt() -> String {
    if let Some(start) = EMBEDDED_MODELFILE.find("SYSTEM \"\"\"") {
        let after = &EMBEDDED_MODELFILE[start + "SYSTEM \"\"\"".len()..];
        if let Some(end) = after.find("\"\"\"") {
            return after[..end].trim().to_string();
        }
    }
    "Sei safegrade-docente, l'assistente AI locale per docenti integrato in SafeGrade. Rispondi sempre in italiano scolastico chiaro e in formato JSON valido quando richiesto.".to_string()
}

/// Pulls the chosen Gemma 4 base model (`gemma4:e4b` or `gemma4:12b`) and creates
/// `safegrade-docente:latest` through Ollama's local HTTP API with live progress events.
pub async fn setup_ollama_profile(
    ollama_slot: &Arc<Mutex<Option<Child>>>,
    ollama_url: &str,
    tier: OllamaProfileTier,
    cancel: CancellationToken,
    on_progress: Option<Arc<dyn Fn(OllamaSetupProgressEvent) + Send + Sync>>,
) -> Result<String, AppError> {
    let _sleep_guard = SleepInhibitor::acquire();
    let emit = |stage: &str, percent: Option<u8>, completed: u64, total: Option<u64>, msg: &str| {
        if let Some(ref cb) = on_progress {
            cb(OllamaSetupProgressEvent {
                stage: stage.to_string(),
                percent,
                completed_bytes: completed,
                total_bytes: total,
                message: msg.to_string(),
            });
        }
    };

    let base_url = validate_ollama_base_url(ollama_url)?;
    emit("starting", None, 0, None, "Avvio Ollama locale on-demand…");
    ai_author::ensure_ollama_running(ollama_slot, &base_url).await?;

    let base_model = tier.base_model();
    emit(
        "pulling",
        Some(0),
        0,
        None,
        &format!("Download modello base {base_model}…"),
    );

    let client = build_ollama_streaming_client(&base_url)?;
    let pull_fut = client
        .post(format!("{base_url}/api/pull"))
        .json(&serde_json::json!({ "model": base_model, "stream": true }))
        .send();

    let mut resp = tokio::select! {
        _ = cancel.cancelled() => {
            return Err(AppError::Validation("Configurazione Ollama annullata.".to_string()));
        }
        res = tokio::time::timeout(Duration::from_secs(60), pull_fut) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(AppError::Internal(format!("Errore download Ollama: {e}"))),
                Err(_) => return Err(AppError::Internal("Timeout connessione a Ollama /api/pull.".to_string())),
            }
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let detail = resp.text().await.unwrap_or_default();
        return Err(AppError::Internal(format!(
            "Ollama /api/pull errore {status}: {}",
            detail.chars().take(240).collect::<String>()
        )));
    }

    let mut line_buf = String::new();
    loop {
        let chunk_opt = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(AppError::Validation("Configurazione Ollama annullata.".to_string()));
            }
            res = tokio::time::timeout(Duration::from_secs(180), resp.chunk()) => {
                match res {
                    Ok(Ok(c)) => c,
                    Ok(Err(e)) => return Err(AppError::Internal(format!("Download Ollama interrotto: {e}"))),
                    Err(_) => return Err(AppError::Internal("Nessun progresso ricevuto durante il download Ollama.".to_string())),
                }
            }
        };
        let Some(bytes) = chunk_opt else {
            break;
        };
        line_buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(pos) = line_buf.find('\n') {
            let line = line_buf[..pos].trim().to_string();
            line_buf.drain(..=pos);
            if line.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) {
                if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
                    return Err(AppError::Internal(format!("Errore pull Ollama: {err}")));
                }
                let status_txt = val
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Download in corso…");
                let completed = val.get("completed").and_then(|v| v.as_u64()).unwrap_or(0);
                let total = val.get("total").and_then(|v| v.as_u64()).filter(|&t| t > 0);
                let pct = total.map(|t| ((completed.saturating_mul(100) / t).min(100)) as u8);
                emit("pulling", pct, completed, total, status_txt);
            }
        }
    }

    emit(
        "creating",
        Some(98),
        0,
        None,
        "Creazione profilo safegrade-docente:latest…",
    );

    let system_prompt = extract_embedded_system_prompt();
    let create_payload = serde_json::json!({
        "model": "safegrade-docente:latest",
        "from": base_model,
        "system": system_prompt,
        "parameters": {
            "num_ctx": tier.num_ctx(),
            "num_predict": -1,
            "num_gpu": 999,
            "num_batch": 1024,
            "temperature": 1.0,
            "top_k": 64,
            "top_p": 0.95
        },
        "stream": false
    });

    let create_fut = client
        .post(format!("{base_url}/api/create"))
        .json(&create_payload)
        .send();

    let create_resp = tokio::select! {
        _ = cancel.cancelled() => {
            return Err(AppError::Validation("Configurazione Ollama annullata.".to_string()));
        }
        res = tokio::time::timeout(Duration::from_secs(120), create_fut) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(AppError::Internal(format!("Errore creazione safegrade-docente: {e}"))),
                Err(_) => return Err(AppError::Internal("Timeout durante Ollama /api/create.".to_string())),
            }
        }
    };

    if !create_resp.status().is_success() {
        let status = create_resp.status();
        let detail = create_resp.text().await.unwrap_or_default();
        return Err(AppError::Internal(format!(
            "Ollama /api/create errore {status}: {}",
            detail.chars().take(240).collect::<String>()
        )));
    }

    emit(
        "done",
        Some(100),
        0,
        None,
        &format!("Profilo safegrade-docente:latest pronto ({base_model})."),
    );

    Ok("safegrade-docente:latest".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_embedded_modelfile_extracts_system_prompt_and_tiers() {
        let sys = extract_embedded_system_prompt();
        assert!(sys.contains("safegrade-docente"));
        assert!(sys.contains("italiano scolastico"));
        assert_eq!(OllamaProfileTier::from_str("light").unwrap().base_model(), "gemma4:e4b");
        assert_eq!(OllamaProfileTier::from_str("balanced").unwrap().base_model(), "gemma4:12b");
        assert!(OllamaProfileTier::from_str("unknown").is_err());
    }
}
