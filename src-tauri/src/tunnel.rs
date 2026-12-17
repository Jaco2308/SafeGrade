use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_util::sync::CancellationToken;

use crate::error::AppError;
use crate::models::NetworkInterfaceInfo;

const SEB_HEALTH_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 SEB/3.7.0";

const TUNNELMOLE_WS_URL: &str = "wss://service.tunnelmole.com:8083";
const TUNNELMOLE_MAX_CONCURRENCY: usize = 32;
pub const MAX_TUNNELMOLE_REQ_BYTES: usize = 512 * 1024;
const MAX_TUNNELMOLE_RESP_BYTES: usize = 32 * 1024 * 1024;
const MAX_TUNNELMOLE_URL_LEN: usize = 8192;

/// Pinned official SSH host keys for `localhost.run` (`ssh-keyscan localhost.run`) so SSH runs
/// with `StrictHostKeyChecking=yes` without trusting arbitrary MITM endpoints (`I31`).
const LOCALHOST_RUN_KNOWN_HOSTS: &str = "\
localhost.run ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9\n\
localhost.run ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC3lJnhW1oCXuAYV9IBdcJA+Vx7AHL5S/ZQvV2fhceOAPgO2kNQZla6xvUwoE4iw8lYu3zoE1KtieCU9yInWOVI6W/wFaT/ETH1tn55T2FVsK/zaxPiHZVJGLPPdEEid0vS2p1JDfc9onZ0pNSHLl1QusIOeMUyZ2bUMMLLgw46KOT9S3s/LmxgoJ3PocVUn5rVXz/Dng7Y8jYNe4IFrZOAUsi7hNBa+OYja6ceefpDvNDEJ1BdhbYfGolBdNA7f+FNl0kfaWru4Cblr843wBe2ckO/sNqgeAMXO/qH+SSgQxUXF2AgAw+TGp3yCIyYoOPvOgvcPsQziJLmDbUuQpnH\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelProviderKind {
    Auto,
    Cloudflare,
    Tunnelmole,
    LocalhostRun,
}

impl TunnelProviderKind {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "cloudflare" => Self::Cloudflare,
            "tunnelmole" => Self::Tunnelmole,
            "localhost_run" => Self::LocalhostRun,
            _ => Self::Auto,
        }
    }

    pub fn is_valid_setting(raw: &str) -> bool {
        matches!(
            raw.trim(),
            "auto" | "cloudflare" | "tunnelmole" | "localhost_run"
        )
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Cloudflare => "cloudflare",
            Self::Tunnelmole => "tunnelmole",
            Self::LocalhostRun => "localhost_run",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Auto => "Automatico",
            Self::Cloudflare => "Cloudflare",
            Self::Tunnelmole => "Tunnelmole",
            Self::LocalhostRun => "localhost.run",
        }
    }
}

/// Active handle for whichever public HTTPS tunnel provider is serving the current exam session.
pub enum ActiveTunnelHandle {
    Cloudflare(Child),
    Tunnelmole {
        cancel: CancellationToken,
        task: Option<JoinHandle<()>>,
    },
    LocalhostRun {
        child: Child,
        stdin: Option<ChildStdin>,
        known_hosts_tmp: Option<PathBuf>,
    },
}

impl ActiveTunnelHandle {
    pub async fn stop(mut self) {
        match &mut self {
            Self::Cloudflare(child) => {
                kill_child_silently(child).await;
            }
            Self::Tunnelmole { cancel, task } => {
                cancel.cancel();
                if let Some(handle) = task.take() {
                    let abort_handle = handle.abort_handle();
                    if tokio::time::timeout(Duration::from_secs(2), handle)
                        .await
                        .is_err()
                    {
                        abort_handle.abort();
                    }
                }
            }
            Self::LocalhostRun {
                child,
                stdin,
                known_hosts_tmp,
            } => {
                let _ = stdin.take();
                kill_child_silently(child).await;
                if let Some(path) = known_hosts_tmp.take() {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
}

impl Drop for ActiveTunnelHandle {
    fn drop(&mut self) {
        match self {
            Self::Cloudflare(_) => {
                // kill_on_drop(true) is set on spawn.
            }
            Self::Tunnelmole { cancel, task } => {
                cancel.cancel();
                if let Some(handle) = task.take() {
                    handle.abort();
                }
            }
            Self::LocalhostRun {
                known_hosts_tmp, ..
            } => {
                // kill_on_drop(true) is set on spawn.
                if let Some(path) = known_hosts_tmp.take() {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
}

/// Enumerates active non-loopback IPv4 interfaces suitable for classroom LAN mode.
pub fn list_lan_interfaces() -> Vec<NetworkInterfaceInfo> {
    let Ok(addrs) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut items = Vec::new();

    for iface in addrs {
        if iface.is_loopback() {
            continue;
        }
        if let if_addrs::IfAddr::V4(v4) = iface.addr {
            let ip = v4.ip;
            if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() {
                continue;
            }
            let ip_str = ip.to_string();
            let key = (iface.name.clone(), ip_str.clone());
            if seen.insert(key) {
                items.push(NetworkInterfaceInfo {
                    name: iface.name,
                    ip: ip_str,
                });
            }
        }
    }

    items.sort_by(|a, b| {
        let iface_priority = |name: &str| -> u8 {
            let lower = name.to_ascii_lowercase();
            if name == "en0" || lower.contains("wi-fi") || lower.contains("wifi") {
                0
            } else if lower.starts_with("ethernet") || name == "en1" {
                1
            } else {
                2
            }
        };
        let a_pri = iface_priority(&a.name);
        let b_pri = iface_priority(&b.name);
        a_pri
            .cmp(&b_pri)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.ip.cmp(&b.ip))
    });
    items
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudflaredSource {
    Custom,
    Bundled,
    System,
}

impl CloudflaredSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Custom => "custom",
            Self::Bundled => "bundled",
            Self::System => "system",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCloudflared {
    pub path: PathBuf,
    pub source: CloudflaredSource,
}

fn is_non_symlink_executable(p: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(p) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn bundled_sidecar_candidates(exe_dir: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        vec![
            exe_dir.join("cloudflared.exe"),
            exe_dir.join("cloudflared-x86_64-pc-windows-msvc.exe"),
        ]
    }
    #[cfg(not(target_os = "windows"))]
    {
        vec![
            exe_dir.join("cloudflared"),
            exe_dir.join("cloudflared-universal-apple-darwin"),
            exe_dir.join("cloudflared-aarch64-apple-darwin"),
            exe_dir.join("cloudflared-x86_64-apple-darwin"),
            exe_dir.join("cloudflared-x86_64-unknown-linux-gnu"),
        ]
    }
}

fn resolve_cloudflared_with_roots(
    custom_path: &str,
    exe_dir: Option<&Path>,
    system_candidates: &[PathBuf],
    search_path_env: bool,
) -> Option<ResolvedCloudflared> {
    let trimmed = custom_path.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if p.is_file() {
            return Some(ResolvedCloudflared {
                path: p,
                source: CloudflaredSource::Custom,
            });
        }
    }

    if let Some(dir) = exe_dir {
        for cand in bundled_sidecar_candidates(dir) {
            if is_non_symlink_executable(&cand) {
                return Some(ResolvedCloudflared {
                    path: cand,
                    source: CloudflaredSource::Bundled,
                });
            }
        }
    }

    for p in system_candidates {
        if p.is_file() {
            return Some(ResolvedCloudflared {
                path: p.clone(),
                source: CloudflaredSource::System,
            });
        }
    }

    if search_path_env {
        if let Some(path_env) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_env) {
                for candidate in crate::platform::executable_candidates(&dir, "cloudflared") {
                    if candidate.is_file() {
                        return Some(ResolvedCloudflared {
                            path: candidate,
                            source: CloudflaredSource::System,
                        });
                    }
                }
            }
        }
    }

    None
}

/// Resolves `cloudflared` with strict priority:
/// 1) teacher-configured custom path -> 2) bundled Tauri sidecar -> 3) OS / `PATH` install.
pub fn resolve_cloudflared_info(custom_path: &str) -> Option<ResolvedCloudflared> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));

    let mut system_candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        system_candidates.push(PathBuf::from(r"C:\Program Files\cloudflared\cloudflared.exe"));
        system_candidates.push(PathBuf::from(r"C:\Program Files (x86)\cloudflared\cloudflared.exe"));
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            system_candidates.push(
                base.join("Microsoft")
                    .join("WinGet")
                    .join("Links")
                    .join("cloudflared.exe"),
            );
            system_candidates.push(base.join("cloudflared").join("cloudflared.exe"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        system_candidates.push(PathBuf::from("/opt/homebrew/bin/cloudflared"));
        system_candidates.push(PathBuf::from("/usr/local/bin/cloudflared"));
        system_candidates.push(PathBuf::from("/usr/bin/cloudflared"));
    }

    resolve_cloudflared_with_roots(custom_path, exe_dir.as_deref(), &system_candidates, true)
}

pub fn resolve_cloudflared_binary(custom_path: &str) -> Option<PathBuf> {
    resolve_cloudflared_info(custom_path).map(|r| r.path)
}

/// Resolves the OS OpenSSH client binary (`ssh` on macOS/Linux, built-in OpenSSH `ssh.exe` on Windows 10/11).
pub fn resolve_ssh_binary() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(sys_root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR"))
        {
            candidates.push(
                PathBuf::from(sys_root)
                    .join("System32")
                    .join("OpenSSH")
                    .join("ssh.exe"),
            );
        }
        candidates.push(PathBuf::from(r"C:\Windows\System32\OpenSSH\ssh.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\Git\usr\bin\ssh.exe"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/usr/bin/ssh"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/ssh"));
        candidates.push(PathBuf::from("/usr/local/bin/ssh"));
    }

    for p in candidates {
        if p.is_file() {
            return Some(p);
        }
    }

    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            for candidate in crate::platform::executable_candidates(&dir, "ssh") {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

pub fn extract_trycloudflare_url(line: &str) -> Option<String> {
    let re = Regex::new(r"https://[a-z0-9-]+\.trycloudflare\.com")
        .expect("static trycloudflare regex must compile");
    re.find(line).map(|m| m.as_str().to_string())
}

pub fn is_tunnel_registered_line(line: &str) -> bool {
    line.to_ascii_lowercase()
        .contains("registered tunnel connection")
}

pub fn is_valid_tunnelmole_hostname(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    let re = Regex::new(r"^([a-z0-9][a-z0-9-]*\.)+tunnelmole\.net$")
        .expect("static tunnelmole regex must compile");
    re.is_match(trimmed)
}

pub fn is_valid_localhost_run_hostname(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    let re = Regex::new(r"^([a-z0-9][a-z0-9-]*\.)+lhr\.life$")
        .expect("static localhost.run regex must compile");
    re.is_match(trimmed)
}

/// Extracts the assigned `*.lhr.life` hostname from a `localhost.run -- --output json` event line
/// (or plain-text fallback line if the server format changes slightly).
pub fn extract_localhost_run_hostname(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            let candidates = [
                val.get("address").and_then(|v| v.as_str()),
                val.get("subject").and_then(|v| v.as_str()),
                val.get("data")
                    .and_then(|d| d.get("address"))
                    .and_then(|v| v.as_str()),
            ];
            for cand in candidates.into_iter().flatten() {
                let clean = cand
                    .trim()
                    .to_ascii_lowercase()
                    .trim_start_matches("https://")
                    .trim_start_matches("http://")
                    .trim_end_matches('/')
                    .to_string();
                if is_valid_localhost_run_hostname(&clean) {
                    return Some(clean);
                }
            }
        }
    }

    let re = Regex::new(r"https://((?:[a-z0-9][a-z0-9-]*\.)+lhr\.life)")
        .expect("static localhost.run url regex must compile");
    re.captures(trimmed)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_ascii_lowercase())
        .filter(|h| is_valid_localhost_run_hostname(h))
}

async fn kill_child_silently(child: &mut Child) {
    let _ = child.kill().await;
    let _ = child.wait().await;
}

/// Verifies that the local loopback Axum server responds `200 OK` with JSON `{"ok": true}`
/// (always bypassing any HTTP/HTTPS proxy).
pub async fn verify_local_health(local_port: u16, session_token: &str) -> Result<(), AppError> {
    let local_health = format!("http://127.0.0.1:{local_port}/api/exam/{session_token}/health");
    let local_client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| AppError::Internal(format!("Errore client health locale: {e}")))?;

    for _ in 0..3 {
        if let Ok(resp) = local_client.get(&local_health).send().await {
            if resp.status() == reqwest::StatusCode::OK {
                if let Ok(body) = resp.text().await {
                    if is_health_json_ok(&body) {
                        return Ok(());
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    Err(AppError::Internal(
        "Il server studente locale non risponde sul controllo interno /health.".to_string(),
    ))
}

fn is_health_json_ok(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("ok").and_then(|ok| ok.as_bool()))
        == Some(true)
}

fn looks_like_html(body: &str) -> bool {
    let prefix = body.trim_start().to_ascii_lowercase();
    prefix.starts_with("<!doctype html")
        || prefix.starts_with("<html")
        || prefix.contains("<html")
        || prefix.contains("<body")
}

/// Strict end-to-end probe against a public tunnel `/api/exam/<token>/health` URL (`I31`).
///
/// Sends a realistic Safe Exam Browser `User-Agent`, forbids redirects, and accepts ONLY
/// `HTTP 200 OK` with JSON `{"ok": true}` — rejecting `NXDOMAIN`, `530`/`502`, `307`, and
/// provider HTML warning interstitials.
pub async fn verify_public_health_url(
    health_url: &str,
    attempts: usize,
    retry_delay: Duration,
) -> Result<(), String> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5));
    if health_url.starts_with("http://127.0.0.1") || health_url.starts_with("http://localhost") {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| format!("Errore client health tunnel: {e}"))?;

    let mut last_reason = "nessuna risposta dal tunnel pubblico".to_string();
    let total = attempts.max(1);

    for attempt in 0..total {
        match client
            .get(health_url)
            .header(reqwest::header::USER_AGENT, SEB_HEALTH_USER_AGENT)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/html;q=0.9, */*;q=0.8",
            )
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                if status.is_redirection() {
                    last_reason = format!(
                        "redirect HTTP {} (possibile pagina di avviso incompatibile con SEB)",
                        status.as_u16()
                    );
                } else if status != reqwest::StatusCode::OK {
                    last_reason = format!("HTTP {}", status.as_u16());
                } else {
                    match resp.bytes().await {
                        Ok(bytes) => {
                            let slice = &bytes[..bytes.len().min(16 * 1024)];
                            let body = String::from_utf8_lossy(slice);
                            if is_health_json_ok(&body) {
                                return Ok(());
                            } else if looks_like_html(&body) {
                                last_reason =
                                    "pagina HTML intermedia ricevuta al posto di /health JSON (incompatibile con SEB)"
                                        .to_string();
                            } else {
                                last_reason =
                                    "risposta /health non valida (JSON {\"ok\":true} assente)"
                                        .to_string();
                            }
                        }
                        Err(err) => {
                            last_reason = format!("lettura risposta fallita: {err}");
                        }
                    }
                }
            }
            Err(err) => {
                let msg = err.to_string();
                let lower = msg.to_ascii_lowercase();
                if lower.contains("dns")
                    || lower.contains("failed to lookup")
                    || lower.contains("nodename")
                    || lower.contains("nxdomain")
                    || lower.contains("no such host")
                {
                    last_reason = "DNS non risolvibile (NXDOMAIN o propagazione assente)".to_string();
                } else if err.is_timeout() {
                    last_reason = "timeout raggiungibilità pubblica".to_string();
                } else if err.is_connect() {
                    last_reason = "connessione rifiutata o bloccata dal firewall".to_string();
                } else {
                    last_reason = format!("errore di rete: {msg}");
                }
            }
        }

        if attempt + 1 < total {
            tokio::time::sleep(retry_delay).await;
        }
    }

    Err(last_reason)
}

/// Spawns `cloudflared` quick-tunnel without shell invocation, waits up to 20s for both the
/// `trycloudflare.com` URL and connection registration, verifies local `/health`, then strictly
/// validates the public `/health` endpoint. If DNS/reachability fails (e.g. Cloudflare NXDOMAIN),
/// terminates `cloudflared` and returns `Err` so automatic failover can switch provider.
pub async fn start_cloudflared_tunnel(
    bin_path: &Path,
    protocol: &str,
    local_port: u16,
    session_token: &str,
) -> Result<(ActiveTunnelHandle, String), AppError> {
    let proto = match protocol.trim() {
        "auto" | "quic" | "http2" => protocol.trim(),
        _ => "http2",
    };

    verify_local_health(local_port, session_token).await?;

    let local_url = format!("http://127.0.0.1:{local_port}");
    let mut cmd = Command::new(bin_path);
    crate::platform::apply_sanitized_env(&mut cmd, &[], None);
    let mut child = cmd
        .args([
            "tunnel",
            "--protocol",
            proto,
            "--url",
            &local_url,
            "--no-autoupdate",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| AppError::Internal(format!("Impossibile avviare cloudflared: {e}")))?;

    let (tx, mut rx) = mpsc::channel::<String>(64);

    if let Some(stdout) = child.stdout.take() {
        let tx_out = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_out.try_send(line);
            }
        });
    }

    if let Some(stderr) = child.stderr.take() {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_err.try_send(line);
            }
        });
    }
    drop(tx);

    let mut recent_logs: Vec<String> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut found_url: Option<String> = None;
    let mut registered = false;

    while tokio::time::Instant::now() < deadline && !(found_url.is_some() && registered) {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some(line)) => {
                if found_url.is_none() {
                    if let Some(url) = extract_trycloudflare_url(&line) {
                        found_url = Some(url);
                    }
                }
                if is_tunnel_registered_line(&line) {
                    registered = true;
                }
                if recent_logs.len() >= 12 {
                    recent_logs.remove(0);
                }
                recent_logs.push(line);
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }

    tokio::spawn(async move {
        while rx.recv().await.is_some() {}
    });

    let tail = recent_logs
        .iter()
        .rev()
        .take(4)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");

    let Some(tunnel_origin) = found_url else {
        kill_child_silently(&mut child).await;
        return Err(AppError::Internal(format!(
            "Cloudflare non ha assegnato un URL entro 20s ({tail})"
        )));
    };

    if !registered {
        let exited = matches!(child.try_wait(), Ok(Some(_)));
        kill_child_silently(&mut child).await;
        let reason = if exited {
            "cloudflared si è chiuso prima di registrare il tunnel"
        } else {
            "cloudflared non ha completato la registrazione entro 20s"
        };
        return Err(AppError::Internal(format!("{reason} ({tail})")));
    }

    // Brief pause before first public lookup to avoid macOS negative DNS caching on fresh subdomains.
    tokio::time::sleep(Duration::from_millis(1500)).await;

    let public_health = format!("{tunnel_origin}/api/exam/{session_token}/health");
    if let Err(reason) =
        verify_public_health_url(&public_health, 4, Duration::from_secs(2)).await
    {
        kill_child_silently(&mut child).await;
        return Err(AppError::Internal(format!(
            "Cloudflare non raggiungibile: {reason}"
        )));
    }

    if !matches!(child.try_wait(), Ok(None)) {
        kill_child_silently(&mut child).await;
        return Err(AppError::Internal(format!(
            "cloudflared è terminato inattesamente dopo la verifica ({tail})"
        )));
    }

    Ok((ActiveTunnelHandle::Cloudflare(child), tunnel_origin))
}

// ---------------------------------------------------------------------------
// Provider #2: Tunnelmole (Pure-Rust WSS client over TLS port 8083, zero Node)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct TunnelmoleInitPayload<'a> {
    #[serde(rename = "type")]
    msg_type: &'static str,
    #[serde(rename = "clientId")]
    client_id: &'a str,
    #[serde(rename = "connectionInfo")]
    connection_info: TunnelmoleConnectionInfo,
}

#[derive(Debug, Serialize)]
struct TunnelmoleConnectionInfo {
    #[serde(rename = "isCli")]
    is_cli: bool,
    #[serde(rename = "isNpm")]
    is_npm: bool,
    #[serde(rename = "nodeVersion")]
    node_version: &'static str,
    #[serde(rename = "tunnelmoleVersion")]
    tunnelmole_version: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct TunnelmoleForwardedRequest {
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, serde_json::Value>,
    #[serde(default)]
    pub body: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TunnelmoleForwardedResponse {
    #[serde(rename = "type")]
    pub msg_type: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub url: String,
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    pub headers: serde_json::Map<String, serde_json::Value>,
    pub body: String,
}

fn is_hop_by_hop_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn build_tunnelmole_error_response(
    request_id: String,
    url: String,
    status_code: u16,
    message: &str,
) -> TunnelmoleForwardedResponse {
    let mut headers = serde_json::Map::new();
    headers.insert(
        "content-type".to_string(),
        serde_json::Value::String("text/plain; charset=utf-8".to_string()),
    );
    let body = base64::engine::general_purpose::STANDARD.encode(message.as_bytes());
    TunnelmoleForwardedResponse {
        msg_type: "forwardedResponse".to_string(),
        request_id,
        url,
        status_code,
        headers,
        body,
    }
}

/// Forwards a single Tunnelmole `forwardedRequest` strictly to `http://127.0.0.1:<local_port><url>`
/// with path validation, bounded request/response sizes, zero redirect following, and exact header
/// preservation (including multi-value `Set-Cookie`, `X-SafeExamBrowser-ConfigKeyHash`, `COOP/COEP`).
pub async fn forward_tunnelmole_request(
    client: &reqwest::Client,
    local_port: u16,
    req: TunnelmoleForwardedRequest,
) -> TunnelmoleForwardedResponse {
    let request_id = req.request_id;
    let url = req.url;

    // 1. Strict relative-path validation (prevent SSRF / CRLF / authority injection).
    if url.is_empty()
        || !url.starts_with('/')
        || url.starts_with("//")
        || url.len() > MAX_TUNNELMOLE_URL_LEN
        || url.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
    {
        return build_tunnelmole_error_response(request_id, url, 400, "Bad Request");
    }

    // 2. Method allowlist.
    let method_upper = req.method.trim().to_ascii_uppercase();
    let method = match method_upper.as_str() {
        "GET" => reqwest::Method::GET,
        "HEAD" => reqwest::Method::HEAD,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        "PATCH" => reqwest::Method::PATCH,
        "OPTIONS" => reqwest::Method::OPTIONS,
        _ => {
            return build_tunnelmole_error_response(request_id, url, 405, "Method Not Allowed");
        }
    };

    // 3. Bounded base64 body decode (check encoded length before allocating).
    let body_bytes = if let Some(b64) = req.body.as_deref() {
        if b64.is_empty() {
            Vec::new()
        } else {
            let max_b64_len = (MAX_TUNNELMOLE_REQ_BYTES / 3 + 2) * 4;
            if b64.len() > max_b64_len {
                return build_tunnelmole_error_response(request_id, url, 413, "Payload Too Large");
            }
            match base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                Ok(decoded) if decoded.len() <= MAX_TUNNELMOLE_REQ_BYTES => decoded,
                Ok(_) => {
                    return build_tunnelmole_error_response(
                        request_id,
                        url,
                        413,
                        "Payload Too Large",
                    );
                }
                Err(_) => {
                    return build_tunnelmole_error_response(
                        request_id,
                        url,
                        400,
                        "Invalid Request Body",
                    );
                }
            }
        }
    } else {
        Vec::new()
    };

    // 4. Build loopback HTTP request with sanitized headers.
    let target_url = format!("http://127.0.0.1:{local_port}{url}");
    let mut builder = client.request(method, &target_url);

    for (raw_name, raw_val) in req.headers {
        let lower = raw_name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || lower == "host"
            || lower == "content-length"
            || lower == "cf-connecting-ip"
            || is_hop_by_hop_header(&lower)
        {
            continue;
        }
        let Ok(header_name) = reqwest::header::HeaderName::from_bytes(lower.as_bytes()) else {
            continue;
        };
        match raw_val {
            serde_json::Value::String(s) => {
                if let Ok(hv) = reqwest::header::HeaderValue::from_str(&s) {
                    builder = builder.header(header_name, hv);
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    if let Some(s) = item.as_str() {
                        if let Ok(hv) = reqwest::header::HeaderValue::from_str(s) {
                            builder = builder.header(header_name.clone(), hv);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    // 5. Execute request against local Axum and read bounded response.
    let mut resp = match builder.send().await {
        Ok(r) => r,
        Err(_) => {
            return build_tunnelmole_error_response(request_id, url, 502, "Bad Gateway");
        }
    };

    let status_code = resp.status().as_u16();

    // Preserve multi-value headers (especially `set-cookie`) faithfully.
    let mut grouped: HashMap<String, Vec<String>> = HashMap::new();
    for (name, value) in resp.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_header(&lower) || lower == "content-length" {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            grouped.entry(lower).or_default().push(val_str.to_string());
        }
    }

    let mut body_out: Vec<u8> = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if body_out.len() + chunk.len() > MAX_TUNNELMOLE_RESP_BYTES {
                    return build_tunnelmole_error_response(
                        request_id,
                        url,
                        502,
                        "Response Too Large",
                    );
                }
                body_out.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => {
                return build_tunnelmole_error_response(request_id, url, 502, "Bad Gateway");
            }
        }
    }

    let mut headers_map = serde_json::Map::new();
    for (k, mut vals) in grouped {
        if vals.len() == 1 {
            headers_map.insert(k, serde_json::Value::String(vals.remove(0)));
        } else if vals.len() > 1 {
            headers_map.insert(
                k,
                serde_json::Value::Array(vals.into_iter().map(serde_json::Value::String).collect()),
            );
        }
    }
    headers_map.insert(
        "content-length".to_string(),
        serde_json::Value::String(body_out.len().to_string()),
    );

    TunnelmoleForwardedResponse {
        msg_type: "forwardedResponse".to_string(),
        request_id,
        url,
        status_code,
        headers: headers_map,
        body: base64::engine::general_purpose::STANDARD.encode(&body_out),
    }
}

/// Starts a pure-Rust Tunnelmole WSS client (`wss://service.tunnelmole.com:8083`) with zero
/// Node.js or external binaries, validates `*.tunnelmole.net`, and verifies public `/health` (`I31`).
pub async fn start_tunnelmole_tunnel(
    local_port: u16,
    session_token: &str,
) -> Result<(ActiveTunnelHandle, String), AppError> {
    verify_local_health(local_port, session_token).await?;

    let (ws_stream, _resp) = tokio::time::timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async(TUNNELMOLE_WS_URL),
    )
    .await
    .map_err(|_| {
        AppError::Internal(
            "Timeout connessione a Tunnelmole (porta 8083 probabilmente bloccata dal firewall)."
                .to_string(),
        )
    })?
    .map_err(|e| AppError::Internal(format!("Connessione WSS Tunnelmole fallita: {e}")))?;

    let (mut ws_write, mut ws_read) = ws_stream.split();

    let client_id = uuid::Uuid::new_v4().to_string();
    let init = TunnelmoleInitPayload {
        msg_type: "initialise",
        client_id: &client_id,
        connection_info: TunnelmoleConnectionInfo {
            is_cli: false,
            is_npm: false,
            node_version: "safegrade-rust",
            tunnelmole_version: "2.1.18",
        },
    };
    let init_text = serde_json::to_string(&init)
        .map_err(|e| AppError::Internal(format!("Errore serializzazione init Tunnelmole: {e}")))?;

    ws_write
        .send(WsMessage::Text(init_text.into()))
        .await
        .map_err(|e| AppError::Internal(format!("Invio handshake Tunnelmole fallito: {e}")))?;

    // Wait up to 12s for `hostnameAssigned`.
    let assigned_hostname = tokio::time::timeout(Duration::from_secs(12), async {
        while let Some(msg_res) = ws_read.next().await {
            let msg = msg_res
                .map_err(|e| AppError::Internal(format!("Errore stream Tunnelmole: {e}")))?;
            match msg {
                WsMessage::Text(text) => {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                        let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if msg_type == "hostnameAssigned" {
                            if let Some(host) = val.get("hostname").and_then(|v| v.as_str()) {
                                let clean = host.trim().to_ascii_lowercase();
                                if is_valid_tunnelmole_hostname(&clean) {
                                    return Ok(clean);
                                }
                                return Err(AppError::Internal(format!(
                                    "Hostname Tunnelmole non valido ricevuto: {clean}"
                                )));
                            }
                        } else if msg_type == "tooManyConnections" || msg_type == "error" {
                            let detail = val
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("limite o errore lato Tunnelmole");
                            return Err(AppError::Internal(format!("Tunnelmole: {detail}")));
                        }
                    }
                }
                WsMessage::Ping(payload) => {
                    let _ = ws_write.send(WsMessage::Pong(payload)).await;
                }
                WsMessage::Close(_) => {
                    return Err(AppError::Internal(
                        "Tunnelmole ha chiuso la connessione prima di assegnare l’URL.".to_string(),
                    ));
                }
                _ => {}
            }
        }
        Err(AppError::Internal(
            "Connessione Tunnelmole chiusa inattesamente.".to_string(),
        ))
    })
    .await
    .map_err(|_| {
        AppError::Internal("Tunnelmole non ha assegnato un URL entro 12s.".to_string())
    })??;

    let tunnel_origin = format!("https://{assigned_hostname}");
    let local_client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("Errore client HTTP locale Tunnelmole: {e}")))?;

    let cancel = CancellationToken::new();
    let cancel_bg = cancel.clone();
    let semaphore = Arc::new(Semaphore::new(TUNNELMOLE_MAX_CONCURRENCY));

    let task = tokio::spawn(async move {
        let (out_tx, mut out_rx) = mpsc::channel::<WsMessage>(128);
        let cancel_writer = cancel_bg.clone();

        let writer_task = tokio::spawn(async move {
            let mut ping_interval = tokio::time::interval(Duration::from_secs(25));
            ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Skip immediate first tick.
            ping_interval.tick().await;

            loop {
                tokio::select! {
                    _ = cancel_writer.cancelled() => {
                        let _ = ws_write.send(WsMessage::Close(None)).await;
                        break;
                    }
                    _ = ping_interval.tick() => {
                        if ws_write.send(WsMessage::Ping(Vec::new().into())).await.is_err() {
                            break;
                        }
                    }
                    maybe_msg = out_rx.recv() => {
                        match maybe_msg {
                            Some(msg) => {
                                if ws_write.send(msg).await.is_err() {
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
        });

        loop {
            tokio::select! {
                _ = cancel_bg.cancelled() => break,
                maybe_msg = ws_read.next() => {
                    let Some(Ok(msg)) = maybe_msg else {
                        break;
                    };
                    match msg {
                        WsMessage::Text(text) => {
                            let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
                                continue;
                            };
                            if val.get("type").and_then(|v| v.as_str()) == Some("forwardedRequest") {
                                if let Ok(fwd_req) = serde_json::from_value::<TunnelmoleForwardedRequest>(val) {
                                    let sem = Arc::clone(&semaphore);
                                    let client = local_client.clone();
                                    let tx = out_tx.clone();
                                    tokio::spawn(async move {
                                        let Ok(_permit) = sem.acquire_owned().await else {
                                            return;
                                        };
                                        let resp = forward_tunnelmole_request(&client, local_port, fwd_req).await;
                                        if let Ok(json) = serde_json::to_string(&resp) {
                                            let _ = tx.send(WsMessage::Text(json.into())).await;
                                        }
                                    });
                                }
                            }
                        }
                        WsMessage::Ping(payload) => {
                            let _ = out_tx.try_send(WsMessage::Pong(payload));
                        }
                        WsMessage::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }

        cancel_bg.cancel();
        let _ = writer_task.await;
    });

    let handle = ActiveTunnelHandle::Tunnelmole {
        cancel,
        task: Some(task),
    };

    tokio::time::sleep(Duration::from_millis(700)).await;
    let public_health = format!("{tunnel_origin}/api/exam/{session_token}/health");
    if let Err(reason) =
        verify_public_health_url(&public_health, 4, Duration::from_millis(1500)).await
    {
        handle.stop().await;
        return Err(AppError::Internal(format!(
            "Tunnelmole non raggiungibile: {reason}"
        )));
    }

    Ok((handle, tunnel_origin))
}

// ---------------------------------------------------------------------------
// Provider #3: localhost.run (Hardened OS OpenSSH on port 22, pinned host keys)
// ---------------------------------------------------------------------------

fn write_pinned_localhost_run_known_hosts() -> Result<PathBuf, AppError> {
    let path = std::env::temp_dir().join(format!(
        "safegrade-lhr-known-hosts-{}.tmp",
        uuid::Uuid::new_v4()
    ));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| AppError::Internal(format!("Errore creazione known_hosts SSH: {e}")))?;
        f.write_all(LOCALHOST_RUN_KNOWN_HOSTS.as_bytes())
            .map_err(|e| AppError::Internal(format!("Errore scrittura known_hosts SSH: {e}")))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&path, LOCALHOST_RUN_KNOWN_HOSTS.as_bytes())
            .map_err(|e| AppError::Internal(format!("Errore scrittura known_hosts SSH: {e}")))?;
    }

    Ok(path)
}

/// Builds the hardened OpenSSH argument list for `localhost.run` (`I31`):
/// zero access to teacher `~/.ssh/*` private keys, strict pinned host-key checking,
/// non-interactive batch mode, IPv4 `127.0.0.1:<port>` loopback target, structured JSON output.
pub fn build_localhost_run_ssh_args(local_port: u16, known_hosts_path: &Path) -> Vec<String> {
    let kh_escaped = known_hosts_path.display().to_string().replace('"', "");
    vec![
        "-T".to_string(),
        "-F".to_string(),
        "none".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "PubkeyAuthentication=no".to_string(),
        "-o".to_string(),
        "IdentitiesOnly=yes".to_string(),
        "-o".to_string(),
        "IdentityFile=none".to_string(),
        "-o".to_string(),
        "ForwardAgent=no".to_string(),
        "-o".to_string(),
        "ExitOnForwardFailure=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=8".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=3".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=yes".to_string(),
        "-o".to_string(),
        format!("UserKnownHostsFile=\"{kh_escaped}\""),
        "-R".to_string(),
        format!("80:127.0.0.1:{local_port}"),
        "nokey@localhost.run".to_string(),
        "--".to_string(),
        "--output".to_string(),
        "json".to_string(),
    ]
}

/// Starts a hardened `localhost.run` reverse HTTPS tunnel via the OS `ssh` client, keeps `stdin`
/// open for the session lifetime, validates `*.lhr.life`, and probes public `/health` (`I31`).
pub async fn start_localhost_run_tunnel(
    ssh_bin: &Path,
    local_port: u16,
    session_token: &str,
) -> Result<(ActiveTunnelHandle, String), AppError> {
    verify_local_health(local_port, session_token).await?;

    let known_hosts_tmp = write_pinned_localhost_run_known_hosts()?;
    let args = build_localhost_run_ssh_args(local_port, &known_hosts_tmp);

    let mut cmd = Command::new(ssh_bin);
    crate::platform::apply_sanitized_env(&mut cmd, &[], None);
    let mut child = match cmd
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&known_hosts_tmp);
            return Err(AppError::Internal(format!(
                "Impossibile avviare ssh per localhost.run: {e}"
            )));
        }
    };

    // Keep stdin open inside ActiveTunnelHandle so `ssh -T` does not close the tunnel!
    let stdin = child.stdin.take();
    let (tx, mut rx) = mpsc::channel::<String>(64);

    if let Some(stdout) = child.stdout.take() {
        let tx_out = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_out.try_send(line);
            }
        });
    }

    if let Some(stderr) = child.stderr.take() {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_err.try_send(line);
            }
        });
    }
    drop(tx);

    let mut recent_logs: Vec<String> = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(16);
    let mut found_host: Option<String> = None;

    while tokio::time::Instant::now() < deadline && found_host.is_none() {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some(line)) => {
                if let Some(host) = extract_localhost_run_hostname(&line) {
                    found_host = Some(host);
                }
                if recent_logs.len() >= 10 {
                    recent_logs.remove(0);
                }
                let compact: String = line.chars().take(240).collect();
                recent_logs.push(compact);
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }

    tokio::spawn(async move {
        while rx.recv().await.is_some() {}
    });

    let tail = recent_logs
        .iter()
        .rev()
        .take(3)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");

    let Some(hostname) = found_host else {
        drop(stdin);
        kill_child_silently(&mut child).await;
        let _ = std::fs::remove_file(&known_hosts_tmp);
        return Err(AppError::Internal(format!(
            "localhost.run non ha assegnato un URL entro 16s (porta 22 SSH forse bloccata). {tail}"
        )));
    };

    let tunnel_origin = format!("https://{hostname}");
    let handle = ActiveTunnelHandle::LocalhostRun {
        child,
        stdin,
        known_hosts_tmp: Some(known_hosts_tmp),
    };

    tokio::time::sleep(Duration::from_millis(700)).await;
    let public_health = format!("{tunnel_origin}/api/exam/{session_token}/health");
    if let Err(reason) =
        verify_public_health_url(&public_health, 4, Duration::from_millis(1500)).await
    {
        handle.stop().await;
        return Err(AppError::Internal(format!(
            "localhost.run non raggiungibile: {reason}"
        )));
    }

    Ok((handle, tunnel_origin))
}

// ---------------------------------------------------------------------------
// Automatic Failover Orchestrator: Cloudflare -> Tunnelmole -> localhost.run
// ---------------------------------------------------------------------------

/// Starts an HTTPS tunnel using either the explicit `preferred` provider or automatic cascading
/// failover (`Cloudflare -> Tunnelmole -> localhost.run`) when `preferred == Auto`.
///
/// Returns `(handle, public_origin_url, active_provider, optional_failover_warning)`.
pub async fn start_tunnel_with_failover(
    preferred: TunnelProviderKind,
    cloudflared_custom_path: &str,
    cloudflared_protocol: &str,
    local_port: u16,
    session_token: &str,
) -> Result<(ActiveTunnelHandle, String, TunnelProviderKind, Option<String>), AppError> {
    let order: Vec<TunnelProviderKind> = match preferred {
        TunnelProviderKind::Auto => vec![
            TunnelProviderKind::Cloudflare,
            TunnelProviderKind::Tunnelmole,
            TunnelProviderKind::LocalhostRun,
        ],
        single => vec![single],
    };

    let mut failures: Vec<(TunnelProviderKind, String)> = Vec::new();

    for provider in order {
        let attempt = match provider {
            TunnelProviderKind::Cloudflare => {
                if let Some(cf_bin) = resolve_cloudflared_binary(cloudflared_custom_path) {
                    start_cloudflared_tunnel(
                        &cf_bin,
                        cloudflared_protocol,
                        local_port,
                        session_token,
                    )
                    .await
                } else {
                    Err(AppError::Internal(
                        "eseguibile cloudflared non trovato".to_string(),
                    ))
                }
            }
            TunnelProviderKind::Tunnelmole => {
                start_tunnelmole_tunnel(local_port, session_token).await
            }
            TunnelProviderKind::LocalhostRun => {
                if let Some(ssh_bin) = resolve_ssh_binary() {
                    start_localhost_run_tunnel(&ssh_bin, local_port, session_token).await
                } else {
                    Err(AppError::Internal(
                        "client OpenSSH (ssh) non trovato sul sistema".to_string(),
                    ))
                }
            }
            TunnelProviderKind::Auto => unreachable!(),
        };

        match attempt {
            Ok((handle, origin)) => {
                let warning = if failures.is_empty() {
                    None
                } else {
                    let prev_summary = failures
                        .iter()
                        .map(|(p, reason)| format!("{} ({})", p.display_name(), reason))
                        .collect::<Vec<_>>()
                        .join("; ");
                    Some(format!(
                        "Failover automatico attivo su {}: {prev_summary}.",
                        provider.display_name()
                    ))
                };
                return Ok((handle, origin, provider, warning));
            }
            Err(err) => {
                failures.push((provider, err.to_string()));
            }
        }
    }

    let details = failures
        .iter()
        .map(|(p, msg)| format!("{}: {}", p.display_name(), msg))
        .collect::<Vec<_>>()
        .join(" | ");

    if preferred == TunnelProviderKind::Auto {
        Err(AppError::Internal(format!(
            "Nessun provider tunnel HTTPS disponibile al momento ({details}). Prova la modalità Rete LAN locale."
        )))
    } else {
        Err(AppError::Internal(format!(
            "Avvio tunnel {} non riuscito ({details}). Prova la modalità Automatico o Rete LAN locale.",
            preferred.display_name()
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::Router;
    use tokio::net::TcpListener;

    #[test]
    fn test_tunnel_url_and_registration_matchers() {
        let log_line = "2026-12-11T16:40:00Z INF |  https://brave-tiger-42.trycloudflare.com  |";
        assert_eq!(
            extract_trycloudflare_url(log_line).as_deref(),
            Some("https://brave-tiger-42.trycloudflare.com")
        );
        assert_eq!(extract_trycloudflare_url("no url here"), None);
        assert!(is_tunnel_registered_line(
            "2026-12-11T16:40:01Z INF Registered tunnel connection connIndex=0 connection=abc location=mxp01"
        ));
        assert!(!is_tunnel_registered_line("INF Starting tunnel"));
    }

    #[test]
    fn test_resolve_cloudflared_priority_custom_bundled_system() {
        let dir = tempfile::tempdir().expect("tempdir");
        let exe_dir = dir.path().join("bin");
        let sys_dir = dir.path().join("sys");
        std::fs::create_dir_all(&exe_dir).unwrap();
        std::fs::create_dir_all(&sys_dir).unwrap();

        let bin_name = if cfg!(target_os = "windows") {
            "cloudflared.exe"
        } else {
            "cloudflared"
        };
        let bundled = exe_dir.join(bin_name);
        let system = sys_dir.join(bin_name);
        let custom = dir.path().join("custom_cf");

        std::fs::write(&bundled, b"#!/bin/sh\n").unwrap();
        std::fs::write(&system, b"#!/bin/sh\n").unwrap();
        std::fs::write(&custom, b"#!/bin/sh\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let exec = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(&bundled, exec.clone()).unwrap();
            std::fs::set_permissions(&system, exec.clone()).unwrap();
            std::fs::set_permissions(&custom, exec).unwrap();
        }

        let res_custom = resolve_cloudflared_with_roots(
            custom.to_str().unwrap(),
            Some(&exe_dir),
            &[system.clone()],
            false,
        )
        .expect("custom resolved");
        assert_eq!(res_custom.source, CloudflaredSource::Custom);
        assert_eq!(res_custom.path, custom);

        let res_bundled =
            resolve_cloudflared_with_roots("", Some(&exe_dir), &[system.clone()], false)
                .expect("bundled resolved");
        assert_eq!(res_bundled.source, CloudflaredSource::Bundled);
        assert_eq!(res_bundled.path, bundled);

        let res_system = resolve_cloudflared_with_roots("", None, &[system.clone()], false)
            .expect("system resolved");
        assert_eq!(res_system.source, CloudflaredSource::System);
        assert_eq!(res_system.path, system);
    }

    #[tokio::test]
    async fn test_tunnel_health_rejects_html_interstitial_and_accepts_json_ok() {
        let app = Router::new()
            .route(
                "/ok",
                get(|| async {
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "application/json")],
                        r#"{"ok":true}"#,
                    )
                }),
            )
            .route(
                "/interstitial",
                get(|| async {
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "text/html")],
                        "<!doctype html><html><body>Caution warning page</body></html>",
                    )
                }),
            )
            .route(
                "/redirect",
                get(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(axum::http::header::LOCATION, "https://warning.example/")],
                        "",
                    )
                }),
            )
            .route(
                "/bad-gateway",
                get(|| async { (StatusCode::BAD_GATEWAY, "502 Bad Gateway") }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{}", addr.port());
        assert!(
            verify_public_health_url(&format!("{base}/ok"), 1, Duration::from_millis(10))
                .await
                .is_ok()
        );

        let err_html = verify_public_health_url(
            &format!("{base}/interstitial"),
            1,
            Duration::from_millis(10),
        )
        .await
        .expect_err("HTML interstitial must be rejected");
        assert!(err_html.contains("HTML"), "unexpected error: {err_html}");

        let err_redir =
            verify_public_health_url(&format!("{base}/redirect"), 1, Duration::from_millis(10))
                .await
                .expect_err("307 redirect must be rejected");
        assert!(err_redir.contains("307"), "unexpected error: {err_redir}");

        let err_502 = verify_public_health_url(
            &format!("{base}/bad-gateway"),
            1,
            Duration::from_millis(10),
        )
        .await
        .expect_err("502 must be rejected");
        assert!(err_502.contains("502"), "unexpected error: {err_502}");

        server.abort();
    }

    #[tokio::test]
    async fn test_tunnelmole_hostname_validation_and_forwarded_request_bounds() {
        assert!(is_valid_tunnelmole_hostname("abc123-xyz.tunnelmole.net"));
        assert!(!is_valid_tunnelmole_hostname("evil.com"));
        assert!(!is_valid_tunnelmole_hostname(
            "abc.tunnelmole.net.evil.com"
        ));
        assert!(!is_valid_tunnelmole_hostname("-bad.tunnelmole.net"));

        let app = Router::new().route(
            "/echo",
            post(|headers: HeaderMap, body: axum::body::Bytes| async move {
                let hash = headers
                    .get("x-safeexambrowser-configkeyhash")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let mut resp = (
                    StatusCode::OK,
                    format!("hash={hash};len={}", body.len()),
                )
                    .into_response();
                resp.headers_mut().append(
                    axum::http::header::SET_COOKIE,
                    axum::http::HeaderValue::from_static("sg_a=1; HttpOnly"),
                );
                resp.headers_mut().append(
                    axum::http::header::SET_COOKIE,
                    axum::http::HeaderValue::from_static("sg_b=2; Path=/"),
                );
                resp.headers_mut().insert(
                    axum::http::header::HeaderName::from_static("cross-origin-opener-policy"),
                    axum::http::HeaderValue::from_static("same-origin"),
                );
                resp
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // 1) Normal forwarding preserves SEB header, COOP, and multiple Set-Cookie headers.
        let mut req_headers = HashMap::new();
        req_headers.insert(
            "x-safeexambrowser-configkeyhash".to_string(),
            serde_json::Value::String("deadbeef1234".to_string()),
        );
        let resp = forward_tunnelmole_request(
            &client,
            port,
            TunnelmoleForwardedRequest {
                request_id: "req-1".to_string(),
                url: "/echo".to_string(),
                method: "POST".to_string(),
                headers: req_headers,
                body: Some(base64::engine::general_purpose::STANDARD.encode(b"ciao")),
            },
        )
        .await;
        assert_eq!(resp.status_code, 200);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(resp.body.as_bytes())
            .unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), "hash=deadbeef1234;len=4");
        assert_eq!(
            resp.headers
                .get("cross-origin-opener-policy")
                .and_then(|v| v.as_str()),
            Some("same-origin")
        );
        let cookies = resp
            .headers
            .get("set-cookie")
            .and_then(|v| v.as_array())
            .expect("multi Set-Cookie must stay array");
        assert_eq!(cookies.len(), 2);

        // 2) Path injection / authority confusion rejected with 400.
        let bad_url = forward_tunnelmole_request(
            &client,
            port,
            TunnelmoleForwardedRequest {
                request_id: "req-2".to_string(),
                url: "//evil.com/steal".to_string(),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await;
        assert_eq!(bad_url.status_code, 400);

        let crlf_url = forward_tunnelmole_request(
            &client,
            port,
            TunnelmoleForwardedRequest {
                request_id: "req-3".to_string(),
                url: "/echo\r\nX-Inject: 1".to_string(),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await;
        assert_eq!(crlf_url.status_code, 400);

        // 3) Oversized request body (> 512 KB) rejected with 413.
        let huge = vec![b'A'; MAX_TUNNELMOLE_REQ_BYTES + 16];
        let huge_resp = forward_tunnelmole_request(
            &client,
            port,
            TunnelmoleForwardedRequest {
                request_id: "req-4".to_string(),
                url: "/echo".to_string(),
                method: "POST".to_string(),
                headers: HashMap::new(),
                body: Some(base64::engine::general_purpose::STANDARD.encode(&huge)),
            },
        )
        .await;
        assert_eq!(huge_resp.status_code, 413);

        // Spoofed CF-Connecting-IP header must be stripped by Tunnelmole forwarder (`S1`).
        let mut cf_headers = HashMap::new();
        cf_headers.insert(
            "CF-Connecting-IP".to_string(),
            serde_json::Value::String("1.2.3.4".to_string()),
        );
        let app_hdr = Router::new().route(
            "/check-hdr",
            get(|hdrs: HeaderMap| async move {
                if hdrs.contains_key("cf-connecting-ip") {
                    (StatusCode::BAD_REQUEST, "leaked")
                } else {
                    (StatusCode::OK, "clean")
                }
            }),
        );
        let l2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p2 = l2.local_addr().unwrap().port();
        let s2 = tokio::spawn(async move {
            let _ = axum::serve(l2, app_hdr).await;
        });
        let cf_resp = forward_tunnelmole_request(
            &client,
            p2,
            TunnelmoleForwardedRequest {
                request_id: "r-cf".into(),
                url: "/check-hdr".into(),
                method: "GET".into(),
                headers: cf_headers,
                body: None,
            },
        )
        .await;
        assert_eq!(cf_resp.status_code, 200);
        s2.abort();

        server.abort();
    }

    #[test]
    fn test_localhost_run_json_parser_and_ssh_hardening_args() {
        let json_line = r#"{"event":"run.localhost.tunnel.registered","status":"success","address":"a1b2c3d4e5f6.lhr.life"}"#;
        assert_eq!(
            extract_localhost_run_hostname(json_line).as_deref(),
            Some("a1b2c3d4e5f6.lhr.life")
        );

        let nested_json = r#"{"event":"run.localhost.tunnel.registered","data":{"address":"609ff9c2f209ed.app.lhr.life"}}"#;
        assert_eq!(
            extract_localhost_run_hostname(nested_json).as_deref(),
            Some("609ff9c2f209ed.app.lhr.life")
        );

        let text_fallback = "tunneled with tls termination, https://deadbeef1234.lhr.life";
        assert_eq!(
            extract_localhost_run_hostname(text_fallback).as_deref(),
            Some("deadbeef1234.lhr.life")
        );

        assert_eq!(
            extract_localhost_run_hostname(r#"{"address":"evil.example.com"}"#),
            None
        );
        assert!(!is_valid_localhost_run_hostname("a.lhr.life.evil.com"));

        let args = build_localhost_run_ssh_args(3847, Path::new("/tmp/kh file.tmp"));
        assert!(args.windows(2).any(|w| w == ["-F", "none"]));
        assert!(args.contains(&"BatchMode=yes".to_string()));
        assert!(args.contains(&"PubkeyAuthentication=no".to_string()));
        assert!(args.contains(&"IdentitiesOnly=yes".to_string()));
        assert!(args.contains(&"IdentityFile=none".to_string()));
        assert!(args.contains(&"ForwardAgent=no".to_string()));
        assert!(args.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(args.contains(&"80:127.0.0.1:3847".to_string()));
        assert!(args.contains(&r#"UserKnownHostsFile="/tmp/kh file.tmp""#.to_string()));
    }

    #[tokio::test]
    #[ignore = "requires live internet access to Tunnelmole (8083) and localhost.run (22)"]
    async fn test_live_tunnelmole_and_localhost_run_smoke() {
        let token = "smoke_test_token_1234";
        let app = Router::new().route(
            "/api/exam/smoke_test_token_1234/health",
            get(|| async {
                (
                    StatusCode::OK,
                    [(axum::http::header::CONTENT_TYPE, "application/json")],
                    r#"{"ok":true}"#,
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let (tm_handle, tm_origin) = start_tunnelmole_tunnel(port, token)
            .await
            .expect("live Tunnelmole tunnel should start and pass /health");
        assert!(tm_origin.starts_with("https://"));
        assert!(tm_origin.ends_with(".tunnelmole.net"));
        tm_handle.stop().await;

        let ssh_bin = resolve_ssh_binary().expect("system ssh binary");
        let (lhr_handle, lhr_origin) = start_localhost_run_tunnel(&ssh_bin, port, token)
            .await
            .expect("live localhost.run tunnel should start and pass /health");
        assert!(lhr_origin.starts_with("https://"));
        assert!(lhr_origin.ends_with(".lhr.life"));
        lhr_handle.stop().await;

        server.abort();
    }
}
