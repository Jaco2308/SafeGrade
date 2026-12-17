//! Direct Rust HTTP AI providers (`gemini_api`, `openai_api`, `anthropic_api`, `openai_compat`).
//!
//! All calls originate from the Rust backend (never the WebView), enforce anti-SSRF / no-redirect
//! guards (`net_guard`), never pass secrets in query strings, and redact keys from errors (`I24`, `I26`).

use tokio_util::sync::CancellationToken;

use crate::ai::net_guard::{
    build_guarded_client, read_bounded_response_text, validate_ai_endpoint_url,
    validate_model_slug, MAX_AI_RESPONSE_BYTES,
};
use crate::error::AppError;
use crate::secrets::redact_secret;

pub const DEFAULT_GEMINI_API_MODEL: &str = "gemini-2.5-flash";
pub const DEFAULT_OPENAI_API_MODEL: &str = "gpt-4.1-mini";
pub const DEFAULT_ANTHROPIC_API_MODEL: &str = "claude-sonnet-4-6";

pub const FALLBACK_GEMINI_API_MODELS: &[&str] = &[
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gemini-2.5-flash-lite",
];

pub const FALLBACK_OPENAI_API_MODELS: &[&str] = &[
    "gpt-4.1-mini",
    "gpt-4.1",
    "gpt-4o-mini",
    "gpt-4o",
    "o4-mini",
];

pub const FALLBACK_ANTHROPIC_API_MODELS: &[&str] = &[
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-opus-4-6",
];

/// Recursively normalizes a JSON Schema for OpenAI Strict Structured Outputs
/// (`additionalProperties: false`, all object properties in `required`, and stripping keywords
/// rejected by OpenAI `strict: true` / Codex `--output-schema` such as `minItems`/`maxItems`).
pub fn prepare_openai_strict_schema(schema: &serde_json::Value) -> serde_json::Value {
    match schema {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if matches!(k.as_str(), "minItems" | "maxItems" | "minimum" | "maximum") {
                    continue;
                }
                if k == "properties" {
                    if let Some(props) = v.as_object() {
                        let mut new_props = serde_json::Map::new();
                        for (pk, pv) in props {
                            new_props.insert(pk.clone(), prepare_openai_strict_schema(pv));
                        }
                        out.insert(k.clone(), serde_json::Value::Object(new_props));
                        continue;
                    }
                }
                if k == "items" {
                    out.insert(k.clone(), prepare_openai_strict_schema(v));
                    continue;
                }
                out.insert(k.clone(), v.clone());
            }
            if out.get("type").and_then(|t| t.as_str()) == Some("object") {
                out.insert(
                    "additionalProperties".to_string(),
                    serde_json::Value::Bool(false),
                );
                if let Some(props) = out.get("properties").and_then(|p| p.as_object()) {
                    let all_keys: Vec<serde_json::Value> = props
                        .keys()
                        .map(|k| serde_json::Value::String(k.clone()))
                        .collect();
                    out.insert("required".to_string(), serde_json::Value::Array(all_keys));
                }
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(prepare_openai_strict_schema).collect())
        }
        other => other.clone(),
    }
}

/// Normalizes a JSON Schema for Google Gemini `responseJsonSchema` / `responseSchema`:
/// converts `type: ["T", "null"]` unions into `type: "T", nullable: true`, drops `null`
/// entries from `enum`, and replaces integer `enum` arrays with `minimum`/`maximum`.
pub fn prepare_gemini_schema(schema: &serde_json::Value) -> serde_json::Value {
    match schema {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            let mut nullable = false;
            let mut primary_type: Option<String> = None;

            if let Some(t) = map.get("type") {
                if let Some(arr) = t.as_array() {
                    for item in arr {
                        match item.as_str() {
                            Some("null") => nullable = true,
                            Some(other) if primary_type.is_none() => {
                                primary_type = Some(other.to_string());
                            }
                            _ => {}
                        }
                    }
                } else if let Some(s) = t.as_str() {
                    primary_type = Some(s.to_string());
                }
            }

            for (k, v) in map {
                if k == "type" {
                    if let Some(ref pt) = primary_type {
                        out.insert("type".to_string(), serde_json::Value::String(pt.clone()));
                    } else {
                        out.insert(k.clone(), v.clone());
                    }
                    continue;
                }
                if k == "enum" {
                    if let Some(arr) = v.as_array() {
                        if primary_type.as_deref() == Some("integer") {
                            let nums: Vec<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
                            if let (Some(&min_v), Some(&max_v)) =
                                (nums.iter().min(), nums.iter().max())
                            {
                                out.insert("minimum".to_string(), serde_json::json!(min_v));
                                out.insert("maximum".to_string(), serde_json::json!(max_v));
                            }
                            continue;
                        }
                        let cleaned: Vec<serde_json::Value> =
                            arr.iter().filter(|x| !x.is_null()).cloned().collect();
                        if !cleaned.is_empty() {
                            out.insert("enum".to_string(), serde_json::Value::Array(cleaned));
                        }
                        continue;
                    }
                }
                if k == "properties" {
                    if let Some(props) = v.as_object() {
                        let mut new_props = serde_json::Map::new();
                        for (pk, pv) in props {
                            new_props.insert(pk.clone(), prepare_gemini_schema(pv));
                        }
                        out.insert(k.clone(), serde_json::Value::Object(new_props));
                        continue;
                    }
                }
                if k == "items" {
                    out.insert(k.clone(), prepare_gemini_schema(v));
                    continue;
                }
                out.insert(k.clone(), v.clone());
            }

            if nullable {
                out.insert("nullable".to_string(), serde_json::Value::Bool(true));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(prepare_gemini_schema).collect())
        }
        other => other.clone(),
    }
}

fn enrich_system_with_schema_and_skeleton(
    system_msg: &str,
    schema: &serde_json::Value,
    skeleton_hint: Option<&str>,
    include_full_schema: bool,
) -> String {
    let mut out = system_msg.to_string();
    if include_full_schema {
        if let Ok(compact) = serde_json::to_string(schema) {
            out.push_str("\n\nSCHEMA JSON OBBLIGATORIO (rispondi SOLO con JSON valido):\n");
            out.push_str(&compact);
        }
    }
    if let Some(skel) = skeleton_hint.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("\n\nESEMPIO STRUTTURA JSON:\n");
        out.push_str(skel);
    }
    out
}

async fn send_cancellable(
    fut: impl std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
    cancel: &CancellationToken,
    secret: Option<&str>,
) -> Result<reqwest::Response, AppError> {
    tokio::select! {
        _ = cancel.cancelled() => Err(AppError::Validation("Operazione AI annullata.".to_string())),
        res = fut => res.map_err(|e| {
            let msg = format!("Errore connessione al provider AI: {e}");
            AppError::Internal(secret.map(|s| redact_secret(&msg, s)).unwrap_or(msg))
        }),
    }
}

fn format_http_error(provider: &str, status: reqwest::StatusCode, body: &str, secret: Option<&str>) -> AppError {
    let snippet: String = body.trim().chars().take(280).collect();
    let raw = format!("{provider} ha risposto con stato {status}: {snippet}");
    let clean = secret.map(|s| redact_secret(&raw, s)).unwrap_or(raw);
    AppError::Internal(clean)
}

pub fn extract_gemini_response_text(body: &serde_json::Value) -> Result<String, AppError> {
    let parts = body
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|cand| cand.get("content"))
        .and_then(|cnt| cnt.get("parts"))
        .and_then(|p| p.as_array())
        .ok_or_else(|| {
            AppError::Internal("Risposta Gemini API priva di contenuto valido.".to_string())
        })?;
    let mut out = String::new();
    for part in parts {
        if let Some(txt) = part.get("text").and_then(|t| t.as_str()) {
            out.push_str(txt);
        }
    }
    if out.trim().is_empty() {
        return Err(AppError::Internal(
            "Gemini API ha restituito una risposta vuota.".to_string(),
        ));
    }
    Ok(out)
}

pub fn extract_openai_chat_text(body: &serde_json::Value) -> Result<String, AppError> {
    let content = body
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|msg| msg.get("content"))
        .and_then(|c| c.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Internal("Risposta OpenAI/compatibile priva di contenuto testuale.".to_string())
        })?;
    Ok(content.to_string())
}

pub fn extract_openai_responses_text(body: &serde_json::Value) -> Result<String, AppError> {
    if let Some(txt) = body
        .get("output_text")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(txt.to_string());
    }
    let mut out = String::new();
    if let Some(items) = body.get("output").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(contents) = item.get("content").and_then(|v| v.as_array()) {
                for part in contents {
                    if let Some(txt) = part.get("text").and_then(|v| v.as_str()) {
                        out.push_str(txt);
                    }
                }
            }
        }
    }
    if out.trim().is_empty() {
        return Err(AppError::Internal(
            "Risposta OpenAI Responses API priva di contenuto testuale.".to_string(),
        ));
    }
    Ok(out)
}

pub fn extract_anthropic_tool_json(body: &serde_json::Value) -> Result<String, AppError> {
    let blocks = body
        .get("content")
        .and_then(|c| c.as_array())
        .ok_or_else(|| {
            AppError::Internal("Risposta Anthropic API priva di blocchi content.".to_string())
        })?;
    for block in blocks {
        if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
            if let Some(input) = block.get("input") {
                return serde_json::to_string(input).map_err(|e| {
                    AppError::Internal(format!("Serializzazione JSON Anthropic fallita: {e}"))
                });
            }
        }
    }
    for block in blocks {
        if block.get("type").and_then(|t| t.as_str()) == Some("text") {
            if let Some(txt) = block.get("text").and_then(|t| t.as_str()) {
                if !txt.trim().is_empty() {
                    return Ok(txt.to_string());
                }
            }
        }
    }
    Err(AppError::Internal(
        "Anthropic API non ha restituito un payload JSON strutturato.".to_string(),
    ))
}

#[allow(clippy::too_many_arguments)]
pub async fn call_gemini_api(
    model: &str,
    api_key: &str,
    schema: &serde_json::Value,
    json_skeleton_hint: Option<&str>,
    system_msg: &str,
    user_msg: &str,
    allow_web_search: bool,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let safe_model = validate_model_slug(if model.trim().is_empty() {
        DEFAULT_GEMINI_API_MODEL
    } else {
        model
    })?;
    let endpoint = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{safe_model}:generateContent"
    );
    let validated = validate_ai_endpoint_url(&endpoint, true)?;
    let client = build_guarded_client(validated.is_loopback, 240)?;

    let gemini_schema = prepare_gemini_schema(schema);
    let sys_with_skel =
        enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, false);

    let mut payload = serde_json::json!({
        "system_instruction": {
            "parts": [{ "text": sys_with_skel }]
        },
        "contents": [
            {
                "role": "user",
                "parts": [{ "text": user_msg }]
            }
        ],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseJsonSchema": gemini_schema,
            "temperature": 0.25
        }
    });
    if allow_web_search {
        payload["tools"] = serde_json::json!([{ "google_search": {} }]);
    }

    // API key sent strictly via header (`x-goog-api-key`), never in URL query parameters (`I24`).
    let resp = send_cancellable(
        client
            .post(&validated.normalized)
            .header("x-goog-api-key", api_key)
            .json(&payload)
            .send(),
        cancel,
        Some(api_key),
    )
    .await?;

    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
    if status.is_success() {
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| AppError::Internal(format!("Risposta JSON Gemini API non valida: {e}")))?;
        return extract_gemini_response_text(&parsed);
    }

    // Some Gemini model variants reject combining `google_search` + `responseJsonSchema` (or
    // complex nested schemas) with HTTP 400; retry cleanly with schema & skeleton in system prompt.
    if status == reqwest::StatusCode::BAD_REQUEST
        || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY
    {
        let fallback_sys =
            enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, true);
        let mut fallback_payload = serde_json::json!({
            "system_instruction": {
                "parts": [{ "text": fallback_sys }]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [{ "text": user_msg }]
                }
            ],
            "generationConfig": if allow_web_search {
                serde_json::json!({ "temperature": 0.25 })
            } else {
                serde_json::json!({
                    "responseMimeType": "application/json",
                    "temperature": 0.25
                })
            }
        });
        if allow_web_search {
            fallback_payload["tools"] = serde_json::json!([{ "google_search": {} }]);
        }
        let resp2 = send_cancellable(
            client
                .post(&validated.normalized)
                .header("x-goog-api-key", api_key)
                .json(&fallback_payload)
                .send(),
            cancel,
            Some(api_key),
        )
        .await?;
        let status2 = resp2.status();
        let text2 = read_bounded_response_text(resp2, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
        if status2.is_success() {
            let parsed2: serde_json::Value = serde_json::from_str(&text2).map_err(|e| {
                AppError::Internal(format!("Risposta JSON Gemini API non valida: {e}"))
            })?;
            return extract_gemini_response_text(&parsed2);
        }
        return Err(format_http_error(
            "Gemini API",
            status2,
            &text2,
            Some(api_key),
        ));
    }

    Err(format_http_error(
        "Gemini API",
        status,
        &text,
        Some(api_key),
    ))
}

#[allow(clippy::too_many_arguments)]
pub async fn call_openai_api(
    model: &str,
    api_key: &str,
    schema: &serde_json::Value,
    json_skeleton_hint: Option<&str>,
    system_msg: &str,
    user_msg: &str,
    allow_web_search: bool,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let safe_model = validate_model_slug(if model.trim().is_empty() {
        DEFAULT_OPENAI_API_MODEL
    } else {
        model
    })?;
    let strict_schema = prepare_openai_strict_schema(schema);
    let sys_with_skel =
        enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, false);

    // When read-only web search is requested, use OpenAI's official Responses API with
    // `web_search_preview`, falling back seamlessly to `/v1/chat/completions` if unsupported.
    if allow_web_search {
        let resp_url = validate_ai_endpoint_url("https://api.openai.com/v1/responses", true)?;
        let resp_client = build_guarded_client(resp_url.is_loopback, 240)?;
        let responses_payload = serde_json::json!({
            "model": safe_model,
            "instructions": sys_with_skel,
            "input": user_msg,
            "tools": [{ "type": "web_search_preview" }],
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": "safegrade_structured_output",
                    "strict": true,
                    "schema": strict_schema
                }
            }
        });
        let resp = send_cancellable(
            resp_client
                .post(&resp_url.normalized)
                .bearer_auth(api_key)
                .json(&responses_payload)
                .send(),
            cancel,
            Some(api_key),
        )
        .await?;
        let status = resp.status();
        let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
        if status.is_success() {
            let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
                AppError::Internal(format!("Risposta JSON OpenAI Responses API non valida: {e}"))
            })?;
            return extract_openai_responses_text(&parsed);
        }
        if status != reqwest::StatusCode::BAD_REQUEST
            && status != reqwest::StatusCode::NOT_FOUND
            && status != reqwest::StatusCode::UNPROCESSABLE_ENTITY
        {
            return Err(format_http_error(
                "OpenAI API",
                status,
                &text,
                Some(api_key),
            ));
        }
    }

    let validated = validate_ai_endpoint_url("https://api.openai.com/v1/chat/completions", true)?;
    let client = build_guarded_client(validated.is_loopback, 240)?;

    let payload = serde_json::json!({
        "model": safe_model,
        "messages": [
            { "role": "system", "content": sys_with_skel },
            { "role": "user", "content": user_msg }
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "safegrade_structured_output",
                "strict": true,
                "schema": strict_schema
            }
        }
    });

    let resp = send_cancellable(
        client
            .post(&validated.normalized)
            .bearer_auth(api_key)
            .json(&payload)
            .send(),
        cancel,
        Some(api_key),
    )
    .await?;

    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
    if status.is_success() {
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| AppError::Internal(format!("Risposta JSON OpenAI API non valida: {e}")))?;
        return extract_openai_chat_text(&parsed);
    }

    if status == reqwest::StatusCode::BAD_REQUEST
        || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY
    {
        let fallback_sys =
            enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, true);
        let fallback_payload = serde_json::json!({
            "model": safe_model,
            "messages": [
                { "role": "system", "content": fallback_sys },
                { "role": "user", "content": user_msg }
            ],
            "response_format": { "type": "json_object" }
        });
        let resp2 = send_cancellable(
            client
                .post(&validated.normalized)
                .bearer_auth(api_key)
                .json(&fallback_payload)
                .send(),
            cancel,
            Some(api_key),
        )
        .await?;
        let status2 = resp2.status();
        let text2 = read_bounded_response_text(resp2, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
        if status2.is_success() {
            let parsed2: serde_json::Value = serde_json::from_str(&text2).map_err(|e| {
                AppError::Internal(format!("Risposta JSON OpenAI API non valida: {e}"))
            })?;
            return extract_openai_chat_text(&parsed2);
        }
        return Err(format_http_error(
            "OpenAI API",
            status2,
            &text2,
            Some(api_key),
        ));
    }

    Err(format_http_error(
        "OpenAI API",
        status,
        &text,
        Some(api_key),
    ))
}

#[allow(clippy::too_many_arguments)]
pub async fn call_anthropic_api(
    model: &str,
    api_key: &str,
    schema: &serde_json::Value,
    json_skeleton_hint: Option<&str>,
    system_msg: &str,
    user_msg: &str,
    allow_web_search: bool,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let safe_model = validate_model_slug(if model.trim().is_empty() {
        DEFAULT_ANTHROPIC_API_MODEL
    } else {
        model
    })?;
    let validated = validate_ai_endpoint_url("https://api.anthropic.com/v1/messages", true)?;
    let client = build_guarded_client(validated.is_loopback, 240)?;

    let sys_with_skel =
        enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, false);
    let emit_tool = serde_json::json!({
        "name": "emit_safegrade_json",
        "description": "Restituisce esclusivamente il risultato JSON strutturato conforme allo schema richiesto.",
        "input_schema": schema
    });

    if allow_web_search {
        let web_sys = format!(
            "{sys_with_skel}\n\nSe necessario verifica rapidamente fonti citate tramite `web_search` (max 3 ricerche), poi invoca OBBLIGATORIAMENTE `emit_safegrade_json` con il JSON finale."
        );
        let web_payload = serde_json::json!({
            "model": safe_model,
            "max_tokens": 16384,
            "temperature": 0.2,
            "system": web_sys,
            "messages": [
                { "role": "user", "content": user_msg }
            ],
            "tools": [
                {
                    "type": "web_search_20250305",
                    "name": "web_search",
                    "max_uses": 5
                },
                emit_tool
            ],
            "tool_choice": {
                "type": "auto"
            }
        });
        let resp = send_cancellable(
            client
                .post(&validated.normalized)
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&web_payload)
                .send(),
            cancel,
            Some(api_key),
        )
        .await?;
        let status = resp.status();
        let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
        if status.is_success() {
            let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
                AppError::Internal(format!("Risposta JSON Anthropic API non valida: {e}"))
            })?;
            return extract_anthropic_tool_json(&parsed);
        }
        if status != reqwest::StatusCode::BAD_REQUEST
            && status != reqwest::StatusCode::UNPROCESSABLE_ENTITY
        {
            return Err(format_http_error(
                "Anthropic API",
                status,
                &text,
                Some(api_key),
            ));
        }
    }

    // Uses forced tool-choice schema emission with zero host tools attached (`I13`).
    let payload = serde_json::json!({
        "model": safe_model,
        "max_tokens": 16384,
        "temperature": 0.2,
        "system": sys_with_skel,
        "messages": [
            { "role": "user", "content": user_msg }
        ],
        "tools": [emit_tool],
        "tool_choice": {
            "type": "tool",
            "name": "emit_safegrade_json"
        }
    });

    let resp = send_cancellable(
        client
            .post(&validated.normalized)
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&payload)
            .send(),
        cancel,
        Some(api_key),
    )
    .await?;

    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
    if !status.is_success() {
        return Err(format_http_error(
            "Anthropic API",
            status,
            &text,
            Some(api_key),
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::Internal(format!("Risposta JSON Anthropic API non valida: {e}")))?;
    extract_anthropic_tool_json(&parsed)
}

/// Calls any OpenAI-compatible HTTP endpoint (Colibrì `coli`, LM Studio, `llama.cpp`, OpenRouter,
/// Groq, Mistral, DeepSeek, or custom HTTPS/loopback server) with graceful schema fallback.
#[allow(clippy::too_many_arguments)]
pub async fn call_openai_compat(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    schema: &serde_json::Value,
    json_skeleton_hint: Option<&str>,
    system_msg: &str,
    user_msg: &str,
    allow_web_search: bool,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let clean_key = api_key.map(str::trim).filter(|s| !s.is_empty());
    let validated = validate_ai_endpoint_url(base_url, clean_key.is_some())?;
    let safe_model = validate_model_slug(model)?;
    let chat_url = if validated.normalized.ends_with("/chat/completions") {
        validated.normalized.clone()
    } else {
        format!("{}/chat/completions", validated.normalized)
    };
    let client = build_guarded_client(validated.is_loopback, 240)?;

    let strict_schema = prepare_openai_strict_schema(schema);
    let sys_with_skel =
        enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, false);
    let is_openrouter = validated
        .normalized
        .to_ascii_lowercase()
        .contains("://openrouter.ai/");

    let mut primary_payload = serde_json::json!({
        "model": safe_model,
        "temperature": 0.25,
        "messages": [
            { "role": "system", "content": sys_with_skel },
            { "role": "user", "content": user_msg }
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "safegrade_structured_output",
                "strict": true,
                "schema": strict_schema
            }
        }
    });
    if allow_web_search && is_openrouter {
        primary_payload["plugins"] = serde_json::json!([{ "id": "web" }]);
    }

    let mut req = client.post(&chat_url).json(&primary_payload);
    if let Some(k) = clean_key {
        req = req.bearer_auth(k);
    }
    let resp = send_cancellable(req.send(), cancel, clean_key).await?;
    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, clean_key).await?;

    if status.is_success() {
        let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
            AppError::Internal(format!("Risposta JSON endpoint OpenAI-compatibile non valida: {e}"))
        })?;
        return extract_openai_chat_text(&parsed);
    }

    // Many local/open-source servers (e.g. older OpenAI-compat gateways) reject `json_schema`
    // or `plugins` with 400/422; retry cleanly with `json_object` + explicit schema in system prompt.
    if status == reqwest::StatusCode::BAD_REQUEST
        || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY
    {
        let fallback_sys =
            enrich_system_with_schema_and_skeleton(system_msg, schema, json_skeleton_hint, true);
        let fallback_payload = serde_json::json!({
            "model": safe_model,
            "temperature": 0.2,
            "messages": [
                { "role": "system", "content": fallback_sys },
                { "role": "user", "content": user_msg }
            ],
            "response_format": { "type": "json_object" }
        });
        let mut req2 = client.post(&chat_url).json(&fallback_payload);
        if let Some(k) = clean_key {
            req2 = req2.bearer_auth(k);
        }
        let resp2 = send_cancellable(req2.send(), cancel, clean_key).await?;
        let status2 = resp2.status();
        let text2 = read_bounded_response_text(resp2, MAX_AI_RESPONSE_BYTES, clean_key).await?;
        if status2.is_success() {
            let parsed2: serde_json::Value = serde_json::from_str(&text2).map_err(|e| {
                AppError::Internal(format!("Risposta JSON endpoint compatibile non valida: {e}"))
            })?;
            return extract_openai_chat_text(&parsed2);
        }
        return Err(format_http_error(
            "Endpoint OpenAI-compatibile",
            status2,
            &text2,
            clean_key,
        ));
    }

    Err(format_http_error(
        "Endpoint OpenAI-compatibile",
        status,
        &text,
        clean_key,
    ))
}

/// Probes `/models` on an OpenAI-compatible server (Colibrì, LM Studio, `llama.cpp`, OpenRouter, etc.).
pub async fn list_openai_compat_models(
    base_url: &str,
    api_key: Option<&str>,
    timeout_secs: u64,
) -> Result<Vec<String>, AppError> {
    let clean_key = api_key.map(str::trim).filter(|s| !s.is_empty());
    let validated = validate_ai_endpoint_url(base_url, clean_key.is_some())?;
    let models_url = format!("{}/models", validated.normalized.trim_end_matches("/chat/completions"));
    let client = build_guarded_client(validated.is_loopback, timeout_secs)?;

    let mut req = client.get(&models_url);
    if let Some(k) = clean_key {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| {
        let msg = format!("Server OpenAI-compatibile non raggiungibile: {e}");
        AppError::Internal(clean_key.map(|s| redact_secret(&msg, s)).unwrap_or(msg))
    })?;
    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, clean_key).await?;
    if !status.is_success() {
        return Err(format_http_error("Endpoint /models", status, &text, clean_key));
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::Internal(format!("Risposta /models non valida: {e}")))?;

    let mut ids = Vec::new();
    if let Some(arr) = parsed.get("data").and_then(|d| d.as_array()) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                let clean = id.trim();
                if !clean.is_empty() && !ids.iter().any(|x| x == clean) {
                    ids.push(clean.to_string());
                }
            }
        }
    }
    Ok(ids)
}

pub async fn test_gemini_api_connection(api_key: &str) -> Result<Vec<String>, AppError> {
    let validated =
        validate_ai_endpoint_url("https://generativelanguage.googleapis.com/v1beta/models", true)?;
    let client = build_guarded_client(false, 8)?;
    let resp = client
        .get(&validated.normalized)
        .header("x-goog-api-key", api_key)
        .send()
        .await
        .map_err(|e| {
            AppError::Internal(redact_secret(
                &format!("Impossibile contattare Gemini API: {e}"),
                api_key,
            ))
        })?;
    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
    if !status.is_success() {
        return Err(format_http_error("Gemini API", status, &text, Some(api_key)));
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::Internal(format!("Risposta Gemini /models non valida: {e}")))?;
    let mut models = Vec::new();
    if let Some(arr) = parsed.get("models").and_then(|m| m.as_array()) {
        for item in arr {
            let supports_gen = item
                .get("supportedGenerationMethods")
                .and_then(|v| v.as_array())
                .is_some_and(|m| m.iter().any(|x| x.as_str() == Some("generateContent")));
            if !supports_gen {
                continue;
            }
            if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                let slug = name.strip_prefix("models/").unwrap_or(name).trim();
                if slug.starts_with("gemini-") && !models.iter().any(|x| x == slug) {
                    models.push(slug.to_string());
                }
            }
        }
    }
    if models.is_empty() {
        models = FALLBACK_GEMINI_API_MODELS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
    }
    Ok(models)
}

pub async fn test_anthropic_api_connection(api_key: &str) -> Result<Vec<String>, AppError> {
    let validated = validate_ai_endpoint_url("https://api.anthropic.com/v1/models", true)?;
    let client = build_guarded_client(false, 8)?;
    let resp = client
        .get(&validated.normalized)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .send()
        .await
        .map_err(|e| {
            AppError::Internal(redact_secret(
                &format!("Impossibile contattare Anthropic API: {e}"),
                api_key,
            ))
        })?;
    let status = resp.status();
    let text = read_bounded_response_text(resp, MAX_AI_RESPONSE_BYTES, Some(api_key)).await?;
    if !status.is_success() {
        return Err(format_http_error(
            "Anthropic API",
            status,
            &text,
            Some(api_key),
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::Internal(format!("Risposta Anthropic /models non valida: {e}")))?;
    let mut models = Vec::new();
    if let Some(arr) = parsed.get("data").and_then(|m| m.as_array()) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                let clean = id.trim();
                if !clean.is_empty() && !models.iter().any(|x| x == clean) {
                    models.push(clean.to_string());
                }
            }
        }
    }
    if models.is_empty() {
        models = FALLBACK_ANTHROPIC_API_MODELS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_prepare_openai_strict_schema_adds_additional_properties_false() {
        let raw = serde_json::json!({
            "type": "object",
            "properties": {
                "points_awarded": { "type": "number", "minimum": 0 },
                "criteria_breakdown": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 4,
                    "items": {
                        "type": "object",
                        "properties": {
                            "criterion_id": { "type": "string" }
                        }
                    }
                }
            },
            "required": ["points_awarded"]
        });
        let strict = prepare_openai_strict_schema(&raw);
        assert_eq!(strict["additionalProperties"], false);
        assert!(strict["properties"]["criteria_breakdown"].get("minItems").is_none());
        assert!(strict["properties"]["criteria_breakdown"].get("maxItems").is_none());
        assert!(strict["properties"]["points_awarded"].get("minimum").is_none());
        assert_eq!(
            strict["properties"]["criteria_breakdown"]["items"]["additionalProperties"],
            false
        );
        let req = strict["required"].as_array().unwrap();
        assert_eq!(req.len(), 2);
    }

    #[test]
    fn test_prepare_gemini_schema_normalizes_nullable_and_integer_enums() {
        let raw = serde_json::json!({
            "type": "object",
            "properties": {
                "starter_code": { "type": ["string", "null"] },
                "correct_option_indices": {
                    "type": "array",
                    "items": { "type": "integer", "enum": [0, 1, 2, 3] }
                }
            },
            "required": ["starter_code", "correct_option_indices"]
        });
        let gem = prepare_gemini_schema(&raw);
        assert_eq!(gem["properties"]["starter_code"]["type"], "string");
        assert_eq!(gem["properties"]["starter_code"]["nullable"], true);
        let item = &gem["properties"]["correct_option_indices"]["items"];
        assert_eq!(item["type"], "integer");
        assert!(item.get("enum").is_none());
        assert_eq!(item["minimum"], 0);
        assert_eq!(item["maximum"], 3);
    }

    #[test]
    fn test_extract_http_provider_responses() {
        let gemini = serde_json::json!({
            "candidates": [{
                "content": { "parts": [{ "text": "{\"points_awarded\": 3.5}" }] }
            }]
        });
        assert_eq!(
            extract_gemini_response_text(&gemini).unwrap(),
            "{\"points_awarded\": 3.5}"
        );

        let openai = serde_json::json!({
            "choices": [{ "message": { "content": "{\"ok\": true}" } }]
        });
        assert_eq!(extract_openai_chat_text(&openai).unwrap(), "{\"ok\": true}");

        let openai_resp = serde_json::json!({
            "output": [{
                "type": "message",
                "content": [{ "type": "output_text", "text": "{\"title\": \"HTML\"}" }]
            }]
        });
        assert_eq!(
            extract_openai_responses_text(&openai_resp).unwrap(),
            "{\"title\": \"HTML\"}"
        );

        let anthropic = serde_json::json!({
            "content": [{
                "type": "tool_use",
                "name": "emit_safegrade_json",
                "input": { "points_awarded": 4.0, "comment": "Ottimo" }
            }]
        });
        let parsed: serde_json::Value =
            serde_json::from_str(&extract_anthropic_tool_json(&anthropic).unwrap()).unwrap();
        assert_eq!(parsed["points_awarded"], 4.0);
    }
}
