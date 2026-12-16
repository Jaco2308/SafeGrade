//! Anti-SSRF URL validation, redirect blocking, and bounded HTTP response reading (`I26`).

use std::net::IpAddr;
use std::time::Duration;

use reqwest::redirect::Policy;
use url::{Host, Url};

use crate::error::AppError;
use crate::secrets::redact_secret;

pub const MAX_AI_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ValidatedAiUrl {
    pub normalized: String,
    pub is_loopback: bool,
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_unspecified()
                || v4.is_link_local() // Blocks 169.254.0.0/16 cloud metadata
                || v4.is_broadcast()
                || v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            v6.is_unspecified() || v6.is_multicast() || is_link_local
        }
    }
}

fn is_loopback_host(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(d) => {
            let lower = d.to_ascii_lowercase();
            lower == "localhost" || lower.ends_with(".localhost")
        }
        Host::Ipv4(v4) => v4.is_loopback(),
        Host::Ipv6(v6) => v6.is_loopback(),
    }
}

/// Validates a configured HTTP/HTTPS AI endpoint URL against SSRF, credential leakage over
/// plaintext HTTP, embedded URL credentials, and cloud metadata endpoints (`I26`).
pub fn validate_ai_endpoint_url(
    raw_url: &str,
    sends_api_key: bool,
) -> Result<ValidatedAiUrl, AppError> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(AppError::Validation(
            "Inserisci un URL valido per il provider AI.".to_string(),
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|_| {
        AppError::Validation("URL endpoint AI non valido (atteso http:// o https://).".to_string())
    })?;

    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(AppError::Validation(
            "Lo schema dell’endpoint AI deve essere http:// o https://.".to_string(),
        ));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::Validation(
            "Non inserire credenziali direttamente nell’URL dell’endpoint AI.".to_string(),
        ));
    }

    if parsed.fragment().is_some() {
        return Err(AppError::Validation(
            "L’URL dell’endpoint AI non può contenere frammenti (#).".to_string(),
        ));
    }

    let Some(host) = parsed.host() else {
        return Err(AppError::Validation(
            "Host mancante nell’URL dell’endpoint AI.".to_string(),
        ));
    };

    match &host {
        Host::Domain(d) => {
            let lower = d.to_ascii_lowercase();
            if lower == "metadata.google.internal"
                || lower == "metadata"
                || lower == "instance-data"
                || lower.ends_with(".internal")
            {
                return Err(AppError::Validation(
                    "Host metadata interno bloccato per sicurezza (anti-SSRF).".to_string(),
                ));
            }
        }
        Host::Ipv4(v4) => {
            if is_forbidden_ip(IpAddr::V4(*v4)) {
                return Err(AppError::Validation(
                    "Indirizzo IP non consentito (link-local/metadata bloccato).".to_string(),
                ));
            }
        }
        Host::Ipv6(v6) => {
            if is_forbidden_ip(IpAddr::V6(*v6)) {
                return Err(AppError::Validation(
                    "Indirizzo IPv6 non consentito (link-local/metadata bloccato).".to_string(),
                ));
            }
        }
    }

    let is_loopback = is_loopback_host(&host);
    if sends_api_key && !is_loopback && scheme != "https" {
        return Err(AppError::Validation(
            "Per inviare una chiave API verso un server remoto è obbligatorio usare HTTPS."
                .to_string(),
        ));
    }

    Ok(ValidatedAiUrl {
        normalized: trimmed.to_string(),
        is_loopback,
    })
}

/// Validates model slug characters to block URL path traversal, query injection, or CLI flag injection.
pub fn validate_model_slug(model: &str) -> Result<String, AppError> {
    let trimmed = model.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-' | b'@'))
    {
        return Err(AppError::Validation(
            "Nome modello AI non valido (caratteri non consentiti).".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Builds an HTTP client with redirects disabled (`Policy::none()`) to prevent redirect-based
/// SSRF and cross-origin `Authorization` / `x-api-key` leakage (`I26`).
pub fn build_guarded_client(is_loopback: bool, timeout_secs: u64) -> Result<reqwest::Client, AppError> {
    let mut builder = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(timeout_secs.clamp(2, 600)));
    if is_loopback {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| AppError::Internal(format!("Errore creazione client HTTP AI: {e}")))
}

/// Reads an HTTP response body up to `max_bytes`, redacting any secret from error details.
pub async fn read_bounded_response_text(
    mut resp: reqwest::Response,
    max_bytes: usize,
    secret_to_redact: Option<&str>,
) -> Result<String, AppError> {
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        let msg = format!("Errore lettura risposta HTTP AI: {e}");
        AppError::Internal(
            secret_to_redact
                .map(|s| redact_secret(&msg, s))
                .unwrap_or(msg),
        )
    })? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::Internal(
                "Risposta del provider AI oltre il limite massimo consentito (8 MB).".to_string(),
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_anti_ssrf_blocks_metadata_and_plaintext_remote_keys() {
        assert!(validate_ai_endpoint_url("http://169.254.169.254/latest/meta-data", false).is_err());
        assert!(validate_ai_endpoint_url("http://metadata.google.internal/v1", false).is_err());
        assert!(validate_ai_endpoint_url("http://0.0.0.0:8080/v1", false).is_err());
        assert!(validate_ai_endpoint_url("http://[fe80::1]:8080/v1", false).is_err());
        assert!(validate_ai_endpoint_url("file:///etc/passwd", false).is_err());
        assert!(validate_ai_endpoint_url("https://user:pass@api.openai.com/v1", true).is_err());

        // Plaintext HTTP rejected when sending API key to non-loopback host
        assert!(validate_ai_endpoint_url("http://api.example.com/v1", true).is_err());

        // Localhost HTTP allowed (Colibri / LM Studio / Ollama)
        let local = validate_ai_endpoint_url("http://127.0.0.1:8080/v1/", false).unwrap();
        assert!(local.is_loopback);
        assert_eq!(local.normalized, "http://127.0.0.1:8080/v1");

        // Remote HTTPS with API key allowed
        let remote = validate_ai_endpoint_url("https://openrouter.ai/api/v1", true).unwrap();
        assert!(!remote.is_loopback);
    }

    #[test]
    fn test_validate_model_slug_blocks_traversal_and_flags() {
        assert_eq!(validate_model_slug("gemini-2.5-flash").unwrap(), "gemini-2.5-flash");
        assert_eq!(
            validate_model_slug("meta-llama/llama-3.3-70b-instruct").unwrap(),
            "meta-llama/llama-3.3-70b-instruct"
        );
        assert!(validate_model_slug("--evil-flag").is_err());
        assert!(validate_model_slug("../other-endpoint").is_err());
        assert!(validate_model_slug("gpt-4?key=leak").is_err());
    }
}
