use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::ai_author::SleepInhibitor;
use crate::error::AppError;
use crate::models::AiAuthorProgressEvent;

pub const DEFAULT_AGY_MODEL: &str = "gemini-4-hydrogen-medium";

const FALLBACK_AGY_MODELS: &[&str] = &[
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-high",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-carbon-medium",
    "claude-sonnet-5-5-medium",
];

#[derive(Debug, Clone)]
pub struct AgyStatus {
    pub found: bool,
    pub path: Option<String>,
    pub authenticated: bool,
    pub account: Option<String>,
    pub models: Vec<String>,
    pub error: Option<String>,
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn is_executable_file(p: &Path) -> bool {
    if !p.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolves the `agy` CLI binary across custom path, OS-specific install paths, and `PATH`.
pub fn resolve_agy_binary(custom_path: &str) -> Option<PathBuf> {
    let trimmed = custom_path.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if is_executable_file(&p) {
            return Some(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(home) = crate::platform::user_home_dir() {
            candidates.push(home.join(".local").join("bin").join("agy.exe"));
            candidates.push(home.join(".local").join("bin").join("agy.cmd"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            candidates.push(base.join("Programs").join("Antigravity").join("agy.exe"));
            candidates.push(base.join("Programs").join("Antigravity").join("bin").join("agy.exe"));
            candidates.push(base.join("Programs").join("Antigravity").join("bin").join("agy.cmd"));
            candidates.push(base.join("Microsoft").join("WinGet").join("Links").join("agy.exe"));
        }
        if let Some(app_data) = std::env::var_os("APPDATA") {
            let base = PathBuf::from(app_data);
            candidates.push(base.join("npm").join("agy.cmd"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = crate::platform::user_home_dir() {
            candidates.push(home.join(".local/bin/agy"));
        }
        candidates.push(PathBuf::from("/opt/homebrew/bin/agy"));
        candidates.push(PathBuf::from("/usr/local/bin/agy"));
    }

    for c in candidates {
        if is_executable_file(&c) {
            return Some(c);
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for candidate in crate::platform::executable_candidates(&dir, "agy") {
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn enriched_path_env() -> std::ffi::OsString {
    let mut extra: Vec<PathBuf> = Vec::new();
    if let Some(home) = crate::platform::user_home_dir() {
        extra.push(home.join(".local").join("bin"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        extra.push(PathBuf::from("/opt/homebrew/bin"));
        extra.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            extra.push(base.join("Programs").join("Antigravity").join("bin"));
            extra.push(base.join("Microsoft").join("WinGet").join("Links"));
        }
    }
    crate::platform::join_path_entries(&extra)
}

/// Validates an Antigravity model slug to block CLI flag injection or control characters.
pub fn validate_agy_model_name(model: &str) -> Result<String, AppError> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_AGY_MODEL.to_string());
    }
    if trimmed.len() > 128
        || trimmed.starts_with('-')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-'))
    {
        return Err(AppError::Validation(
            "Nome modello Antigravity non valido.".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Clears ambient process environment variables and forwards only a strict non-secret allowlist
/// required for `agy` OAuth/TLS/proxy operation, preventing accidental secret inheritance.
fn apply_sanitized_agy_env(cmd: &mut Command, path_env: &std::ffi::OsStr) {
    crate::platform::apply_sanitized_env(cmd, &[], Some(path_env));
}

/// Extracts the signed-in account identifier from `agy login --status` output.
pub fn parse_agy_login_account(raw: &str) -> Option<String> {
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Signed in as ") {
            let account = rest
                .split(" (")
                .next()
                .unwrap_or(rest)
                .trim_end_matches('.')
                .trim();
            if !account.is_empty() {
                return Some(account.to_string());
            }
        }
    }
    None
}

/// Parses tab-separated model slugs returned by `agy models`.
pub fn parse_agy_models_output(raw: &str) -> Vec<String> {
    let mut models = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("Fetching ") {
            continue;
        }
        let Some((slug, _label)) = trimmed.split_once('\t') else {
            continue;
        };
        let clean = slug.trim();
        if clean.is_empty()
            || clean.contains(' ')
            || clean.starts_with("gemini-pro-orchestrator")
        {
            continue;
        }
        if !models.iter().any(|m| m == clean) {
            models.push(clean.to_string());
        }
    }
    models
}

/// Checks whether `agy` is installed, authenticated, and lists available models.
pub async fn check_agy_status(custom_path: &str) -> AgyStatus {
    let Some(bin) = resolve_agy_binary(custom_path) else {
        return AgyStatus {
            found: false,
            path: None,
            authenticated: false,
            account: None,
            models: Vec::new(),
            error: Some(if cfg!(target_os = "windows") {
                "CLI Antigravity (`agy`) non trovata. Installa Antigravity CLI o seleziona Ollama locale."
                    .to_string()
            } else {
                "CLI Antigravity (`agy`) non trovata. Installa con `brew install --cask antigravity-cli` oppure `curl -fsSL https://antigravity.google/cli/install.sh | bash`."
                    .to_string()
            }),
        };
    };

    let path_str = bin.display().to_string();
    let path_env = enriched_path_env();

    let mut status_cmd = Command::new(&bin);
    status_cmd.args(["login", "--status"]).stdin(Stdio::null());
    apply_sanitized_agy_env(&mut status_cmd, &path_env);

    let status_out = tokio::time::timeout(Duration::from_secs(6), status_cmd.output()).await;

    let (authenticated, account, auth_error) = match status_out {
        Ok(Ok(out)) if out.status.success() => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            (true, parse_agy_login_account(&combined), None)
        }
        Ok(Ok(out)) => {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            (
                false,
                None,
                Some(if msg.is_empty() {
                    "Account Antigravity non connesso. Clicca “Accedi con Google” o esegui `agy login`."
                        .to_string()
                } else {
                    msg
                }),
            )
        }
        Ok(Err(e)) => (
            false,
            None,
            Some(format!("Impossibile eseguire `agy`: {e}")),
        ),
        Err(_) => (
            false,
            None,
            Some("Timeout verifica stato login `agy`.".to_string()),
        ),
    };

    if !authenticated {
        return AgyStatus {
            found: true,
            path: Some(path_str),
            authenticated: false,
            account: None,
            models: Vec::new(),
            error: auth_error,
        };
    }

    let mut models_cmd = Command::new(&bin);
    models_cmd.arg("models").stdin(Stdio::null());
    apply_sanitized_agy_env(&mut models_cmd, &path_env);

    let models_out = tokio::time::timeout(Duration::from_secs(8), models_cmd.output()).await;

    let mut models = match models_out {
        Ok(Ok(out)) if out.status.success() => {
            parse_agy_models_output(&String::from_utf8_lossy(&out.stdout))
        }
        _ => Vec::new(),
    };

    if models.is_empty() {
        models = FALLBACK_AGY_MODELS.iter().map(|s| (*s).to_string()).collect();
    }

    AgyStatus {
        found: true,
        path: Some(path_str),
        authenticated: true,
        account,
        models,
        error: None,
    }
}

/// Launches `agy login` in a background process (opens the system browser for Google OAuth).
pub async fn launch_agy_login(custom_path: &str) -> Result<String, AppError> {
    let bin = resolve_agy_binary(custom_path).ok_or_else(|| {
        AppError::Validation(
            "CLI Antigravity (`agy`) non trovata su questo computer.".to_string(),
        )
    })?;
    let path_env = enriched_path_env();
    let mut login_cmd = Command::new(&bin);
    login_cmd.arg("login").stdin(Stdio::null());
    apply_sanitized_agy_env(&mut login_cmd, &path_env);

    let out = tokio::time::timeout(Duration::from_secs(120), login_cmd.output())
    .await
    .map_err(|_| AppError::Internal("Timeout durante il login Google di Antigravity.".to_string()))?
    .map_err(|e| AppError::Internal(format!("Errore avvio `agy login`: {e}")))?;

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if !out.status.success() {
        return Err(AppError::Internal(format!(
            "Login Antigravity non riuscito: {}",
            combined.trim().chars().take(240).collect::<String>()
        )));
    }
    Ok(parse_agy_login_account(&combined).unwrap_or_else(|| "Account Google collegato".to_string()))
}

/// Extracts the structured JSON output string from an `agy` `result` envelope.
pub fn extract_agy_result_json(result_obj: &serde_json::Value) -> Result<String, AppError> {
    let status = result_obj
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    if status != "SUCCESS" {
        let err_msg = result_obj
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Errore sconosciuto da Antigravity CLI.");
        return Err(AppError::Internal(format!("Antigravity CLI ({status}): {err_msg}")));
    }

    if let Some(structured) = result_obj.get("structured_output") {
        if !structured.is_null() {
            return serde_json::to_string(structured).map_err(|e| {
                AppError::Internal(format!("Serializzazione structured_output fallita: {e}"))
            });
        }
    }

    let response = result_obj
        .get("response")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Internal("Antigravity CLI non ha restituito contenuto JSON.".to_string())
        })?;
    Ok(response.to_string())
}

/// Builds the Antigravity CLI lockdown settings JSON (`I13`).
///
/// Always hard-denies every local shell, file, browser, subagent, workflow, and MCP tool.
/// When `allow_web_search` is true (strictly teacher-authored exam generation, never student
/// grading or untrusted file parsing), permits read-only cloud `search_web(*)` only.
pub fn build_agy_lockdown_settings(allow_web_search: bool) -> serde_json::Value {
    let mut deny: Vec<&'static str> = vec![
        // Shell & process tools (current 1.5.x + legacy aliases)
        "run_command(*)",
        "command(*)",
        "send_command_input(*)",
        "command_status(*)",
        // File read/write/search tools
        "write_to_file(*)",
        "write_file(*)",
        "replace_file_content(*)",
        "multi_replace_file_content(*)",
        "sed_file(*)",
        "notebook_edit(*)",
        "notebook_execution(*)",
        "view_file(*)",
        "read_file(*)",
        "list_dir(*)",
        "find_by_name(*)",
        "grep_search(*)",
        // Direct URL fetch & browser automation tools (blocks local/intranet SSRF)
        "read_url_content(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        "open_browser_url(*)",
        "read_browser_page(*)",
        "execute_browser_javascript(*)",
        "browser_subagent(*)",
        "browser_click_element(*)",
        "browser_input(*)",
        "browser_get_dom(*)",
        // Agent orchestration, schedules, knowledge & MCP
        "invoke_subagent(*)",
        "define_subagent(*)",
        "run_workflow(*)",
        "schedule(*)",
        "call_mcp_tool(*)",
        "mcp(*)",
        "generate_image(*)",
        "delete_knowledge(*)",
    ];

    if allow_web_search {
        serde_json::json!({
            "permissions": {
                "allow": ["search_web(*)"],
                "deny": deny
            }
        })
    } else {
        deny.push("search_web(*)");
        serde_json::json!({
            "permissions": {
                "deny": deny
            }
        })
    }
}

/// Invokes `agy` in locked-down headless streaming mode (`--sandbox`, `--disable-slash-commands`,
/// hard `permissions.deny` of all host/file/browser/MCP tools, isolated ephemeral temp `cwd`,
/// prompt piped over `stdin` via `--input-format stream-json`).
///
/// Intentionally omits `--json-schema` (which forces `agy` into a non-streaming multi-pass
/// `finish` tool loop that stalls on multi-variant schemas) and instead embeds the compact JSON
/// schema and skeleton directly in the prompt so `agy` streams live `text_delta` tokens in a
/// single pass, validated afterwards by `extract_json_object_robust` and Rust normalizers.
#[allow(clippy::too_many_arguments)]
pub async fn call_agy_structured_json(
    custom_path: &str,
    model: &str,
    format_schema: serde_json::Value,
    json_skeleton_hint: Option<String>,
    system_msg: String,
    user_msg: String,
    allow_web_search: bool,
    cancel: CancellationToken,
    on_progress: Option<Arc<dyn Fn(AiAuthorProgressEvent) + Send + Sync>>,
) -> Result<String, AppError> {
    let _sleep_guard = SleepInhibitor::acquire();
    let bin = resolve_agy_binary(custom_path).ok_or_else(|| {
        AppError::Validation(
            "Antigravity CLI (`agy`) non installata. Installala o seleziona Ollama locale."
                .to_string(),
        )
    })?;

    let effective_model = validate_agy_model_name(model)?;

    // Ephemeral isolated working directory with 0700 permissions and automatic cleanup on drop.
    let tmp_dir = std::env::temp_dir().join(format!("safegrade-agy-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_dir, std::fs::Permissions::from_mode(0o700));
    }
    let _tmp_guard = TempDirGuard(tmp_dir.clone());

    let settings_path = tmp_dir.join("settings.json");
    let lockdown_settings = build_agy_lockdown_settings(allow_web_search);
    std::fs::write(&settings_path, serde_json::to_vec(&lockdown_settings)?)?;

    let schema_compact = serde_json::to_string(&format_schema)?;
    let tool_policy = if allow_web_search {
        "Puoi usare ESCLUSIVAMENTE `search_web` in sola lettura (massimo 2 ricerche mirate) se il docente cita un indice, programma o fonte online specifica (es. lezioni W3Schools o documentazione ufficiale). NON usare nessun altro tool (niente file, comandi, browser o MCP). Al termine rispondi ESCLUSIVAMENTE con un singolo oggetto JSON valido, senza testo prima o dopo."
    } else {
        "NON usare alcun tool, non leggere né scrivere file, non eseguire comandi; rispondi ESCLUSIVAMENTE con un singolo oggetto JSON valido conforme allo schema, senza testo prima o dopo."
    };

    let skeleton_block = json_skeleton_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\n\nESEMPIO STRUTTURA JSON OBBLIGATORIA (rispetta esattamente nomi chiavi e annidamento):\n{s}"))
        .unwrap_or_default();

    let combined_prompt = format!(
        "ISTRUZIONI DI SISTEMA VINCOLANTI ({tool_policy}):\n\
         {system_msg}\n\n\
         SCHEMA JSON OBBLIGATORIO:\n\
         {schema_compact}{skeleton_block}\n\n\
         ---\n\n\
         {user_msg}"
    );

    if let Some(ref cb) = on_progress {
        cb(AiAuthorProgressEvent {
            tokens: 0,
            tokens_per_sec: 0.0,
            model: effective_model.to_string(),
            status: "loading".to_string(),
        });
    }

    let path_env = enriched_path_env();
    let mut cmd = Command::new(&bin);
    cmd.args([
        "--model",
        &effective_model,
        "--disable-slash-commands",
        "--sandbox",
        "--settings",
    ])
    .arg(&settings_path)
    .args([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--print-timeout",
        "0s",
        "--print",
        "",
    ])
    .current_dir(&tmp_dir)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    apply_sanitized_agy_env(&mut cmd, &path_env);

    let mut child = cmd.spawn().map_err(|e| {
        AppError::Internal(format!("Impossibile avviare Antigravity CLI (`agy`): {e}"))
    })?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::Internal("Pipe stdin `agy` non disponibile.".to_string()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Internal("Pipe stdout `agy` non disponibile.".to_string()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Internal("Pipe stderr `agy` non disponibile.".to_string()))?;

    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).trim().to_string()
    });

    let input_envelope = serde_json::json!({
        "event": "user",
        "message": { "content": combined_prompt }
    });
    let mut payload_line = serde_json::to_string(&input_envelope)?;
    payload_line.push('\n');
    stdin.write_all(payload_line.as_bytes()).await.map_err(|e| {
        AppError::Internal(format!("Errore invio prompt a `agy`: {e}"))
    })?;
    stdin.flush().await.map_err(|e| {
        AppError::Internal(format!("Errore flush stdin `agy`: {e}"))
    })?;
    drop(stdin);

    let mut lines = BufReader::new(stdout).lines();
    let mut approx_chars: usize = 0;
    let mut first_delta_at: Option<Instant> = None;
    let mut final_result: Option<serde_json::Value> = None;
    let mut final_output_tokens: usize = 0;

    loop {
        let line_opt = tokio::select! {
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                return Err(AppError::Validation("Operazione Antigravity annullata.".to_string()));
            }
            res = tokio::time::timeout(Duration::from_secs(300), lines.next_line()) => {
                match res {
                    Ok(Ok(l)) => l,
                    Ok(Err(e)) => {
                        let _ = child.kill().await;
                        return Err(AppError::Internal(format!("Errore lettura stream `agy`: {e}")));
                    }
                    Err(_) => {
                        let _ = child.kill().await;
                        return Err(AppError::Internal(
                            "Nessuna risposta ricevuta da Antigravity CLI per 300s.".to_string()
                        ));
                    }
                }
            }
        };

        let Some(line) = line_opt else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let event_kind = val.get("event").and_then(|v| v.as_str()).unwrap_or("");
        match event_kind {
            "step_update" => {
                let step_obj = val.get("step_update");
                if step_obj
                    .and_then(|s| s.get("step_type"))
                    .and_then(|t| t.as_str())
                    == Some("tool")
                {
                    if let Some(ref cb) = on_progress {
                        cb(AiAuthorProgressEvent {
                            tokens: (approx_chars / 4),
                            tokens_per_sec: 0.0,
                            model: effective_model.to_string(),
                            status: "searching".to_string(),
                        });
                    }
                }
                if let Some(delta) = step_obj
                    .and_then(|s| s.get("text_delta"))
                    .and_then(|d| d.as_str())
                {
                    if !delta.is_empty() {
                        approx_chars += delta.chars().count();
                        let start = *first_delta_at.get_or_insert_with(Instant::now);
                        let est_tokens = (approx_chars / 4).max(1);
                        let elapsed = start.elapsed().as_secs_f64();
                        let tps = if elapsed > 0.15 {
                            (est_tokens as f64 / elapsed * 10.0).round() / 10.0
                        } else {
                            0.0
                        };
                        if let Some(ref cb) = on_progress {
                            cb(AiAuthorProgressEvent {
                                tokens: est_tokens,
                                tokens_per_sec: tps,
                                model: effective_model.to_string(),
                                status: "streaming".to_string(),
                            });
                        }
                    }
                }
            }
            "result" => {
                if let Some(res_obj) = val.get("result") {
                    final_output_tokens = res_obj
                        .get("usage")
                        .and_then(|u| u.get("output_tokens"))
                        .and_then(|t| t.as_u64())
                        .map(|n| n as usize)
                        .unwrap_or_else(|| (approx_chars / 4).max(1));
                    final_result = Some(res_obj.clone());
                }
            }
            _ => {}
        }
    }

    let exit_status = child
        .wait()
        .await
        .map_err(|e| AppError::Internal(format!("Errore attesa chiusura `agy`: {e}")))?;
    let stderr_text = stderr_task.await.unwrap_or_default();

    let result_obj = match final_result {
        Some(obj) => obj,
        None => {
            let detail = if !stderr_text.is_empty() {
                stderr_text.chars().take(280).collect::<String>()
            } else {
                format!("codice uscita {exit_status}")
            };
            return Err(AppError::Internal(format!(
                "Antigravity CLI terminata senza risultato JSON: {detail}"
            )));
        }
    };

    let extracted = extract_agy_result_json(&result_obj)?;

    let final_tps = first_delta_at
        .map(|s| {
            let e = s.elapsed().as_secs_f64();
            if e > 0.1 {
                (final_output_tokens as f64 / e * 10.0).round() / 10.0
            } else {
                0.0
            }
        })
        .unwrap_or(0.0);

    if let Some(ref cb) = on_progress {
        cb(AiAuthorProgressEvent {
            tokens: final_output_tokens,
            tokens_per_sec: final_tps,
            model: effective_model.to_string(),
            status: "done".to_string(),
        });
    }

    Ok(extracted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_agy_login_account_and_models_output() {
        let login_out = "Signed in as docente@scuola.it (Google OAuth).\n";
        assert_eq!(
            parse_agy_login_account(login_out).as_deref(),
            Some("docente@scuola.it")
        );
        assert_eq!(parse_agy_login_account("Not signed in."), None);

        let models_out = "\
Fetching available models...
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
";
        let parsed = parse_agy_models_output(models_out);
        assert_eq!(
            parsed,
            vec![
                "gemini-4-hydrogen-medium",
                "gemini-4-neon-high",
                "claude-sonnet-5-5-medium"
            ]
        );
    }

    #[test]
    fn test_extract_agy_result_json_prefers_structured_output_and_reports_errors() {
        let ok = serde_json::json!({
            "status": "SUCCESS",
            "response": "free text",
            "structured_output": { "title": "Verifica HTML", "closed_questions": [] }
        });
        let s = extract_agy_result_json(&ok).expect("structured_output ok");
        let parsed: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(parsed["title"], "Verifica HTML");

        let err = serde_json::json!({
            "status": "ERROR",
            "error": "authentication required"
        });
        let err_msg = extract_agy_result_json(&err).unwrap_err().to_string();
        assert!(err_msg.contains("authentication required"));
    }

    #[test]
    fn test_validate_agy_model_name_blocks_flag_injection() {
        assert_eq!(
            validate_agy_model_name("").unwrap(),
            DEFAULT_AGY_MODEL
        );
        assert_eq!(
            validate_agy_model_name("gemini-4-hydrogen-high").unwrap(),
            "gemini-4-hydrogen-high"
        );
        assert!(validate_agy_model_name("--dangerously-skip-permissions").is_err());
        assert!(validate_agy_model_name("model; rm -rf /").is_err());
        assert!(validate_agy_model_name("model\nnewline").is_err());
    }

    #[test]
    fn test_agy_lockdown_settings_enforces_zero_host_tools_and_optional_web_search() {
        let strict = build_agy_lockdown_settings(false);
        assert!(strict["permissions"].get("allow").is_none());
        let strict_deny: Vec<&str> = strict["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(strict_deny.contains(&"run_command(*)"));
        assert!(strict_deny.contains(&"write_to_file(*)"));
        assert!(strict_deny.contains(&"view_file(*)"));
        assert!(strict_deny.contains(&"search_web(*)"));
        assert!(strict_deny.contains(&"browser_subagent(*)"));

        let web_only = build_agy_lockdown_settings(true);
        let allow: Vec<&str> = web_only["permissions"]["allow"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(allow, vec!["search_web(*)"]);
        let web_deny: Vec<&str> = web_only["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!web_deny.contains(&"search_web(*)"));
        assert!(web_deny.contains(&"run_command(*)"));
        assert!(web_deny.contains(&"read_url_content(*)"));
        assert!(web_deny.contains(&"write_to_file(*)"));
        assert!(web_deny.contains(&"call_mcp_tool(*)"));
    }
}
