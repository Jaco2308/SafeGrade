//! Locked-down headless CLI AI adapters (`claude`, `codex`, `gemini`; `agy` lives in `crate::agy`).
//!
//! Security invariants (`I13`, `I25`):
//! - Zero shell invocation (`Command::new` argument arrays only)
//! - `platform::apply_sanitized_env` (`env_clear()` + strict non-secret allowlist + `CREATE_NO_WINDOW`)
//! - Isolated ephemeral `0700` temp working directory auto-deleted on `Drop`
//! - Hard tool lockdown (no shell, file, URL, or MCP tools permitted on untrusted inputs)
//! - Prompt always piped via `stdin`, validated model slug, `kill_on_drop(true)`, 300s timeout
//! - Hermes CLI is intentionally NOT supported.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::ai::net_guard::validate_model_slug;
use crate::ai_author::SleepInhibitor;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalCliKind {
    Claude,
    Codex,
    Gemini,
}

impl ExternalCliKind {
    pub fn binary_stem(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code CLI",
            Self::Codex => "OpenAI Codex CLI",
            Self::Gemini => "Gemini CLI",
        }
    }

    pub fn fallback_models(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["sonnet", "opus", "haiku"],
            Self::Codex => &["o4-mini", "gpt-5", "gpt-4.1"],
            Self::Gemini => &["gemini-2.5-pro", "gemini-2.5-flash"],
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExternalCliStatus {
    pub found: bool,
    pub path: Option<String>,
    pub ready: bool,
    pub version: Option<String>,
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

fn cli_enriched_path() -> std::ffi::OsString {
    let mut extra = Vec::new();
    if let Some(home) = crate::platform::user_home_dir() {
        extra.push(home.join(".local").join("bin"));
        extra.push(home.join(".npm-global").join("bin"));
        extra.push(home.join(".volta").join("bin"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        extra.push(PathBuf::from("/opt/homebrew/bin"));
        extra.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            extra.push(PathBuf::from(app_data).join("npm"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            extra.push(base.join("Microsoft").join("WinGet").join("Links"));
            extra.push(base.join("Programs").join("nodejs"));
        }
    }
    crate::platform::join_path_entries(&extra)
}

pub fn resolve_cli_binary(kind: ExternalCliKind, custom_path: &str) -> Option<PathBuf> {
    let trimmed = custom_path.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if is_executable_file(&p) {
            return Some(p);
        }
    }

    let stem = kind.binary_stem();
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = crate::platform::user_home_dir() {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".npm-global").join("bin"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(app_data).join("npm"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(local_app_data).join("Microsoft").join("WinGet").join("Links"));
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }

    for dir in dirs {
        for cand in crate::platform::executable_candidates(&dir, stem) {
            if is_executable_file(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

pub async fn check_cli_status(kind: ExternalCliKind, custom_path: &str) -> ExternalCliStatus {
    let Some(bin) = resolve_cli_binary(kind, custom_path) else {
        return ExternalCliStatus {
            found: false,
            path: None,
            ready: false,
            version: None,
            error: Some(format!("{} (`{}`) non installata.", kind.display_name(), kind.binary_stem())),
        };
    };

    let path_str = bin.display().to_string();
    let path_env = cli_enriched_path();
    let mut cmd = Command::new(&bin);
    cmd.arg("--version").stdin(Stdio::null());
    crate::platform::apply_sanitized_env(&mut cmd, &[], Some(&path_env));

    match tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let ver = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .chars()
                .take(80)
                .collect::<String>();
            ExternalCliStatus {
                found: true,
                path: Some(path_str),
                ready: true,
                version: if ver.is_empty() { None } else { Some(ver) },
                error: None,
            }
        }
        Ok(Ok(out)) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            ExternalCliStatus {
                found: true,
                path: Some(path_str),
                ready: false,
                version: None,
                error: Some(if err.is_empty() {
                    format!("`{}` non eseguibile correttamente.", kind.binary_stem())
                } else {
                    err.chars().take(180).collect()
                }),
            }
        }
        Ok(Err(e)) => ExternalCliStatus {
            found: true,
            path: Some(path_str),
            ready: false,
            version: None,
            error: Some(format!("Errore esecuzione `{}`: {e}", kind.binary_stem())),
        },
        Err(_) => ExternalCliStatus {
            found: true,
            path: Some(path_str),
            ready: false,
            version: None,
            error: Some(format!("Timeout verifica `{}`.", kind.binary_stem())),
        },
    }
}

/// Builds strict lockdown arguments for Claude Code CLI (`I25`).
/// When `allow_web_search` is true (strictly exam generation), permits only read-only `WebSearch`
/// while denying all shell, file, browser, and agent tools.
pub fn build_claude_lockdown_args(
    schema_compact: &str,
    model: Option<&str>,
    allow_web_search: bool,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--bare".to_string(),
        "--output-format".to_string(),
        "json".to_string(),
    ];
    if allow_web_search {
        args.push("--allowedTools".to_string());
        args.push("WebSearch".to_string());
        args.push("--disallowedTools".to_string());
        args.push(
            "Bash,Edit,Write,Read,Glob,Grep,NotebookEdit,WebFetch,Agent,Task,TodoWrite".to_string(),
        );
    } else {
        args.push("--disallowedTools".to_string());
        args.push("*".to_string());
    }
    args.push("--json-schema".to_string());
    args.push(schema_compact.to_string());
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    args
}

/// Builds strict read-only arguments for OpenAI Codex CLI (`I25`).
/// Keeps `--sandbox read-only` always; enables web search only when `allow_web_search` is true.
pub fn build_codex_lockdown_args(
    schema_file: &Path,
    output_file: &Path,
    model: Option<&str>,
    allow_web_search: bool,
) -> Vec<String> {
    let mut args = vec![
        "exec".to_string(),
        "--sandbox".to_string(),
        "read-only".to_string(),
        "--skip-git-repo-check".to_string(),
        "--color".to_string(),
        "never".to_string(),
        "-c".to_string(),
        if allow_web_search {
            "features.web_search_request=true".to_string()
        } else {
            "permissions.network.enabled=false".to_string()
        },
        "--output-schema".to_string(),
        schema_file.display().to_string(),
        "-o".to_string(),
        output_file.display().to_string(),
    ];
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    args.push("-".to_string());
    args
}

/// Builds strict deny-all-tools policy TOML and arguments for Gemini CLI (`I25`).
pub const GEMINI_DENY_ALL_POLICY_TOML: &str = "\
[[rule]]\n\
toolName = \"*\"\n\
decision = \"deny\"\n\
priority = 999\n";

/// Allows only read-only Google Web Search while denying all local shell/file/MCP tools.
pub const GEMINI_WEB_SEARCH_ONLY_POLICY_TOML: &str = "\
[[rule]]\n\
toolName = \"google_web_search\"\n\
decision = \"allow\"\n\
priority = 1000\n\n\
[[rule]]\n\
toolName = \"web_search\"\n\
decision = \"allow\"\n\
priority = 1000\n\n\
[[rule]]\n\
toolName = \"*\"\n\
decision = \"deny\"\n\
priority = 999\n";

pub fn build_gemini_lockdown_args(policy_file: &Path, model: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        String::new(),
        "--output-format".to_string(),
        "json".to_string(),
        "--approval-mode=default".to_string(),
        "--policy".to_string(),
        policy_file.display().to_string(),
    ];
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    args
}

/// Parses Claude Code `--output-format json` envelope, preferring `structured_output`.
pub fn parse_claude_json_envelope(raw: &str) -> Result<String, AppError> {
    let val: serde_json::Value = serde_json::from_str(raw.trim()).map_err(|_| {
        AppError::Internal("Output JSON di Claude Code CLI non interpretabile.".to_string())
    })?;
    if val.get("is_error").and_then(|v| v.as_bool()) == Some(true) {
        let msg = val
            .get("result")
            .and_then(|v| v.as_str())
            .unwrap_or("Errore restituito da Claude Code CLI.");
        return Err(AppError::Internal(format!("Claude Code CLI: {msg}")));
    }
    if let Some(structured) = val.get("structured_output") {
        if !structured.is_null() {
            return serde_json::to_string(structured).map_err(|e| {
                AppError::Internal(format!("Serializzazione output Claude fallita: {e}"))
            });
        }
    }
    if let Some(res) = val.get("result").and_then(|v| v.as_str()) {
        if !res.trim().is_empty() {
            return Ok(res.to_string());
        }
    }
    Err(AppError::Internal(
        "Claude Code CLI non ha restituito contenuto JSON.".to_string(),
    ))
}

/// Parses Gemini CLI `--output-format json` envelope.
pub fn parse_gemini_cli_envelope(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(resp) = val.get("response").and_then(|v| v.as_str()) {
            if !resp.trim().is_empty() {
                return Ok(resp.to_string());
            }
        }
        if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
            return Err(AppError::Internal(format!("Gemini CLI: {err}")));
        }
    }
    Ok(trimmed.to_string())
}

fn create_isolated_temp_dir(prefix: &str) -> Result<(PathBuf, TempDirGuard), AppError> {
    let dir = std::env::temp_dir().join(format!("safegrade-{prefix}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok((dir.clone(), TempDirGuard(dir)))
}

async fn run_cli_with_stdin(
    bin: &Path,
    args: &[String],
    cwd: &Path,
    stdin_text: &str,
    extra_env_keys: &[&str],
    cancel: &CancellationToken,
) -> Result<(bool, String, String), AppError> {
    let path_env = cli_enriched_path();
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::platform::apply_sanitized_env(&mut cmd, extra_env_keys, Some(&path_env));

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::Internal(format!("Impossibile avviare CLI AI: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_text.as_bytes())
            .await
            .map_err(|e| AppError::Internal(format!("Errore invio prompt stdin alla CLI: {e}")))?;
        let _ = stdin.flush().await;
    }

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Internal("Pipe stdout CLI non disponibile.".to_string()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Internal("Pipe stderr CLI non disponibile.".to_string()))?;

    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });

    let status = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            return Err(AppError::Validation("Operazione CLI AI annullata.".to_string()));
        }
        res = tokio::time::timeout(Duration::from_secs(300), child.wait()) => {
            match res {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => {
                    let _ = child.kill().await;
                    return Err(AppError::Internal(format!("Errore attesa chiusura CLI AI: {e}")));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    return Err(AppError::Internal(
                        "Timeout di 300s durante l’esecuzione della CLI AI.".to_string(),
                    ));
                }
            }
        }
    };

    let out_str = out_task.await.unwrap_or_default();
    let err_str = err_task.await.unwrap_or_default();
    Ok((status.success(), out_str, err_str))
}

#[allow(clippy::too_many_arguments)]
pub async fn call_external_cli_structured_json(
    kind: ExternalCliKind,
    custom_path: &str,
    model: &str,
    schema: &serde_json::Value,
    json_skeleton_hint: Option<&str>,
    system_msg: &str,
    user_msg: &str,
    allow_web_search: bool,
    cancel: &CancellationToken,
) -> Result<String, AppError> {
    let _sleep_guard = SleepInhibitor::acquire();
    let bin = resolve_cli_binary(kind, custom_path).ok_or_else(|| {
        AppError::Validation(format!(
            "{} (`{}`) non trovata su questo computer.",
            kind.display_name(),
            kind.binary_stem()
        ))
    })?;

    let safe_model = if model.trim().is_empty() {
        None
    } else {
        Some(validate_model_slug(model)?)
    };

    let (tmp_dir, _guard) = create_isolated_temp_dir(kind.binary_stem())?;
    let schema_compact = serde_json::to_string(schema)?;
    let tool_policy = if allow_web_search {
        "Puoi usare SOLO la ricerca web in sola lettura se il docente cita un indice o una fonte online specifica; NON leggere/scrivere file né eseguire comandi. Rispondi esclusivamente con JSON valido conforme allo schema"
    } else {
        "NON usare alcun tool, non leggere né scrivere file, non eseguire comandi; rispondi esclusivamente con JSON valido conforme allo schema"
    };
    let skeleton_block = json_skeleton_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\n\nESEMPIO STRUTTURA JSON:\n{s}"))
        .unwrap_or_default();
    let combined_prompt = format!(
        "ISTRUZIONI DI SISTEMA VINCOLANTI ({tool_policy}):\n\
         {system_msg}\n\n\
         SCHEMA JSON OBBLIGATORIO:\n\
         {schema_compact}{skeleton_block}\n\n\
         ---\n\n\
         {user_msg}"
    );

    match kind {
        ExternalCliKind::Claude => {
            let args =
                build_claude_lockdown_args(&schema_compact, safe_model.as_deref(), allow_web_search);
            let (ok, stdout, stderr) =
                run_cli_with_stdin(&bin, &args, &tmp_dir, &combined_prompt, &[], cancel).await?;
            if !ok {
                let detail: String = if !stderr.trim().is_empty() {
                    stderr.trim().chars().take(280).collect()
                } else {
                    stdout.trim().chars().take(280).collect()
                };
                return Err(AppError::Internal(format!(
                    "Claude Code CLI terminata con errore: {detail}"
                )));
            }
            parse_claude_json_envelope(&stdout)
        }
        ExternalCliKind::Codex => {
            let schema_file = tmp_dir.join("schema.json");
            let out_file = tmp_dir.join("output.json");
            let strict_schema = crate::ai::http_providers::prepare_openai_strict_schema(schema);
            std::fs::write(&schema_file, serde_json::to_vec(&strict_schema)?)?;
            let args = build_codex_lockdown_args(
                &schema_file,
                &out_file,
                safe_model.as_deref(),
                allow_web_search,
            );
            let (ok, stdout, stderr) = run_cli_with_stdin(
                &bin,
                &args,
                &tmp_dir,
                &combined_prompt,
                &["CODEX_HOME"],
                cancel,
            )
            .await?;
            if !ok {
                let detail: String = stderr.trim().chars().take(280).collect();
                return Err(AppError::Internal(format!(
                    "OpenAI Codex CLI terminata con errore: {detail}"
                )));
            }
            if out_file.is_file() {
                let content = std::fs::read_to_string(&out_file)?;
                if !content.trim().is_empty() {
                    return Ok(content);
                }
            }
            if !stdout.trim().is_empty() {
                return Ok(stdout);
            }
            Err(AppError::Internal(
                "OpenAI Codex CLI non ha prodotto output JSON.".to_string(),
            ))
        }
        ExternalCliKind::Gemini => {
            let policy_file = tmp_dir.join("policy.toml");
            let policy = if allow_web_search {
                GEMINI_WEB_SEARCH_ONLY_POLICY_TOML
            } else {
                GEMINI_DENY_ALL_POLICY_TOML
            };
            std::fs::write(&policy_file, policy)?;
            let args = build_gemini_lockdown_args(&policy_file, safe_model.as_deref());
            let (ok, stdout, stderr) =
                run_cli_with_stdin(&bin, &args, &tmp_dir, &combined_prompt, &[], cancel).await?;
            if !ok {
                let detail: String = stderr.trim().chars().take(280).collect();
                return Err(AppError::Internal(format!(
                    "Gemini CLI terminata con errore: {detail}"
                )));
            }
            parse_gemini_cli_envelope(&stdout)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cli_lockdown_args_enforce_zero_tools_and_sandbox() {
        let claude = build_claude_lockdown_args("{\"type\":\"object\"}", Some("sonnet"), false);
        assert!(claude.contains(&"--bare".to_string()));
        assert!(claude.contains(&"--disallowedTools".to_string()));
        assert!(claude.contains(&"*".to_string()));
        assert!(claude.contains(&"--json-schema".to_string()));

        let claude_web = build_claude_lockdown_args("{\"type\":\"object\"}", Some("sonnet"), true);
        assert!(claude_web.contains(&"--allowedTools".to_string()));
        assert!(claude_web.contains(&"WebSearch".to_string()));
        assert!(claude_web.iter().any(|a| a.contains("Bash")));

        let codex = build_codex_lockdown_args(
            Path::new("/tmp/s.json"),
            Path::new("/tmp/o.json"),
            Some("o4-mini"),
            false,
        );
        assert!(codex.contains(&"--sandbox".to_string()));
        assert!(codex.contains(&"read-only".to_string()));
        assert!(codex.contains(&"permissions.network.enabled=false".to_string()));
        assert!(codex.contains(&"--output-schema".to_string()));

        let codex_web = build_codex_lockdown_args(
            Path::new("/tmp/s.json"),
            Path::new("/tmp/o.json"),
            Some("o4-mini"),
            true,
        );
        assert!(codex_web.contains(&"read-only".to_string()));
        assert!(codex_web.contains(&"features.web_search_request=true".to_string()));

        let gemini = build_gemini_lockdown_args(Path::new("/tmp/deny.toml"), Some("gemini-2.5-pro"));
        assert!(gemini.contains(&"--approval-mode=default".to_string()));
        assert!(gemini.contains(&"--policy".to_string()));
        assert!(GEMINI_DENY_ALL_POLICY_TOML.contains("decision = \"deny\""));
        assert!(GEMINI_WEB_SEARCH_ONLY_POLICY_TOML.contains("google_web_search"));
        assert!(GEMINI_WEB_SEARCH_ONLY_POLICY_TOML.contains("decision = \"deny\""));
    }

    #[test]
    fn test_parse_claude_and_gemini_envelopes() {
        let claude_ok = r#"{"is_error":false,"structured_output":{"points_awarded":3.0,"comment":"OK"}}"#;
        let parsed: serde_json::Value =
            serde_json::from_str(&parse_claude_json_envelope(claude_ok).unwrap()).unwrap();
        assert_eq!(parsed["points_awarded"], 3.0);

        let claude_err = r#"{"is_error":true,"result":"not authenticated"}"#;
        assert!(parse_claude_json_envelope(claude_err).is_err());

        let gem_ok = r#"{"response":"{\"title\":\"Verifica\"}"}"#;
        assert_eq!(
            parse_gemini_cli_envelope(gem_ok).unwrap(),
            "{\"title\":\"Verifica\"}"
        );
    }
}
