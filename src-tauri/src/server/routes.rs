use std::collections::HashMap;
use std::net::SocketAddr;

use axum::extract::{ConnectInfo, FromRequestParts, OriginalUri, Path, State};
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_ENCODING, CONTENT_TYPE, COOKIE,
    PRAGMA, RETRY_AFTER, SET_COOKIE, VARY,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::assets;
use crate::backup;
use crate::db::queries::{
    self, AuthOutcome, AutosaveOutcome, HeartbeatOutcome, LockTheoryOutcome, ResumeOutcome,
    SessionInternal, SubmitOutcome,
};
use crate::error::AppError;
use crate::models::{
    sanitize_filename_segment, ClientEvent, NetworkMode, RuntimePackId, SessionStatus,
    StudentAnswer,
};
use crate::runtimes;
use crate::seb::{self, SebBuildOptions};
use crate::server::{ExamAssets, ServerState};

#[derive(Debug, Deserialize)]
pub struct AuthRequest {
    pub student_id: String,
    pub pin_code: String,
}

#[derive(Debug, Deserialize)]
pub struct AnswersPayloadRequest {
    #[serde(default)]
    pub answers: HashMap<String, StudentAnswer>,
    #[serde(default)]
    pub client_events: Vec<ClientEvent>,
}

#[derive(Debug, Default, Deserialize)]
pub struct HeartbeatRequest {
    #[serde(default)]
    pub client_events: Vec<ClientEvent>,
}

#[derive(Debug, Serialize)]
struct ApiErrorBody {
    code: String,
    message: String,
}

fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let mut resp = (
        status,
        Json(ApiErrorBody {
            code: code.to_string(),
            message: message.into(),
        }),
    )
        .into_response();
    apply_api_security_headers(resp.headers_mut());
    resp
}

fn apply_api_security_headers(headers: &mut HeaderMap) {
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
}

fn apply_transport_security_if_tunnel(headers: &mut HeaderMap, mode: &NetworkMode) {
    if *mode == NetworkMode::Tunnel {
        headers.insert(
            HeaderName::from_static("strict-transport-security"),
            HeaderValue::from_static("max-age=31536000"),
        );
    }
}

fn api_internal_error(context: &str, err: &AppError) -> Response {
    eprintln!("SafeGrade exam server error ({context}): {err}");
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "INTERNAL_ERROR",
        "Errore interno temporaneo del server. Riprova o avvisa il docente.",
    )
}

fn api_payload_error(context: &str, err: &AppError) -> Response {
    match err {
        AppError::Validation(msg) => api_error(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", msg),
        _ => api_internal_error(context, err),
    }
}

fn apply_cross_origin_isolation_headers(headers: &mut HeaderMap) {
    headers.insert(
        HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-embedder-policy"),
        HeaderValue::from_static("credentialless"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
}

fn apply_exam_html_security_headers(headers: &mut HeaderMap) {
    apply_api_security_headers(headers);
    apply_cross_origin_isolation_headers(headers);
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; worker-src 'self'; frame-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none';",
        ),
    );
}

pub struct OptionalConnectInfo(pub Option<SocketAddr>);

impl<S> FromRequestParts<S> for OptionalConnectInfo
where
    S: Send + Sync,
{
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let addr = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0);
        Ok(Self(addr))
    }
}

fn extract_client_ip(
    headers: &HeaderMap,
    connect_info: Option<SocketAddr>,
    mode: &NetworkMode,
    tunnel_provider: &str,
) -> String {
    if *mode == NetworkMode::Tunnel {
        // Trust `CF-Connecting-IP` strictly when Cloudflare is the active tunnel provider;
        // on Tunnelmole or localhost.run a malicious client could forge this header (`S1`).
        if tunnel_provider.trim().eq_ignore_ascii_case("cloudflare") {
            if let Some(val) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        // Backup tunnel providers (Tunnelmole, localhost.run) forward over local loopback and
        // append the real peer IP on the right of `X-Forwarded-For` (`I31`).
        if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            for part in xff.rsplit(',') {
                let cand = part.trim();
                if let Ok(ip) = cand.parse::<std::net::IpAddr>() {
                    if !ip.is_loopback() && !ip.is_unspecified() {
                        return ip.to_string();
                    }
                }
            }
        }
    }
    connect_info
        .map(|addr| addr.ip().to_string())
        .unwrap_or_else(|| "local".to_string())
}

fn canonical_origin_from_access_url(access_url: &str) -> Option<String> {
    let (scheme, rest) = access_url.trim().split_once("://")?;
    let authority = rest.split(&['/', '?', '#'][..]).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    Some(format!("{}://{authority}", scheme.to_ascii_lowercase()))
}

fn verify_seb_request(session: &SessionInternal, headers: &HeaderMap, uri: &OriginalUri) -> bool {
    if !session.record.require_seb_header {
        return true;
    }
    let Some(header_val) = headers
        .get("x-safeexambrowser-configkeyhash")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some(origin) = canonical_origin_from_access_url(&session.record.access_url) else {
        return false;
    };
    let path_and_query = uri
        .0
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| uri.0.path());
    let canonical_url = format!("{origin}{path_and_query}");
    seb::verify_config_key_header(&canonical_url, &session.record.seb_config_key, header_val)
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let auth = headers.get("authorization")?.to_str().ok()?.trim();
    let token = auth.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

fn extract_student_cookie_token(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some(tok) = trimmed.strip_prefix("sg_student_tok=") {
                let clean = tok.trim();
                if !clean.is_empty() {
                    return Some(clean.to_string());
                }
            }
        }
    }
    None
}

fn build_student_auth_cookie(
    session_token: &str,
    auth_token: &str,
    mode: &NetworkMode,
    clear: bool,
) -> Option<HeaderValue> {
    if !session_token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    if !clear
        && !auth_token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let secure_attr = if *mode == NetworkMode::Tunnel {
        "; Secure"
    } else {
        ""
    };
    let raw = if clear {
        format!(
            "sg_student_tok=; HttpOnly; SameSite=Strict; Path=/exam/{session_token}; Max-Age=0{secure_attr}"
        )
    } else {
        format!(
            "sg_student_tok={auth_token}; HttpOnly; SameSite=Strict; Path=/exam/{session_token}{secure_attr}"
        )
    };
    HeaderValue::from_str(&raw).ok()
}

async fn load_live_session(
    state: &ServerState,
    session_token: &str,
) -> Result<SessionInternal, Response> {
    let token = session_token.to_string();
    let res = state
        .db
        .call(move |conn| queries::get_session_internal_by_token(conn, &token))
        .await;

    match res {
        Ok(Some(sess)) if sess.record.status == SessionStatus::Live => Ok(sess),
        Ok(Some(_)) => Err(api_error(
            StatusCode::FORBIDDEN,
            "SESSION_CLOSED",
            "La sessione di verifica è stata chiusa dal docente.",
        )),
        Ok(None) => Err(api_error(
            StatusCode::NOT_FOUND,
            "SESSION_NOT_FOUND",
            "Sessione non trovata.",
        )),
        Err(err) => Err(api_internal_error("load_live_session", &err)),
    }
}

fn html_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

async fn record_last_seen(state: &ServerState, submission_id: &str) -> bool {
    let mut map = state.last_seen.write().await;
    let now = Utc::now();
    let was_stale_or_absent = match map.get(submission_id) {
        None => true,
        Some(prev) => (now - *prev).num_seconds() > 20,
    };
    map.insert(submission_id.to_string(), now);
    was_stale_or_absent
}

async fn clear_last_seen(state: &ServerState, submission_id: &str) {
    let mut map = state.last_seen.write().await;
    map.remove(submission_id);
}

fn build_seb_launch_url(access_url: &str, session_token: &str) -> Option<String> {
    let (scheme, rest) = access_url.trim().split_once("://")?;
    let authority = rest.split(&['/', '?', '#'][..]).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let seb_scheme = if scheme.eq_ignore_ascii_case("https") {
        "sebs"
    } else {
        "seb"
    };
    Some(format!("{seb_scheme}://{authority}/exam/{session_token}/start.seb"))
}

fn apply_join_page_security_headers(headers: &mut HeaderMap, mode: &NetworkMode) {
    apply_api_security_headers(headers);
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none';",
        ),
    );
    apply_transport_security_if_tunnel(headers, mode);
}

async fn load_session_for_join(
    state: &ServerState,
    session_token: &str,
) -> Result<(SessionInternal, bool), Response> {
    let token = session_token.to_string();
    let res = state
        .db
        .call(move |conn| {
            let Some(sess) = queries::get_session_internal_by_token(conn, &token)? else {
                return Ok(None);
            };
            let max_end = queries::session_max_effective_ends_at(
                conn,
                &sess.record.id,
                &sess.record.ends_at,
            )?;
            let is_open = sess.record.status == SessionStatus::Live && Utc::now() <= max_end;
            Ok(Some((sess, is_open)))
        })
        .await;

    match res {
        Ok(Some(pair)) => Ok(pair),
        Ok(None) => Err(api_error(
            StatusCode::NOT_FOUND,
            "SESSION_NOT_FOUND",
            "Sessione non trovata.",
        )),
        Err(err) => Err(api_internal_error("load_session_for_join", &err)),
    }
}

/// Public rate-limited landing page (`/exam/{token}/join`) that launches Safe Exam Browser
/// directly via `sebs://` (no `.seb` file saved on student PC) and returns `410 Gone` once expired.
pub async fn serve_join_page(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
) -> Response {
    let (session, is_open) = match load_session_for_join(&state, &session_token).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo.",
        );
    }

    let safe_title = html_escape(&session.record.exam_title_snapshot);
    let safe_class = html_escape(&session.record.class_name_snapshot);

    if !is_open {
        let html = format!(
            "<!doctype html><html lang=\"it\"><head><meta charset=\"utf-8\">\
             <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
             <title>Verifica terminata · SafeGrade</title>\
             <style>body{{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#111317;color:#eef1f5;padding:1.5rem}}\
             main{{max-width:460px;width:100%;background:#181b21;border:1px solid #2b303a;border-radius:14px;padding:1.75rem}}\
             h1{{margin:0 0 .6rem;font-size:1.35rem}}p{{margin:0;color:#b2bac6;line-height:1.5}}\
             .tag{{display:inline-block;margin-bottom:.9rem;padding:.22rem .6rem;border-radius:999px;font-size:.8rem;background:#3a1d24;color:#ff9aa8;font-weight:600}}</style>\
             </head><body><main><span class=\"tag\">Sessione chiusa</span>\
             <h1>Verifica terminata</h1>\
             <p>La sessione <strong>{safe_title}</strong> ({safe_class}) è conclusa o scaduta. Il collegamento non è più accessibile.</p>\
             </main></body></html>"
        );
        let mut resp = (
            StatusCode::GONE,
            [(CONTENT_TYPE, "text/html; charset=utf-8")],
            html,
        )
            .into_response();
        apply_join_page_security_headers(resp.headers_mut(), &session.record.network_mode);
        return resp;
    }

    let launch_url = build_seb_launch_url(&session.record.access_url, &session.record.session_token)
        .unwrap_or_else(|| format!("sebs://localhost/exam/{}/start.seb", session.record.session_token));

    let html = format!(
        "<!doctype html><html lang=\"it\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <title>{safe_title} · SafeGrade</title>\
         <style>body{{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#111317;color:#eef1f5;padding:1.5rem}}\
         @media (prefers-color-scheme:light){{body{{background:#f4f5f7;color:#14171c}}main{{background:#ffffff;border-color:#d8dde6}}.muted{{color:#505a68}}}}\
         main{{max-width:480px;width:100%;background:#181b21;border:1px solid #2b303a;border-radius:14px;padding:1.75rem;box-sizing:border-box}}\
         .brand{{font-size:.82rem;letter-spacing:.06em;text-transform:uppercase;color:#d6a94f;font-weight:700;margin-bottom:.6rem}}\
         h1{{margin:0 0 .4rem;font-size:1.4rem;line-height:1.25}}.muted{{margin:0 0 1.25rem;color:#b2bac6;line-height:1.5;font-size:.95rem}}\
         .actions{{display:flex;flex-direction:column;gap:.75rem}}\
         .btn-primary{{display:block;text-align:center;text-decoration:none;background:#d6a94f;color:#111317;font-weight:700;padding:.85rem 1rem;border-radius:10px;font-size:1rem}}\
         .hint{{margin-top:1.15rem;font-size:.84rem;color:#939dad;line-height:1.45}}</style>\
         </head><body><main>\
         <div class=\"brand\">SafeGrade</div>\
         <h1>{safe_title}</h1>\
         <p class=\"muted\">Classe {safe_class} · Durata {dur} min</p>\
         <div class=\"actions\">\
           <a class=\"btn-primary\" href=\"{launch}\">Apri in Safe Exam Browser</a>\
         </div>\
         <p class=\"hint\">Clicca il pulsante per avviare direttamente Safe Exam Browser 3.x senza scaricare file sul computer. Al termine della verifica questo link si disattiverà automaticamente.</p>\
         </main></body></html>",
        dur = session.record.duration_minutes,
        launch = html_escape(&launch_url),
    );

    let mut resp = (
        StatusCode::OK,
        [(CONTENT_TYPE, "text/html; charset=utf-8")],
        html,
    )
        .into_response();
    apply_join_page_security_headers(resp.headers_mut(), &session.record.network_mode);
    resp
}

/// Serves the live `.seb` XML plist for SEB 3.x `sebs://` direct launch (`410 Gone` once expired).
pub async fn serve_start_seb(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
) -> Response {
    let (session, is_open) = match load_session_for_join(&state, &session_token).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo.",
        );
    }

    if !is_open {
        return api_error(
            StatusCode::GONE,
            "SESSION_EXPIRED",
            "La sessione è terminata o scaduta. Il file .seb non è più disponibile.",
        );
    }

    let opts = SebBuildOptions::from_kiosk_mode_str(&session.record.seb_kiosk_mode);
    let (xml, _key) = match seb::generate_seb_plist_and_key_with_options(
        &session.record.access_url,
        &session.seb_quit_password,
        opts,
    ) {
        Ok(v) => v,
        Err(err) => return api_internal_error("serve_start_seb", &err),
    };

    let dl_name = format!(
        "SafeGrade_{}.seb",
        sanitize_filename_segment(&session.record.exam_title_snapshot)
    );
    let mut resp = (
        StatusCode::OK,
        [(CONTENT_TYPE, "application/seb")],
        xml,
    )
        .into_response();
    apply_api_security_headers(resp.headers_mut());
    if let Ok(cd) = HeaderValue::from_str(&format!("inline; filename=\"{dl_name}\"")) {
        resp.headers_mut().insert(CONTENT_DISPOSITION, cd);
    }
    apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
    resp
}

pub async fn serve_exam_html(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(_) => {
            let mut resp = (
                StatusCode::NOT_FOUND,
                "Sessione non attiva o non trovata.",
            )
                .into_response();
            apply_exam_html_security_headers(resp.headers_mut());
            return resp;
        }
    };

    if !verify_seb_request(&session, &headers, &uri) {
        let mut resp = (
            StatusCode::FORBIDDEN,
            [(CONTENT_TYPE, "text/html; charset=utf-8")],
            "<!doctype html><html lang=\"it\"><meta charset=\"utf-8\"><title>Accesso SEB richiesto</title><body style=\"font-family:sans-serif;padding:2rem\"><h1>Accesso consentito solo da Safe Exam Browser</h1><p>Apri il file <code>.seb</code> ufficiale della sessione fornito dal docente.</p></body></html>",
        )
            .into_response();
        apply_exam_html_security_headers(resp.headers_mut());
        return resp;
    }

    let Some(file) = ExamAssets::get("exam.html") else {
        return (StatusCode::NOT_FOUND, "exam.html mancante nel bundle").into_response();
    };

    let mut resp = (
        StatusCode::OK,
        [(CONTENT_TYPE, "text/html; charset=utf-8")],
        file.data.into_owned(),
    )
        .into_response();
    apply_exam_html_security_headers(resp.headers_mut());
    apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
    resp
}

/// Dedicated opaque-origin sandbox preview host page served with its own CSP (`I20`)
/// so student HTML/CSS/JS and PHP form previews run inline scripts WITHOUT weakening
/// the parent `exam.html` (`script-src 'self'`) or Tauri WebView CSP.
pub const PREVIEW_HOST_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';";

pub const PREVIEW_HOST_HTML: &str = r#"<!doctype html><html lang="it"><head><meta charset="utf-8"><script>(function(){
var rendered=false;
window.addEventListener("message",function(ev){
  if(rendered||ev.source!==window.parent)return;
  var d=ev.data;
  if(!d||d.sgRender!==true||typeof d.html!=="string"||typeof d.runId!=="string")return;
  if(!/^[a-f0-9]{32}$/.test(d.runId))return;
  rendered=true;
  document.open();
  document.write(d.html);
  document.close();
});
})();</script></head><body></body></html>"#;

pub async fn serve_exam_asset(Path(file): Path<String>) -> Response {
    let clean = file.trim_start_matches('/');
    if clean.is_empty() || clean.contains("..") || clean.ends_with(".map") {
        return StatusCode::NOT_FOUND.into_response();
    }
    if clean == "preview-host.html" {
        let mut resp = (
            StatusCode::OK,
            [(CONTENT_TYPE, "text/html; charset=utf-8")],
            PREVIEW_HOST_HTML,
        )
            .into_response();
        resp.headers_mut().insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static(PREVIEW_HOST_CSP),
        );
        resp.headers_mut().insert(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );
        resp.headers_mut().insert(
            CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
        apply_cross_origin_isolation_headers(resp.headers_mut());
        return resp;
    }
    let Some(asset) = ExamAssets::get(clean) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let mime = if clean.ends_with(".mjs") {
        "application/javascript; charset=utf-8".to_string()
    } else {
        mime_guess::from_path(clean)
            .first_or_octet_stream()
            .to_string()
    };
    let mut resp = (StatusCode::OK, asset.data.into_owned()).into_response();
    if let Ok(ct) = HeaderValue::from_str(&mime) {
        resp.headers_mut().insert(CONTENT_TYPE, ct);
    }
    resp.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600"),
    );
    resp.headers_mut().insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    apply_cross_origin_isolation_headers(resp.headers_mut());
    if clean.starts_with("workers/") && (clean.ends_with(".js") || clean.ends_with(".mjs")) {
        // Hermetic Worker CSP (`I20`): permits WebAssembly instantiation while physically
        // blocking all outbound network calls (`connect-src 'none'`) from student code.
        resp.headers_mut().insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static(
                "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none';",
            ),
        );
    }
    resp
}

/// Serves validated raster images belonging to a live session (`I28`), gated by
/// SEB ConfigKeyHash, IP rate limiting, and authenticated student Bearer token or HttpOnly cookie.
pub async fn serve_session_asset(
    State(state): State<ServerState>,
    Path((session_token, asset_id)): Path<(String, String)>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo.",
        );
    }

    let Some(token) = extract_bearer_token(&headers).or_else(|| extract_student_cookie_token(&headers)) else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "MISSING_TOKEN",
            "Sessione non autenticata.",
        );
    };

    let sess_id = session.record.id.clone();
    let aid = asset_id.trim().to_string();
    let lookup = state
        .db
        .call(move |conn| {
            let Some(_sub_id) = queries::find_submission_by_bearer(conn, &sess_id, &token)? else {
                return Ok(None);
            };
            let asset_opt = assets::read_session_asset_raw(conn, &sess_id, &aid)?;
            Ok(Some(asset_opt))
        })
        .await;

    match lookup {
        Ok(None) => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Token studente non valido o revocato.",
        ),
        Ok(Some(None)) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Immagine non trovata."),
        Ok(Some(Some((mime, bytes)))) => {
            if !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "FORBIDDEN_ASSET_TYPE",
                    "Tipo file immagine non consentito.",
                );
            }
            let mut resp = (StatusCode::OK, bytes).into_response();
            if let Ok(ct) = HeaderValue::from_str(&mime) {
                resp.headers_mut().insert(CONTENT_TYPE, ct);
            }
            resp.headers_mut().insert(
                HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            );
            resp.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=3600"),
            );
            resp.headers_mut().insert(
                HeaderName::from_static("cross-origin-resource-policy"),
                HeaderValue::from_static("same-origin"),
            );
            resp.headers_mut().insert(
                HeaderName::from_static("referrer-policy"),
                HeaderValue::from_static("no-referrer"),
            );
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            resp
        }
        Err(err) => api_internal_error("serve_session_asset", &err),
    }
}

fn accepts_brotli(headers: &HeaderMap) -> bool {
    headers
        .get(ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|enc| {
            enc.split(',')
                .any(|part| part.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("br"))
        })
}

/// Serves pre-compressed WASM runtime assets gated by live session, SEB ConfigKeyHash,
/// session `allowed_run_languages`, closed manifest allowlist, and heavy-download semaphore (`I21`, `I22`).
pub async fn serve_runtime_asset(
    State(state): State<ServerState>,
    Path((session_token, pack_raw, file)): Path<(String, String, String)>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo.",
        );
    }

    let Some(pack_id) = RuntimePackId::from_str(pack_raw.trim()) else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Pacchetto non trovato.");
    };

    let pack_allowed = pack_id
        .languages()
        .iter()
        .any(|lang| session.record.allowed_run_languages.contains(lang));
    if !pack_allowed {
        return api_error(
            StatusCode::FORBIDDEN,
            "CODE_RUN_DISABLED",
            "L’esecuzione codice per questo linguaggio non è abilitata dal docente.",
        );
    }

    let clean_file = file.trim_start_matches('/').to_string();
    if runtimes::lookup_allowed_asset(pack_id, &clean_file).is_none() {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Risorsa runtime non trovata.");
    }

    let is_heavy_pack = matches!(
        pack_id,
        RuntimePackId::Php
            | RuntimePackId::Python
            | RuntimePackId::Java
            | RuntimePackId::Clang
            | RuntimePackId::CPosix
    );
    let _permit = if is_heavy_pack {
        match tokio::time::timeout(
            std::time::Duration::from_secs(25),
            state.heavy_runtime_semaphore.clone().acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => Some(permit),
            _ => {
                let mut resp = api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "DOWNLOAD_QUEUE_BUSY",
                    "Download compilatore in coda: riprova tra pochi secondi.",
                );
                resp.headers_mut()
                    .insert(RETRY_AFTER, HeaderValue::from_static("3"));
                return resp;
            }
        }
    } else {
        None
    };

    let dirs = state.runtime_dirs.clone();
    let want_br = accepts_brotli(&headers);
    let loaded = tokio::task::spawn_blocking(move || {
        let opened = runtimes::open_verified_runtime_asset(&dirs, pack_id, &clean_file)?;
        if want_br {
            Ok::<_, AppError>((opened.br_bytes, opened.content_type, true))
        } else {
            let plain = runtimes::decompress_brotli_bounded(&opened.br_bytes)?;
            Ok((plain, opened.content_type, false))
        }
    })
    .await;

    let (body_bytes, content_type, is_br) = match loaded {
        Ok(Ok(v)) => v,
        Ok(Err(AppError::NotFound(msg))) => {
            return api_error(StatusCode::NOT_FOUND, "RUNTIME_MISSING", msg);
        }
        Ok(Err(err)) => return api_internal_error("serve_runtime_asset", &err),
        Err(err) => {
            return api_internal_error(
                "serve_runtime_asset",
                &AppError::Internal(format!("Task lettura runtime interrotto: {err}")),
            )
        }
    };

    let mut resp = (StatusCode::OK, body_bytes).into_response();
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    if is_br {
        resp.headers_mut()
            .insert(CONTENT_ENCODING, HeaderValue::from_static("br"));
    }
    resp.headers_mut()
        .insert(VARY, HeaderValue::from_static("Accept-Encoding"));
    resp.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=86400, immutable"),
    );
    resp.headers_mut().insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    apply_cross_origin_isolation_headers(resp.headers_mut());
    apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
    resp
}

pub async fn health(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
) -> Response {
    match load_live_session(&state, &session_token).await {
        Ok(_) => {
            let mut resp = (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response();
            apply_api_security_headers(resp.headers_mut());
            resp
        }
        Err(err_resp) => err_resp,
    }
}

pub async fn info(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo e riprova.",
        );
    }

    let sess_clone = session.clone();
    match state
        .db
        .call(move |conn| queries::get_exam_public_info(conn, &sess_clone))
        .await
    {
        Ok(payload) => {
            let mut resp = (StatusCode::OK, Json(payload)).into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            resp
        }
        Err(err) => api_internal_error("info", &err),
    }
}

pub async fn auth(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
    Json(body): Json<AuthRequest>,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat)
        || state.rate_limiter.is_ip_auth_locked_for_mode(&ip, is_tunnel_nat)
    {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppi tentativi dalla tua postazione. Attendi 60 secondi.",
        );
    }

    let student_id = body.student_id.trim().to_string();
    if let Some(remaining_secs) = state
        .rate_limiter
        .pin_lockout_remaining_secs(&session.record.id, &student_id)
    {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "PIN_LOCKOUT",
            format!(
                "PIN bloccato temporaneamente per troppi errori. Attendi {remaining_secs} secondi o chiedi al docente."
            ),
        );
    }

    let pin_code = body.pin_code;
    let sess_clone = session.clone();
    let stu_clone = student_id.clone();

    let outcome = match state
        .db
        .call(move |conn| queries::authenticate_student(conn, &sess_clone, &stu_clone, &pin_code))
        .await
    {
        Ok(o) => o,
        Err(err) => return api_internal_error("auth", &err),
    };

    match outcome {
        AuthOutcome::InvalidCredentials => {
            let locked_now = state
                .rate_limiter
                .record_auth_failure(&session.record.id, &student_id, &ip);
            if locked_now {
                (state.on_session_updated)(session.record.id.clone());
                return api_error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "PIN_LOCKOUT",
                    "Troppi errori consecutivi sul PIN. Attendi 60 secondi.",
                );
            }
            api_error(
                StatusCode::UNAUTHORIZED,
                "INVALID_PIN",
                "PIN non corretto o studente non iscritto.",
            )
        }
        AuthOutcome::AlreadySubmitted {
            submitted_at,
            receipt_id,
        } => {
            let mut resp = (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "code": "ALREADY_SUBMITTED",
                    "message": "Verifica già consegnata.",
                    "submitted_at": submitted_at,
                    "receipt_id": receipt_id,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            resp
        }
        AuthOutcome::SessionExpired => api_error(
            StatusCode::FORBIDDEN,
            "SESSION_EXPIRED",
            "Il tempo della verifica è scaduto. Non è più possibile accedere.",
        ),
        AuthOutcome::ReauthRequired => {
            (state.on_session_updated)(session.record.id.clone());
            api_error(
                StatusCode::LOCKED,
                "REAUTH_REQUIRED",
                "Prova già aperta su un altro accesso: richiesta di riammissione inviata al docente.",
            )
        }
        AuthOutcome::Authorized(payload) => {
            state
                .rate_limiter
                .clear_student_failures(&session.record.id, &student_id);
            let _ = record_last_seen(&state, &payload.submission_id).await;
            (state.on_session_updated)(session.record.id.clone());
            let cookie_val = build_student_auth_cookie(
                &session_token,
                &payload.auth_token,
                &session.record.network_mode,
                false,
            );
            let mut resp = (StatusCode::OK, Json(payload)).into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            if let Some(cookie) = cookie_val {
                resp.headers_mut().append(SET_COOKIE, cookie);
            }
            resp
        }
    }
}

pub async fn resume(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Attendi qualche secondo.",
        );
    }

    let Some(bearer) = extract_bearer_token(&headers) else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "MISSING_TOKEN",
            "Sessione non autenticata.",
        );
    };

    let sess_clone = session.clone();
    match state
        .db
        .call(move |conn| queries::resume_student(conn, &sess_clone, &bearer))
        .await
    {
        Ok(ResumeOutcome::Authorized(payload)) => {
            let _ = record_last_seen(&state, &payload.submission_id).await;
            (state.on_session_updated)(session.record.id.clone());
            let cookie_val = build_student_auth_cookie(
                &session_token,
                &payload.auth_token,
                &session.record.network_mode,
                false,
            );
            let mut resp = (StatusCode::OK, Json(payload)).into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            if let Some(cookie) = cookie_val {
                resp.headers_mut().append(SET_COOKIE, cookie);
            }
            resp
        }
        Ok(ResumeOutcome::AlreadySubmitted {
            status,
            submitted_at,
            receipt_id,
        }) => {
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "already_submitted": true,
                    "status": status,
                    "submitted_at": submitted_at,
                    "receipt_id": receipt_id,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            if let Some(cookie) = build_student_auth_cookie(
                &session_token,
                "",
                &session.record.network_mode,
                true,
            ) {
                resp.headers_mut().append(SET_COOKIE, cookie);
            }
            resp
        }
        Ok(ResumeOutcome::Unauthorized) => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Sessione scaduta o revocata. Effettua nuovamente l’accesso.",
        ),
        Err(err) => api_internal_error("resume", &err),
    }
}

pub async fn heartbeat(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
    Json(body): Json<HeartbeatRequest>,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Riprova tra poco.",
        );
    }

    let Some(bearer) = extract_bearer_token(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "MISSING_TOKEN", "Token mancante.");
    };

    let has_events = !body.client_events.is_empty();
    let sess_clone = session.clone();
    match state
        .db
        .call(move |conn| queries::heartbeat_student(conn, &sess_clone, &bearer, body.client_events))
        .await
    {
        Ok(HeartbeatOutcome::Alive {
            submission_id,
            server_now,
            effective_ends_at,
            remaining_seconds,
            extra_minutes,
            auto_submit_required,
            allowed_run_languages,
        }) => {
            let transitioned_online = record_last_seen(&state, &submission_id).await;
            if has_events || transitioned_online {
                (state.on_session_updated)(session.record.id.clone());
            }
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "ok": true,
                    "server_now": server_now,
                    "effective_ends_at": effective_ends_at,
                    "remaining_seconds": remaining_seconds,
                    "extra_minutes": extra_minutes,
                    "auto_submit_required": auto_submit_required,
                    "allowed_run_languages": allowed_run_languages,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            resp
        }
        Ok(HeartbeatOutcome::ConflictFinal {
            status,
            submitted_at,
            receipt_id,
        }) => {
            clear_last_seen(&state, &receipt_id).await;
            let mut resp = (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "code": "ALREADY_SUBMITTED",
                    "status": status,
                    "submitted_at": submitted_at,
                    "receipt_id": receipt_id,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            resp
        }
        Ok(HeartbeatOutcome::Unauthorized) => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Token non valido o revocato.",
        ),
        Err(err) => api_internal_error("heartbeat", &err),
    }
}

pub async fn lock_theory(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
    Json(body): Json<AnswersPayloadRequest>,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Riprova tra poco.",
        );
    }

    let Some(bearer) = extract_bearer_token(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "MISSING_TOKEN", "Token mancante.");
    };

    let sess_clone = session.clone();
    match state
        .db
        .call(move |conn| {
            queries::lock_theory_section(conn, &sess_clone, &bearer, body.answers, body.client_events)
        })
        .await
    {
        Ok(LockTheoryOutcome::Locked {
            submission_id,
            theory_locked_at,
        }) => {
            let _ = record_last_seen(&state, &submission_id).await;
            (state.on_session_updated)(session.record.id.clone());
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "ok": true,
                    "theory_locked_at": theory_locked_at,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            resp
        }
        Ok(LockTheoryOutcome::ConflictFinal {
            status,
            submitted_at,
            receipt_id,
        }) => {
            clear_last_seen(&state, &receipt_id).await;
            let mut resp = (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "code": "ALREADY_SUBMITTED",
                    "status": status,
                    "submitted_at": submitted_at,
                    "receipt_id": receipt_id,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            resp
        }
        Ok(LockTheoryOutcome::Unauthorized) => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Token non valido.",
        ),
        Err(err) => api_payload_error("lock_theory", &err),
    }
}

pub async fn autosave(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
    Json(body): Json<AnswersPayloadRequest>,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Riprova tra poco.",
        );
    }

    let Some(bearer) = extract_bearer_token(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "MISSING_TOKEN", "Token mancante.");
    };

    let sess_clone = session.clone();
    match state
        .db
        .call(move |conn| {
            queries::autosave_student(conn, &sess_clone, &bearer, body.answers, body.client_events)
        })
        .await
    {
        Ok(AutosaveOutcome::Saved {
            submission_id,
            server_now,
            effective_ends_at,
            remaining_seconds,
            auto_submit_required,
            allowed_run_languages,
        }) => {
            let _ = record_last_seen(&state, &submission_id).await;
            (state.on_session_updated)(session.record.id.clone());
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "ok": true,
                    "server_now": server_now,
                    "effective_ends_at": effective_ends_at,
                    "remaining_seconds": remaining_seconds,
                    "auto_submit_required": auto_submit_required,
                    "allowed_run_languages": allowed_run_languages,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            resp
        }
        Ok(AutosaveOutcome::ConflictFinal {
            status,
            submitted_at,
            receipt_id,
        }) => {
            let mut resp = (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "code": "ALREADY_SUBMITTED",
                    "status": status,
                    "submitted_at": submitted_at,
                    "receipt_id": receipt_id,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            resp
        }
        Ok(AutosaveOutcome::Unauthorized) => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Token non valido.",
        ),
        Err(err) => api_payload_error("autosave", &err),
    }
}

pub async fn submit(
    State(state): State<ServerState>,
    Path(session_token): Path<String>,
    OptionalConnectInfo(connect_info): OptionalConnectInfo,
    headers: HeaderMap,
    uri: OriginalUri,
    Json(body): Json<AnswersPayloadRequest>,
) -> Response {
    let session = match load_live_session(&state, &session_token).await {
        Ok(s) => s,
        Err(err) => return err,
    };

    if !verify_seb_request(&session, &headers, &uri) {
        return api_error(
            StatusCode::FORBIDDEN,
            "SEB_REQUIRED",
            "Accesso consentito solo tramite il file .seb ufficiale della sessione.",
        );
    }

    let ip = extract_client_ip(
        &headers,
        connect_info,
        &session.record.network_mode,
        &session.record.tunnel_provider,
    );
    let is_tunnel_nat = session.record.network_mode == NetworkMode::Tunnel;
    if !state.rate_limiter.check_ip_request_for_mode(&ip, is_tunnel_nat) {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Troppe richieste. Riprova tra poco.",
        );
    }

    let Some(bearer) = extract_bearer_token(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "MISSING_TOKEN", "Token mancante.");
    };

    let sess_clone = session.clone();
    let outcome = match state
        .db
        .call(move |conn| {
            queries::submit_student(conn, &sess_clone, &bearer, body.answers, body.client_events)
        })
        .await
    {
        Ok(o) => o,
        Err(err) => return api_payload_error("submit", &err),
    };

    match outcome {
        SubmitOutcome::Unauthorized => api_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Token non valido.",
        ),
        SubmitOutcome::Submitted(res) => {
            clear_last_seen(&state, &res.receipt_id).await;
            if res.newly_submitted {
                let also_docs = state
                    .db
                    .call(|conn| queries::get_settings(conn))
                    .await
                    .map(|s| s.backup_to_documents)
                    .unwrap_or(false);
                backup::write_best_effort_submission_json_with_config(
                    Some(&state.data_dir),
                    also_docs,
                    &res.session_id,
                    &res.receipt_id,
                    &res.student_last_name,
                    &res.student_first_name,
                    &res.submitted_at,
                    res.status.as_str(),
                    res.closed_points,
                    res.max_points,
                    &res.answers,
                    &res.client_events,
                );
            }
            (state.on_session_updated)(session.record.id.clone());
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "ok": true,
                    "submitted_at": res.submitted_at,
                    "receipt_id": res.receipt_id,
                    "status": res.status,
                })),
            )
                .into_response();
            apply_api_security_headers(resp.headers_mut());
            apply_transport_security_if_tunnel(resp.headers_mut(), &session.record.network_mode);
            if let Some(cookie) = build_student_auth_cookie(
                &session_token,
                "",
                &session.record.network_mode,
                true,
            ) {
                resp.headers_mut().append(SET_COOKIE, cookie);
            }
            resp
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn test_extract_client_ip_uses_cf_or_rightmost_xff_in_tunnel_mode() {
        let local_peer = Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 55555));

        // 1) CF-Connecting-IP wins over X-Forwarded-For ONLY when provider is Cloudflare.
        let mut h_cf = HeaderMap::new();
        h_cf.insert("cf-connecting-ip", HeaderValue::from_static("203.0.113.10"));
        h_cf.insert(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.1, 198.51.100.2"),
        );
        assert_eq!(
            extract_client_ip(&h_cf, local_peer, &NetworkMode::Tunnel, "cloudflare"),
            "203.0.113.10"
        );
        // Spoofed CF-Connecting-IP on Tunnelmole or localhost.run MUST be ignored (`S1`).
        assert_eq!(
            extract_client_ip(&h_cf, local_peer, &NetworkMode::Tunnel, "tunnelmole"),
            "198.51.100.2"
        );
        assert_eq!(
            extract_client_ip(&h_cf, local_peer, &NetworkMode::Tunnel, "localhost_run"),
            "198.51.100.2"
        );

        // 2) Without CF header (Tunnelmole / localhost.run), take rightmost non-loopback XFF
        //    so a client cannot spoof the leftmost entry (`I31`).
        let mut h_xff = HeaderMap::new();
        h_xff.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.2.3.4, 198.51.100.42, 127.0.0.1"),
        );
        assert_eq!(
            extract_client_ip(&h_xff, local_peer, &NetworkMode::Tunnel, "tunnelmole"),
            "198.51.100.42"
        );

        // 3) In LAN / Localhost mode, ignore spoofed proxy headers completely.
        let lan_peer = Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)), 44444));
        assert_eq!(
            extract_client_ip(&h_cf, lan_peer, &NetworkMode::Lan, ""),
            "192.168.1.50"
        );
        assert_eq!(
            extract_client_ip(&h_xff, lan_peer, &NetworkMode::Localhost, ""),
            "192.168.1.50"
        );
    }
}
