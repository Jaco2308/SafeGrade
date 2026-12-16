//! Secure OS-native credential storage for teacher AI API keys (`I24`).
//!
//! Keys are persisted exclusively in macOS Keychain / Windows Credential Manager via `keyring`
//! under service `com.safegrade.app`, never stored in SQLite, never logged, and never returned
//! in plaintext to the WebView frontend.

use serde::{Deserialize, Serialize};

use crate::error::AppError;

#[cfg(not(test))]
const KEYRING_SERVICE: &str = "com.safegrade.app";
const MAX_SECRET_LEN: usize = 512;
const SEB_QUIT_ACTIVE_ACCOUNT: &str = "seb_quit:active";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SecretSlot {
    GeminiApi,
    OpenAiApi,
    AnthropicApi,
    OpenAiCompat,
}

impl SecretSlot {
    pub fn as_account_key(self) -> &'static str {
        match self {
            Self::GeminiApi => "api_key:gemini_api",
            Self::OpenAiApi => "api_key:openai_api",
            Self::AnthropicApi => "api_key:anthropic_api",
            Self::OpenAiCompat => "api_key:openai_compat",
        }
    }

    pub fn from_provider_id(provider_id: &str) -> Result<Self, AppError> {
        match provider_id.trim() {
            "gemini_api" => Ok(Self::GeminiApi),
            "openai_api" => Ok(Self::OpenAiApi),
            "anthropic_api" => Ok(Self::AnthropicApi),
            "openai_compat" => Ok(Self::OpenAiCompat),
            _ => Err(AppError::Validation(
                "Provider API non valido per il salvataggio della chiave nel Portachiavi."
                    .to_string(),
            )),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretStatus {
    pub configured: bool,
    pub hint: Option<String>,
}

/// Builds a non-sensitive masked display hint (`••••1234`) without ever exposing the key.
pub fn compute_secret_hint(secret: &str) -> String {
    let trimmed = secret.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 8 {
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("••••{tail}")
    } else {
        "••••".to_string()
    }
}

/// Scrubs any accidental occurrence of `secret` from error or diagnostic messages (`I24`).
pub fn redact_secret(text: &str, secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.len() < 4 {
        return text.to_string();
    }
    text.replace(trimmed, "[REDACTED]")
}

fn validate_secret_value(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::Validation(
            "Inserisci una chiave API valida.".to_string(),
        ));
    }
    if trimmed.len() > MAX_SECRET_LEN {
        return Err(AppError::Validation(
            "La chiave API supera la lunghezza massima consentita.".to_string(),
        ));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::Validation(
            "La chiave API contiene spazi o caratteri di controllo non validi.".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

#[cfg(not(test))]
mod backend {
    use super::{AppError, SecretSlot, KEYRING_SERVICE};

    pub fn set_raw(account: &str, value: &str) -> Result<(), AppError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| {
            AppError::Internal(format!("Impossibile accedere al Portachiavi di sistema: {e}"))
        })?;
        entry.set_password(value).map_err(|e| {
            AppError::Internal(format!("Salvataggio nel Portachiavi non riuscito: {e}"))
        })
    }

    pub fn get_raw(account: &str) -> Result<Option<String>, AppError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| {
            AppError::Internal(format!("Impossibile accedere al Portachiavi di sistema: {e}"))
        })?;
        match entry.get_password() {
            Ok(val) => {
                let trimmed = val.trim().to_string();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed))
                }
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(AppError::Internal(format!(
                "Lettura dal Portachiavi non riuscita: {e}"
            ))),
        }
    }

    pub fn delete_raw(account: &str) -> Result<(), AppError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account).map_err(|e| {
            AppError::Internal(format!("Impossibile accedere al Portachiavi di sistema: {e}"))
        })?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(AppError::Internal(format!(
                "Rimozione dal Portachiavi non riuscita: {e}"
            ))),
        }
    }

    pub fn set(slot: SecretSlot, value: &str) -> Result<(), AppError> {
        set_raw(slot.as_account_key(), value)
    }

    pub fn get(slot: SecretSlot) -> Result<Option<String>, AppError> {
        get_raw(slot.as_account_key())
    }

    pub fn delete(slot: SecretSlot) -> Result<(), AppError> {
        delete_raw(slot.as_account_key())
    }
}

#[cfg(test)]
mod backend {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    use super::{AppError, SecretSlot};

    fn store() -> &'static Mutex<HashMap<String, String>> {
        static STORE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn set_raw(account: &str, value: &str) -> Result<(), AppError> {
        store()
            .lock()
            .unwrap()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    pub fn get_raw(account: &str) -> Result<Option<String>, AppError> {
        Ok(store().lock().unwrap().get(account).cloned())
    }

    pub fn delete_raw(account: &str) -> Result<(), AppError> {
        store().lock().unwrap().remove(account);
        Ok(())
    }

    pub fn set(slot: SecretSlot, value: &str) -> Result<(), AppError> {
        set_raw(slot.as_account_key(), value)
    }

    pub fn get(slot: SecretSlot) -> Result<Option<String>, AppError> {
        get_raw(slot.as_account_key())
    }

    pub fn delete(slot: SecretSlot) -> Result<(), AppError> {
        delete_raw(slot.as_account_key())
    }
}

/// Deletes any legacy `seb_quit:active` Keychain entry from earlier versions so SEB quit
/// passwords are never persisted on disk or in the OS Keychain (`I6`, `I32`).
pub fn purge_legacy_seb_quit_slot() -> Result<(), AppError> {
    backend::delete_raw(SEB_QUIT_ACTIVE_ACCOUNT)
}

pub fn save_api_key(slot: SecretSlot, raw_key: &str) -> Result<SecretStatus, AppError> {
    let clean = validate_secret_value(raw_key)?;
    backend::set(slot, &clean)?;
    Ok(SecretStatus {
        configured: true,
        hint: Some(compute_secret_hint(&clean)),
    })
}

pub fn get_api_key(slot: SecretSlot) -> Result<Option<String>, AppError> {
    backend::get(slot)
}

pub fn delete_api_key(slot: SecretSlot) -> Result<SecretStatus, AppError> {
    backend::delete(slot)?;
    Ok(SecretStatus {
        configured: false,
        hint: None,
    })
}

pub fn get_secret_status(slot: SecretSlot) -> SecretStatus {
    match backend::get(slot) {
        Ok(Some(secret)) => SecretStatus {
            configured: true,
            hint: Some(compute_secret_hint(&secret)),
        },
        _ => SecretStatus {
            configured: false,
            hint: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_secret_store_hint_and_redaction() {
        let status = save_api_key(SecretSlot::OpenAiApi, "sk-test-secret-9876").unwrap();
        assert!(status.configured);
        assert_eq!(status.hint.as_deref(), Some("••••9876"));

        let loaded = get_api_key(SecretSlot::OpenAiApi).unwrap();
        assert_eq!(loaded.as_deref(), Some("sk-test-secret-9876"));

        let scrubbed = redact_secret(
            "HTTP 401 for key sk-test-secret-9876 on endpoint",
            "sk-test-secret-9876",
        );
        assert!(!scrubbed.contains("sk-test-secret-9876"));
        assert!(scrubbed.contains("[REDACTED]"));

        assert!(save_api_key(SecretSlot::OpenAiApi, "bad key with space").is_err());

        let cleared = delete_api_key(SecretSlot::OpenAiApi).unwrap();
        assert!(!cleared.configured);
        assert_eq!(cleared.hint, None);
    }

    #[test]
    fn test_seb_quit_password_keyring_single_slot_and_sqlite_remains_hashed() {
        let db = crate::db::Database::open_in_memory().expect("in_memory");
        let mut conn = db.lock_conn_sync();
        let cls = crate::db::queries::create_class(&conn, "5C", "2026/2027").unwrap();
        let _st = crate::db::queries::create_student(&conn, &cls.id, "Verdi", "Anna").unwrap();
        let exam = crate::db::queries::save_exam_with_questions(
            &mut conn,
            crate::models::SaveExamInput {
                id: None,
                title: "Verifica SEB Pwd".to_string(),
                subject: "Informatica".to_string(),
                duration_minutes: 45,
                pass_threshold_pct: 60.0,
                grade_rounding: 0.25,
                shuffle_questions: false,
                shuffle_options: false,
                lock_sections: false,
                render_prompt_code_as_image: false,
                grading_grid: crate::models::ExamGradingGrid::default(),
                questions: vec![crate::models::SaveQuestionInput {
                    id: None,
                    q_type: crate::models::QuestionType::Closed,
                    prompt_md: "2+2?".to_string(),
                    options: vec!["3".to_string(), "4".to_string()],
                    correct_option_indices: vec![1],
                    code_language: None,
                    starter_code: None,
                    allow_code_run: false,
                    code_setup_script: String::new(),
                    sample_stdin: String::new(),
                    max_points: 1.0,
                    rubric: String::new(),
                    rubric_criteria: Vec::new(),
                    reference_solution: String::new(),
                    variant_group_id: String::new(),
                    variant_label: String::new(),
                }],
            },
        )
        .unwrap();

        let plain_pwd = "ABCD-EFGH-2345";
        let sess = crate::db::queries::create_session_with_submissions(
            &mut conn,
            &crate::models::StartSessionInput {
                exam_id: exam.id,
                class_id: cls.id,
                network_mode: crate::models::NetworkMode::Localhost,
                tunnel_provider: None,
                lan_ip: None,
                seb_quit_password: plain_pwd.to_string(),
                require_seb_header: true,
                allow_auto_reauth: false,
                allowed_run_languages: Vec::new(),
                auto_close_on_expiry: true,
                seb_kiosk_mode: "create_new_desktop".to_string(),
            },
        )
        .unwrap();

        // Invariant I6: SQLite stores strictly "sha256:<hex>", never plaintext.
        let stored: String = conn
            .query_row(
                "SELECT seb_quit_password FROM sessions WHERE id = ?1",
                [&sess.id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(stored.starts_with("sha256:"));
        assert!(!stored.contains(plain_pwd));

        // Invariant I32: legacy Keychain slot is purged and no password is ever persisted.
        backend::set_raw(SEB_QUIT_ACTIVE_ACCOUNT, "legacy-entry").unwrap();
        purge_legacy_seb_quit_slot().unwrap();
        assert_eq!(backend::get_raw(SEB_QUIT_ACTIVE_ACCOUNT).unwrap(), None);
    }
}
