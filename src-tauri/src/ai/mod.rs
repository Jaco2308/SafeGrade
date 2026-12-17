//! Unified Multi-Provider AI Router for SafeGrade (`v0.3.0`).
//!
//! Supports:
//! - Direct HTTPS APIs (`gemini_api`, `openai_api`, `anthropic_api`) with OS Keychain secrets (`I24`)
//! - OpenAI-compatible local & remote servers (`openai_compat`: Colibrì `coli`, LM Studio, `llama.cpp`,
//!   OpenRouter, Groq, Mistral, DeepSeek, Custom) guarded against SSRF & redirects (`I26`)
//! - Local on-demand Ollama (`ollama`) at 0 MB RAM in standby + 1-click Gemma 4 setup
//! - Locked-down zero-tool CLIs (`agy`, `claude_cli`, `codex_cli`, `gemini_cli`; NO Hermes) (`I13`, `I25`)

pub mod cli_providers;
pub mod http_providers;
pub mod net_guard;
pub mod ollama_setup;

use std::sync::Arc;
use std::time::Instant;

use tokio::process::Child;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::ai::cli_providers::{check_cli_status, ExternalCliKind};
use crate::ai::http_providers::{
    DEFAULT_ANTHROPIC_API_MODEL, DEFAULT_GEMINI_API_MODEL, DEFAULT_OPENAI_API_MODEL,
    FALLBACK_ANTHROPIC_API_MODELS, FALLBACK_GEMINI_API_MODELS, FALLBACK_OPENAI_API_MODELS,
};
use crate::ai::net_guard::validate_ai_endpoint_url;
use crate::error::AppError;
use crate::models::{
    AiAuthorProgressEvent, AiProviderStatusItem, AiProviderTestResult, AppSettings,
};
use crate::secrets::{self, SecretSlot};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AiProviderId {
    Auto,
    GeminiApi,
    OpenAiApi,
    AnthropicApi,
    OpenAiCompat,
    Ollama,
    AgyCli,
    ClaudeCli,
    CodexCli,
    GeminiCli,
}

impl AiProviderId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::GeminiApi => "gemini_api",
            Self::OpenAiApi => "openai_api",
            Self::AnthropicApi => "anthropic_api",
            Self::OpenAiCompat => "openai_compat",
            Self::Ollama => "ollama",
            Self::AgyCli => "agy",
            Self::ClaudeCli => "claude_cli",
            Self::CodexCli => "codex_cli",
            Self::GeminiCli => "gemini_cli",
        }
    }

    pub fn from_str(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Ok(Self::Auto),
            "gemini_api" => Ok(Self::GeminiApi),
            "openai_api" => Ok(Self::OpenAiApi),
            "anthropic_api" => Ok(Self::AnthropicApi),
            "openai_compat" | "colibri" | "lm_studio" | "llama_cpp" => Ok(Self::OpenAiCompat),
            "ollama" => Ok(Self::Ollama),
            "agy" | "agy_cli" | "antigravity" => Ok(Self::AgyCli),
            "claude" | "claude_cli" => Ok(Self::ClaudeCli),
            "codex" | "codex_cli" => Ok(Self::CodexCli),
            "gemini" | "gemini_cli" => Ok(Self::GeminiCli),
            other => Err(AppError::Validation(format!(
                "Provider AI non supportato: “{other}”."
            ))),
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Auto => "Automatico",
            Self::GeminiApi => "Google Gemini API",
            Self::OpenAiApi => "OpenAI API",
            Self::AnthropicApi => "Anthropic Claude API",
            Self::OpenAiCompat => "OpenAI-Compatibile (Colibrì / LM Studio / altri)",
            Self::Ollama => "Ollama locale",
            Self::AgyCli => "Antigravity CLI (agy)",
            Self::ClaudeCli => "Claude Code CLI",
            Self::CodexCli => "OpenAI Codex CLI",
            Self::GeminiCli => "Gemini CLI",
        }
    }

    pub fn category(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::GeminiApi | Self::OpenAiApi | Self::AnthropicApi => "api",
            Self::Ollama | Self::OpenAiCompat => "local",
            Self::AgyCli | Self::ClaudeCli | Self::CodexCli | Self::GeminiCli => "cli",
        }
    }

    pub fn graded_by_column(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::AgyCli => "antigravity",
            _ => "ai",
        }
    }

    pub fn is_local(self, settings: &AppSettings) -> bool {
        match self {
            Self::Ollama => crate::ai_author::is_loopback_ollama_url(&settings.ollama_url),
            Self::OpenAiCompat => {
                let url = resolve_openai_compat_url(settings);
                validate_ai_endpoint_url(&url, false)
                    .map(|v| v.is_loopback)
                    .unwrap_or(false)
            }
            _ => false,
        }
    }
}

pub fn openai_compat_preset_url(preset: &str) -> &'static str {
    match preset.trim().to_ascii_lowercase().as_str() {
        "colibri" => "http://127.0.0.1:8080/v1",
        "lm_studio" => "http://127.0.0.1:1234/v1",
        "llama_cpp" => "http://127.0.0.1:8080/v1",
        "openrouter" => "https://openrouter.ai/api/v1",
        "groq" => "https://api.groq.com/openai/v1",
        "mistral" => "https://api.mistral.ai/v1",
        "deepseek" => "https://api.deepseek.com/v1",
        _ => "",
    }
}

pub fn resolve_openai_compat_url(settings: &AppSettings) -> String {
    let explicit = settings.openai_compat_url.trim();
    if !explicit.is_empty() {
        return explicit.to_string();
    }
    openai_compat_preset_url(&settings.openai_compat_preset).to_string()
}

pub fn default_model_for_provider(provider: AiProviderId, settings: &AppSettings) -> String {
    match provider {
        AiProviderId::GeminiApi => {
            if settings.gemini_api_model.trim().is_empty() {
                DEFAULT_GEMINI_API_MODEL.to_string()
            } else {
                settings.gemini_api_model.trim().to_string()
            }
        }
        AiProviderId::OpenAiApi => {
            if settings.openai_api_model.trim().is_empty() {
                DEFAULT_OPENAI_API_MODEL.to_string()
            } else {
                settings.openai_api_model.trim().to_string()
            }
        }
        AiProviderId::AnthropicApi => {
            if settings.anthropic_api_model.trim().is_empty() {
                DEFAULT_ANTHROPIC_API_MODEL.to_string()
            } else {
                settings.anthropic_api_model.trim().to_string()
            }
        }
        AiProviderId::OpenAiCompat => settings.openai_compat_model.trim().to_string(),
        AiProviderId::Ollama => {
            if settings.ollama_model.trim().is_empty() {
                "safegrade-docente:latest".to_string()
            } else {
                settings.ollama_model.trim().to_string()
            }
        }
        AiProviderId::AgyCli => {
            if settings.agy_model.trim().is_empty() {
                crate::agy::DEFAULT_AGY_MODEL.to_string()
            } else {
                settings.agy_model.trim().to_string()
            }
        }
        AiProviderId::ClaudeCli => settings.claude_cli_model.trim().to_string(),
        AiProviderId::CodexCli => settings.codex_cli_model.trim().to_string(),
        AiProviderId::GeminiCli => settings.gemini_cli_model.trim().to_string(),
        AiProviderId::Auto => String::new(),
    }
}

/// Robustly extracts the first valid JSON object `{ ... }` from raw LLM output,
/// tolerating markdown code fences and surrounding commentary while respecting string escapes.
pub fn extract_json_object_robust(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::Internal(
            "Il provider AI ha restituito una risposta vuota.".to_string(),
        ));
    }

    let stripped = if let Some(rest) = trimmed.strip_prefix("```json") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else if let Some(rest) = trimmed.strip_prefix("```") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else {
        trimmed
    };

    if stripped.starts_with('{') && serde_json::from_str::<serde_json::Value>(stripped).is_ok() {
        return Ok(stripped.to_string());
    }

    let bytes = stripped.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let mut depth: usize = 0;
            let mut in_string = false;
            let mut escaped = false;
            let mut j = i;
            while j < bytes.len() {
                let b = bytes[j];
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == b'"' {
                        in_string = false;
                    }
                } else {
                    match b {
                        b'"' => in_string = true,
                        b'{' => depth += 1,
                        b'}' => {
                            depth = depth.saturating_sub(1);
                            if depth == 0 {
                                let candidate = &stripped[i..=j];
                                if serde_json::from_str::<serde_json::Value>(candidate).is_ok() {
                                    return Ok(candidate.to_string());
                                }
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                j += 1;
            }
        }
        i += 1;
    }

    Err(AppError::Internal(
        "La risposta del provider AI non contiene un oggetto JSON valido.".to_string(),
    ))
}

/// Resolves an explicit provider or selects the first ready provider when set to `"auto"`.
pub async fn resolve_effective_provider(
    provider_override: Option<&str>,
    settings: &AppSettings,
) -> Result<AiProviderId, AppError> {
    let raw = provider_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(settings.ai_provider.trim());
    let requested = AiProviderId::from_str(raw)?;
    if requested != AiProviderId::Auto {
        return Ok(requested);
    }

    if crate::agy::resolve_agy_binary(&settings.agy_path).is_some() {
        let status = crate::agy::check_agy_status(&settings.agy_path).await;
        if status.authenticated {
            return Ok(AiProviderId::AgyCli);
        }
    }
    if secrets::get_secret_status(SecretSlot::GeminiApi).configured {
        return Ok(AiProviderId::GeminiApi);
    }
    if secrets::get_secret_status(SecretSlot::OpenAiApi).configured {
        return Ok(AiProviderId::OpenAiApi);
    }
    if secrets::get_secret_status(SecretSlot::AnthropicApi).configured {
        return Ok(AiProviderId::AnthropicApi);
    }
    let compat_url = resolve_openai_compat_url(settings);
    if !compat_url.is_empty() && !settings.openai_compat_model.trim().is_empty() {
        let compat_key = secrets::get_secret_status(SecretSlot::OpenAiCompat).configured;
        if let Ok(validated) = validate_ai_endpoint_url(&compat_url, compat_key) {
            if validated.is_loopback || compat_key {
                return Ok(AiProviderId::OpenAiCompat);
            }
        }
    }
    if crate::ai_author::resolve_ollama_binary().is_some() {
        let disk_models = crate::ai_author::list_installed_ollama_models_from_disk();
        if !disk_models.is_empty()
            || crate::grading::list_ollama_models(&settings.ollama_url)
                .await
                .is_ok_and(|m| !m.is_empty())
        {
            return Ok(AiProviderId::Ollama);
        }
    }
    if cli_providers::resolve_cli_binary(ExternalCliKind::Claude, &settings.claude_cli_path)
        .is_some()
    {
        return Ok(AiProviderId::ClaudeCli);
    }
    if cli_providers::resolve_cli_binary(ExternalCliKind::Codex, &settings.codex_cli_path).is_some()
    {
        return Ok(AiProviderId::CodexCli);
    }
    if cli_providers::resolve_cli_binary(ExternalCliKind::Gemini, &settings.gemini_cli_path)
        .is_some()
    {
        return Ok(AiProviderId::GeminiCli);
    }

    Err(AppError::Validation(
        "Nessun motore AI configurato o pronto. Apri Impostazioni → Motori AI per collegare una chiave API, Ollama locale o una CLI."
            .to_string(),
    ))
}

fn require_key(slot: SecretSlot, label: &str) -> Result<String, AppError> {
    secrets::get_api_key(slot)?.ok_or_else(|| {
        AppError::Validation(format!(
            "Chiave API mancante per {label}. Inseriscila in Impostazioni → Motori AI."
        ))
    })
}

/// Unified entry point for structured JSON authoring and grading across all AI providers.
#[allow(clippy::too_many_arguments)]
pub async fn call_structured_json(
    settings: &AppSettings,
    ollama_slot: &Arc<Mutex<Option<Child>>>,
    provider_override: Option<&str>,
    model_override: Option<&str>,
    schema: serde_json::Value,
    json_skeleton_hint: Option<String>,
    temperature: f64,
    system_msg: String,
    user_msg: String,
    allow_web_search: bool,
    cancel: CancellationToken,
    on_progress: Option<Arc<dyn Fn(AiAuthorProgressEvent) + Send + Sync>>,
) -> Result<(AiProviderId, String), AppError> {
    let provider = resolve_effective_provider(provider_override, settings).await?;
    let model = model_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| default_model_for_provider(provider, settings));

    let emit = |status: &str| {
        if let Some(ref cb) = on_progress {
            cb(AiAuthorProgressEvent {
                tokens: 0,
                tokens_per_sec: 0.0,
                model: if model.is_empty() {
                    provider.display_name().to_string()
                } else {
                    model.clone()
                },
                status: status.to_string(),
            });
        }
    };

    let raw = match provider {
        AiProviderId::Ollama => {
            crate::ai_author::ensure_ollama_running(ollama_slot, &settings.ollama_url).await?;
            let timeout_secs: u64 = settings
                .ollama_timeout_secs
                .trim()
                .parse()
                .ok()
                .filter(|&s| (10..=600).contains(&s))
                .unwrap_or(180)
                .max(120);
            crate::ai_author::call_ollama_exam_json(
                &settings.ollama_url,
                &model,
                timeout_secs,
                temperature,
                schema,
                json_skeleton_hint,
                system_msg,
                user_msg,
                cancel,
                on_progress,
            )
            .await?
        }
        AiProviderId::AgyCli => {
            crate::agy::call_agy_structured_json(
                &settings.agy_path,
                &model,
                schema,
                json_skeleton_hint,
                system_msg,
                user_msg,
                allow_web_search,
                cancel,
                on_progress,
            )
            .await?
        }
        AiProviderId::GeminiApi => {
            let api_key = require_key(SecretSlot::GeminiApi, "Google Gemini API")?;
            emit("loading");
            let out = http_providers::call_gemini_api(
                &model,
                &api_key,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::OpenAiApi => {
            let api_key = require_key(SecretSlot::OpenAiApi, "OpenAI API")?;
            emit("loading");
            let out = http_providers::call_openai_api(
                &model,
                &api_key,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::AnthropicApi => {
            let api_key = require_key(SecretSlot::AnthropicApi, "Anthropic Claude API")?;
            emit("loading");
            let out = http_providers::call_anthropic_api(
                &model,
                &api_key,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::OpenAiCompat => {
            let base_url = resolve_openai_compat_url(settings);
            if model.trim().is_empty() {
                return Err(AppError::Validation(
                    "Specifica il nome del modello per l’endpoint OpenAI-compatibile in Impostazioni → Motori AI."
                        .to_string(),
                ));
            }
            let api_key = secrets::get_api_key(SecretSlot::OpenAiCompat)?;
            emit("loading");
            let out = http_providers::call_openai_compat(
                &base_url,
                &model,
                api_key.as_deref(),
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::ClaudeCli => {
            emit("loading");
            let out = cli_providers::call_external_cli_structured_json(
                ExternalCliKind::Claude,
                &settings.claude_cli_path,
                &model,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::CodexCli => {
            emit("loading");
            let out = cli_providers::call_external_cli_structured_json(
                ExternalCliKind::Codex,
                &settings.codex_cli_path,
                &model,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::GeminiCli => {
            emit("loading");
            let out = cli_providers::call_external_cli_structured_json(
                ExternalCliKind::Gemini,
                &settings.gemini_cli_path,
                &model,
                &schema,
                json_skeleton_hint.as_deref(),
                &system_msg,
                &user_msg,
                allow_web_search,
                &cancel,
            )
            .await?;
            emit("done");
            out
        }
        AiProviderId::Auto => unreachable!("resolved above"),
    };

    let clean_json = extract_json_object_robust(&raw)?;
    Ok((provider, clean_json))
}

/// Returns status and metadata for all supported AI providers without waking Ollama
/// or sending remote traffic to cloud APIs.
pub async fn list_ai_providers_status(settings: &AppSettings) -> Vec<AiProviderStatusItem> {
    let compat_url = resolve_openai_compat_url(settings);
    let compat_is_loopback = validate_ai_endpoint_url(&compat_url, false)
        .map(|v| v.is_loopback)
        .unwrap_or(false);

    let ollama_installed = crate::ai_author::resolve_ollama_binary().is_some();

    let (agy_st, claude_st, codex_st, gemini_cli_st, ollama_res, compat_local_models) = tokio::join!(
        crate::agy::check_agy_status(&settings.agy_path),
        check_cli_status(ExternalCliKind::Claude, &settings.claude_cli_path),
        check_cli_status(ExternalCliKind::Codex, &settings.codex_cli_path),
        check_cli_status(ExternalCliKind::Gemini, &settings.gemini_cli_path),
        crate::grading::list_ollama_models(&settings.ollama_url),
        async {
            if compat_is_loopback && !compat_url.is_empty() {
                http_providers::list_openai_compat_models(&compat_url, None, 1)
                    .await
                    .ok()
            } else {
                None
            }
        }
    );

    let gemini_secret = secrets::get_secret_status(SecretSlot::GeminiApi);
    let openai_secret = secrets::get_secret_status(SecretSlot::OpenAiApi);
    let anthropic_secret = secrets::get_secret_status(SecretSlot::AnthropicApi);
    let compat_secret = secrets::get_secret_status(SecretSlot::OpenAiCompat);

    let (ollama_ready, ollama_models, ollama_detail, ollama_err) = match ollama_res {
        Ok(models) => (
            !models.is_empty(),
            models,
            Some("Attivo".to_string()),
            None,
        ),
        Err(err) => {
            if ollama_installed && crate::ai_author::is_loopback_ollama_url(&settings.ollama_url) {
                let disk_models = crate::ai_author::list_installed_ollama_models_from_disk();
                let detail = if disk_models.is_empty() {
                    "Installato · nessun modello scaricato".to_string()
                } else {
                    "Standby (0 MB RAM) · avvio on-demand".to_string()
                };
                (!disk_models.is_empty(), disk_models, Some(detail), None)
            } else if !ollama_installed {
                (
                    false,
                    Vec::new(),
                    Some("Non installato".to_string()),
                    None,
                )
            } else {
                (false, Vec::new(), None, Some(err.to_string()))
            }
        }
    };

    let compat_models = compat_local_models.clone().unwrap_or_default();
    let compat_configured = !compat_url.is_empty()
        && (!settings.openai_compat_model.trim().is_empty() || !compat_models.is_empty())
        && (compat_is_loopback || compat_secret.configured);
    let compat_ready = if compat_is_loopback {
        compat_local_models.is_some()
            && (!settings.openai_compat_model.trim().is_empty() || !compat_models.is_empty())
    } else {
        compat_configured
    };
    let compat_detail = if compat_url.is_empty() {
        Some("URL non configurato".to_string())
    } else if compat_is_loopback {
        if compat_local_models.is_some() {
            Some(format!("Server locale attivo ({compat_url})"))
        } else {
            Some(format!("Server locale non in ascolto ({compat_url})"))
        }
    } else if compat_secret.configured {
        Some(format!("Endpoint remoto ({compat_url})"))
    } else {
        Some("Inserisci chiave API per endpoint remoto".to_string())
    };

    vec![
        AiProviderStatusItem {
            id: AiProviderId::GeminiApi.as_str().to_string(),
            display_name: AiProviderId::GeminiApi.display_name().to_string(),
            category: "api".to_string(),
            is_local: false,
            configured: gemini_secret.configured,
            ready: gemini_secret.configured,
            active_model: default_model_for_provider(AiProviderId::GeminiApi, settings),
            available_models: FALLBACK_GEMINI_API_MODELS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: gemini_secret.hint,
            detail: Some(if gemini_secret.configured {
                "Chiave salvata nel Portachiavi OS".to_string()
            } else {
                "Chiave API Google AI Studio non impostata".to_string()
            }),
            error: None,
            binary_path: None,
        },
        AiProviderStatusItem {
            id: AiProviderId::OpenAiApi.as_str().to_string(),
            display_name: AiProviderId::OpenAiApi.display_name().to_string(),
            category: "api".to_string(),
            is_local: false,
            configured: openai_secret.configured,
            ready: openai_secret.configured,
            active_model: default_model_for_provider(AiProviderId::OpenAiApi, settings),
            available_models: FALLBACK_OPENAI_API_MODELS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: openai_secret.hint,
            detail: Some(if openai_secret.configured {
                "Chiave salvata nel Portachiavi OS".to_string()
            } else {
                "Chiave API OpenAI non impostata".to_string()
            }),
            error: None,
            binary_path: None,
        },
        AiProviderStatusItem {
            id: AiProviderId::AnthropicApi.as_str().to_string(),
            display_name: AiProviderId::AnthropicApi.display_name().to_string(),
            category: "api".to_string(),
            is_local: false,
            configured: anthropic_secret.configured,
            ready: anthropic_secret.configured,
            active_model: default_model_for_provider(AiProviderId::AnthropicApi, settings),
            available_models: FALLBACK_ANTHROPIC_API_MODELS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: anthropic_secret.hint,
            detail: Some(if anthropic_secret.configured {
                "Chiave salvata nel Portachiavi OS".to_string()
            } else {
                "Chiave API Anthropic non impostata".to_string()
            }),
            error: None,
            binary_path: None,
        },
        AiProviderStatusItem {
            id: AiProviderId::Ollama.as_str().to_string(),
            display_name: AiProviderId::Ollama.display_name().to_string(),
            category: "local".to_string(),
            is_local: crate::ai_author::is_loopback_ollama_url(&settings.ollama_url),
            configured: ollama_installed || !ollama_models.is_empty(),
            ready: ollama_ready,
            active_model: default_model_for_provider(AiProviderId::Ollama, settings),
            available_models: ollama_models,
            key_hint: None,
            detail: ollama_detail,
            error: ollama_err,
            binary_path: crate::ai_author::resolve_ollama_binary()
                .map(|p| p.display().to_string()),
        },
        AiProviderStatusItem {
            id: AiProviderId::OpenAiCompat.as_str().to_string(),
            display_name: AiProviderId::OpenAiCompat.display_name().to_string(),
            category: "local".to_string(),
            is_local: compat_is_loopback,
            configured: compat_configured,
            ready: compat_ready,
            active_model: default_model_for_provider(AiProviderId::OpenAiCompat, settings),
            available_models: compat_models,
            key_hint: compat_secret.hint,
            detail: compat_detail,
            error: None,
            binary_path: None,
        },
        AiProviderStatusItem {
            id: AiProviderId::AgyCli.as_str().to_string(),
            display_name: AiProviderId::AgyCli.display_name().to_string(),
            category: "cli".to_string(),
            is_local: false,
            configured: agy_st.found,
            ready: agy_st.found && agy_st.authenticated,
            active_model: default_model_for_provider(AiProviderId::AgyCli, settings),
            available_models: agy_st.models,
            key_hint: None,
            detail: agy_st.account.or_else(|| {
                if agy_st.found {
                    Some("Accesso richiesto".to_string())
                } else {
                    Some("CLI non installata".to_string())
                }
            }),
            error: agy_st.error,
            binary_path: agy_st.path,
        },
        AiProviderStatusItem {
            id: AiProviderId::ClaudeCli.as_str().to_string(),
            display_name: AiProviderId::ClaudeCli.display_name().to_string(),
            category: "cli".to_string(),
            is_local: false,
            configured: claude_st.found,
            ready: claude_st.ready,
            active_model: default_model_for_provider(AiProviderId::ClaudeCli, settings),
            available_models: ExternalCliKind::Claude
                .fallback_models()
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: None,
            detail: claude_st.version.or_else(|| {
                if claude_st.found {
                    Some("Trovata".to_string())
                } else {
                    Some("CLI non installata".to_string())
                }
            }),
            error: claude_st.error,
            binary_path: claude_st.path,
        },
        AiProviderStatusItem {
            id: AiProviderId::CodexCli.as_str().to_string(),
            display_name: AiProviderId::CodexCli.display_name().to_string(),
            category: "cli".to_string(),
            is_local: false,
            configured: codex_st.found,
            ready: codex_st.ready,
            active_model: default_model_for_provider(AiProviderId::CodexCli, settings),
            available_models: ExternalCliKind::Codex
                .fallback_models()
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: None,
            detail: codex_st.version.or_else(|| {
                if codex_st.found {
                    Some("Trovata".to_string())
                } else {
                    Some("CLI non installata".to_string())
                }
            }),
            error: codex_st.error,
            binary_path: codex_st.path,
        },
        AiProviderStatusItem {
            id: AiProviderId::GeminiCli.as_str().to_string(),
            display_name: AiProviderId::GeminiCli.display_name().to_string(),
            category: "cli".to_string(),
            is_local: false,
            configured: gemini_cli_st.found,
            ready: gemini_cli_st.ready,
            active_model: default_model_for_provider(AiProviderId::GeminiCli, settings),
            available_models: ExternalCliKind::Gemini
                .fallback_models()
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            key_hint: None,
            detail: gemini_cli_st.version.or_else(|| {
                if gemini_cli_st.found {
                    Some("Trovata".to_string())
                } else {
                    Some("CLI non installata".to_string())
                }
            }),
            error: gemini_cli_st.error,
            binary_path: gemini_cli_st.path,
        },
    ]
}

/// Runs a zero-token connectivity / authentication check for a single AI provider.
pub async fn test_ai_provider(
    settings: &AppSettings,
    ollama_slot: &Arc<Mutex<Option<Child>>>,
    provider_id: &str,
) -> Result<AiProviderTestResult, AppError> {
    let provider = AiProviderId::from_str(provider_id)?;
    let started = Instant::now();

    let (ok, message, models) = match provider {
        AiProviderId::Auto => {
            let resolved = resolve_effective_provider(None, settings).await?;
            return Box::pin(test_ai_provider(settings, ollama_slot, resolved.as_str())).await;
        }
        AiProviderId::GeminiApi => {
            let key = require_key(SecretSlot::GeminiApi, "Google Gemini API")?;
            let models = http_providers::test_gemini_api_connection(&key).await?;
            (
                true,
                format!("Connessione Gemini API riuscita ({} modelli disponibili).", models.len()),
                models,
            )
        }
        AiProviderId::OpenAiApi => {
            let key = require_key(SecretSlot::OpenAiApi, "OpenAI API")?;
            let models = http_providers::list_openai_compat_models(
                "https://api.openai.com/v1",
                Some(&key),
                8,
            )
            .await?;
            (
                true,
                format!("Connessione OpenAI API riuscita ({} modelli trovati).", models.len()),
                models,
            )
        }
        AiProviderId::AnthropicApi => {
            let key = require_key(SecretSlot::AnthropicApi, "Anthropic Claude API")?;
            let models = http_providers::test_anthropic_api_connection(&key).await?;
            (
                true,
                format!(
                    "Connessione Anthropic API riuscita ({} modelli disponibili).",
                    models.len()
                ),
                models,
            )
        }
        AiProviderId::OpenAiCompat => {
            let base_url = resolve_openai_compat_url(settings);
            let key = secrets::get_api_key(SecretSlot::OpenAiCompat)?;
            let models =
                http_providers::list_openai_compat_models(&base_url, key.as_deref(), 8).await?;
            (
                true,
                format!("Server raggiungibile ({} modelli esposti).", models.len()),
                models,
            )
        }
        AiProviderId::Ollama => {
            crate::ai_author::ensure_ollama_running(ollama_slot, &settings.ollama_url).await?;
            let models = crate::grading::list_ollama_models(&settings.ollama_url).await?;
            (
                !models.is_empty(),
                if models.is_empty() {
                    "Ollama attivo ma nessun modello installato. Usa la configurazione guidata 1-clic."
                        .to_string()
                } else {
                    format!("Ollama attivo con {} modelli disponibili.", models.len())
                },
                models,
            )
        }
        AiProviderId::AgyCli => {
            let st = crate::agy::check_agy_status(&settings.agy_path).await;
            if st.found && st.authenticated {
                (
                    true,
                    format!(
                        "Antigravity autenticato ({}).",
                        st.account.as_deref().unwrap_or("account attivo")
                    ),
                    st.models,
                )
            } else {
                return Err(AppError::Validation(
                    st.error.unwrap_or_else(|| {
                        "Antigravity CLI non pronta o accesso non effettuato.".to_string()
                    }),
                ));
            }
        }
        AiProviderId::ClaudeCli => {
            let st = check_cli_status(ExternalCliKind::Claude, &settings.claude_cli_path).await;
            if !st.ready {
                return Err(AppError::Validation(
                    st.error
                        .unwrap_or_else(|| "Claude Code CLI non disponibile.".to_string()),
                ));
            }
            (
                true,
                format!(
                    "Claude Code CLI pronta ({}).",
                    st.version.as_deref().unwrap_or("ok")
                ),
                ExternalCliKind::Claude
                    .fallback_models()
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            )
        }
        AiProviderId::CodexCli => {
            let st = check_cli_status(ExternalCliKind::Codex, &settings.codex_cli_path).await;
            if !st.ready {
                return Err(AppError::Validation(
                    st.error
                        .unwrap_or_else(|| "OpenAI Codex CLI non disponibile.".to_string()),
                ));
            }
            (
                true,
                format!(
                    "OpenAI Codex CLI pronta ({}).",
                    st.version.as_deref().unwrap_or("ok")
                ),
                ExternalCliKind::Codex
                    .fallback_models()
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            )
        }
        AiProviderId::GeminiCli => {
            let st = check_cli_status(ExternalCliKind::Gemini, &settings.gemini_cli_path).await;
            if !st.ready {
                return Err(AppError::Validation(
                    st.error
                        .unwrap_or_else(|| "Gemini CLI non disponibile.".to_string()),
                ));
            }
            (
                true,
                format!(
                    "Gemini CLI pronta ({}).",
                    st.version.as_deref().unwrap_or("ok")
                ),
                ExternalCliKind::Gemini
                    .fallback_models()
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            )
        }
    };

    Ok(AiProviderTestResult {
        ok,
        provider_id: provider.as_str().to_string(),
        message,
        models,
        latency_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_json_object_robust_handles_fences_prose_and_escaped_braces() {
        let noisy = "Ecco il JSON richiesto:\n```json\n{\"comment\": \"Usa {x} e \\\"y\\\"\", \"points_awarded\": 4.5}\n```\nFatto.";
        let extracted = extract_json_object_robust(noisy).unwrap();
        let val: serde_json::Value = serde_json::from_str(&extracted).unwrap();
        assert_eq!(val["points_awarded"], 4.5);
        assert_eq!(val["comment"], "Usa {x} e \"y\"");

        assert!(extract_json_object_robust("nessun json qui").is_err());
    }

    #[test]
    fn test_provider_ids_reject_hermes_and_map_presets() {
        assert_eq!(AiProviderId::from_str("auto").unwrap(), AiProviderId::Auto);
        assert_eq!(
            AiProviderId::from_str("gemini_api").unwrap(),
            AiProviderId::GeminiApi
        );
        assert_eq!(
            AiProviderId::from_str("claude_cli").unwrap(),
            AiProviderId::ClaudeCli
        );
        assert!(AiProviderId::from_str("hermes").is_err());
        assert_eq!(openai_compat_preset_url("colibri"), "http://127.0.0.1:8080/v1");
        assert_eq!(openai_compat_preset_url("lm_studio"), "http://127.0.0.1:1234/v1");
        assert_eq!(
            openai_compat_preset_url("openrouter"),
            "https://openrouter.ai/api/v1"
        );
    }
}
