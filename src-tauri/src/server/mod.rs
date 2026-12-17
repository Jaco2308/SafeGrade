pub mod rate_limit;
pub mod routes;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post};
use axum::Router;
use chrono::{DateTime, Utc};
use rust_embed::RustEmbed;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, RwLock, Semaphore};
use tokio::task::JoinHandle;
use tower_http::compression::CompressionLayer;

use crate::db::{queries, Database};
use crate::error::AppError;
use crate::models::SubmissionStatus;
use crate::runtimes::RuntimeDirs;
use rate_limit::RateLimiter;

pub const MAX_HTTP_BODY_BYTES: usize = 512 * 1024;
pub const MAX_CONCURRENT_HEAVY_RUNTIME_DOWNLOADS: usize = 4;
pub const SESSION_EXPIRY_GRACE_SECONDS: i64 = 60;

#[derive(RustEmbed)]
#[folder = "../dist/exam"]
pub struct ExamAssets;

#[derive(Clone)]
pub struct ServerState {
    pub db: Database,
    pub data_dir: PathBuf,
    pub rate_limiter: Arc<RateLimiter>,
    pub runtime_dirs: RuntimeDirs,
    pub heavy_runtime_semaphore: Arc<Semaphore>,
    pub last_seen: Arc<RwLock<HashMap<String, DateTime<Utc>>>>,
    pub on_session_updated: Arc<dyn Fn(String) + Send + Sync>,
    pub on_auto_expire: Option<Arc<dyn Fn(String) + Send + Sync>>,
}

/// Builds the student-only Axum router. Zero `/admin` endpoints are ever mounted.
pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/exam/{session_token}", get(routes::serve_exam_html))
        .route("/exam/{session_token}/", get(routes::serve_exam_html))
        .route("/exam/{session_token}/join", get(routes::serve_join_page))
        .route(
            "/exam/{session_token}/start.seb",
            get(routes::serve_start_seb),
        )
        .route(
            "/exam/{session_token}/assets/{asset_id}",
            get(routes::serve_session_asset),
        )
        .route(
            "/exam/{session_token}/runtimes/{pack}/{*file}",
            get(routes::serve_runtime_asset),
        )
        .route("/exam-assets/{*file}", get(routes::serve_exam_asset))
        .route("/api/exam/{session_token}/health", get(routes::health))
        .route("/api/exam/{session_token}/info", get(routes::info))
        .route("/api/exam/{session_token}/auth", post(routes::auth))
        .route("/api/exam/{session_token}/resume", get(routes::resume))
        .route("/api/exam/{session_token}/heartbeat", post(routes::heartbeat))
        .route(
            "/api/exam/{session_token}/lock-theory",
            post(routes::lock_theory),
        )
        .route("/api/exam/{session_token}/autosave", post(routes::autosave))
        .route("/api/exam/{session_token}/submit", post(routes::submit))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
        .layer(CompressionLayer::new())
        .with_state(state)
}

pub async fn start_exam_server(
    bind_addr: SocketAddr,
    session_id: String,
    state: ServerState,
) -> Result<(SocketAddr, oneshot::Sender<()>, JoinHandle<()>), AppError> {
    let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
        AppError::Internal(format!(
            "Impossibile aprire la porta {} ({e}). Cambia porta nelle Impostazioni.",
            bind_addr.port()
        ))
    })?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| AppError::Internal(format!("Errore socket locale: {e}")))?;

    let watcher_state = state.clone();
    let app = build_router(state).into_make_service_with_connect_info::<SocketAddr>();
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let cancel_watcher = tokio_util::sync::CancellationToken::new();
    let cancel_for_watcher = cancel_watcher.clone();

    let watcher_handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(10));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut prev_buckets: HashMap<String, &'static str> = HashMap::new();

        loop {
            tokio::select! {
                _ = cancel_for_watcher.cancelled() => break,
                _ = interval.tick() => {}
            }

            // 1. Check heartbeat connection bucket transitions for in_progress students.
            let seen_snapshot = watcher_state.last_seen.read().await.clone();
            let sid_for_hb = session_id.clone();
            let hb_check = watcher_state
                .db
                .call(move |conn| {
                    let subs = queries::list_session_submissions(conn, &sid_for_hb)?;
                    let now_dt = Utc::now();
                    let mut next_buckets = HashMap::new();
                    for sub in subs {
                        if sub.status == SubmissionStatus::InProgress {
                            let seen_dt = seen_snapshot
                                .get(&sub.id)
                                .copied()
                                .or_else(|| {
                                    sub.last_saved_at
                                        .as_deref()
                                        .or(sub.started_at.as_deref())
                                        .and_then(|ts| DateTime::parse_from_rfc3339(ts).ok())
                                        .map(|d| d.with_timezone(&Utc))
                                });
                            let bucket = match seen_dt {
                                Some(dt) => {
                                    let secs = (now_dt - dt).num_seconds().max(0);
                                    queries::connection_bucket_from_elapsed(secs)
                                }
                                None => "offline",
                            };
                            next_buckets.insert(sub.id, bucket);
                        }
                    }
                    Ok(next_buckets)
                })
                .await;

            if let Ok(next_buckets) = hb_check {
                if next_buckets != prev_buckets {
                    prev_buckets = next_buckets;
                    (watcher_state.on_session_updated)(session_id.clone());
                }
            }

            // 2. Check automatic expiry (+60s grace respecting individual extra_minutes).
            let sid_for_exp = session_id.clone();
            let expired = watcher_state
                .db
                .call(move |conn| {
                    queries::check_and_expire_session(
                        conn,
                        &sid_for_exp,
                        SESSION_EXPIRY_GRACE_SECONDS,
                    )
                })
                .await;

            if matches!(expired, Ok(true)) {
                (watcher_state.on_session_updated)(session_id.clone());
                if let Some(cb) = &watcher_state.on_auto_expire {
                    cb(session_id.clone());
                }
                break;
            }
        }
    });

    let handle = tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
            cancel_watcher.cancel();
        });
        if let Err(err) = server.await {
            eprintln!("Exam server stopped with error: {err}");
        }
        watcher_handle.abort();
    });

    Ok((local_addr, shutdown_tx, handle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use crate::db::{queries, Database};
    use crate::models::{
        ExamGradingGrid, NetworkMode, QuestionType, SaveExamInput, SaveQuestionInput,
        StartSessionInput, StudentAnswer, SubmissionStatus,
    };
    use crate::seb::{build_seb_dict, compute_seb_config_key, expected_config_key_hash};

    struct TestCtx {
        app: Router,
        db: Database,
        _runtime_tmp: tempfile::TempDir,
        runtime_dirs: RuntimeDirs,
        session_id: String,
        session_token: String,
        seb_key: String,
        students: Vec<(String, String)>, // (student_id, pin)
        q_closed_id: String,
        q_open_id: String,
    }

    fn setup_server_ctx(require_seb_header: bool, student_count: usize) -> TestCtx {
        let db = Database::open_in_memory().unwrap();
        let mut conn = db.lock_conn_sync();
        let cls = queries::create_class(&conn, "5AI", "2026").unwrap();
        let mut students = Vec::with_capacity(student_count);
        for i in 0..student_count {
            let s = queries::create_student(&conn, &cls.id, &format!("Cognome{i:02}"), "Nome")
                .unwrap();
            students.push((s.id, s.pin_code));
        }

        let exam = queries::save_exam_with_questions(
            &mut conn,
            SaveExamInput {
                id: None,
                title: "Esame Axum".into(),
                subject: "Informatica".into(),
                duration_minutes: 60,
                pass_threshold_pct: 60.0,
                grade_rounding: 0.25,
                shuffle_questions: false,
                shuffle_options: false,
                lock_sections: false,
                render_prompt_code_as_image: false,
                grading_grid: ExamGradingGrid::default(),
                questions: vec![
                    SaveQuestionInput {
                        id: None,
                        q_type: QuestionType::Closed,
                        prompt_md: "Capitale Italia?".into(),
                        options: vec!["Milano".into(), "Roma".into()],
                        correct_option_indices: vec![1],
                        code_language: None,
                        starter_code: None,
                        allow_code_run: false,
                        code_setup_script: String::new(),
                        sample_stdin: String::new(),
                        max_points: 2.0,
                        rubric: String::new(),
                        rubric_criteria: vec![],
                        reference_solution: "SEGRETO_SOLUZIONE".into(),
                        variant_group_id: String::new(),
                        variant_label: String::new(),
                    },
                    SaveQuestionInput {
                        id: None,
                        q_type: QuestionType::Open,
                        prompt_md: "Spiega HTTP".into(),
                        options: vec![],
                        correct_option_indices: vec![],
                        code_language: None,
                        starter_code: None,
                        allow_code_run: false,
                        code_setup_script: String::new(),
                        sample_stdin: String::new(),
                        max_points: 4.0,
                        rubric: "CRITERIO_SEGRETO".into(),
                        rubric_criteria: vec![],
                        reference_solution: "SOLUZIONE_APERTA".into(),
                        variant_group_id: String::new(),
                        variant_label: String::new(),
                    },
                ],
            },
        )
        .unwrap();

        let sess = queries::create_session_with_submissions(
            &mut conn,
            &StartSessionInput {
                exam_id: exam.id.clone(),
                class_id: cls.id.clone(),
                network_mode: NetworkMode::Tunnel,
                tunnel_provider: Some("cloudflare".to_string()),
                lan_ip: None,
                seb_quit_password: "quit-password".into(),
                require_seb_header,
                allow_auto_reauth: false,
                allowed_run_languages: Vec::new(),
                auto_close_on_expiry: true,
                seb_kiosk_mode: "create_new_desktop".to_string(),
            },
        )
        .unwrap();

        let access_url = format!("https://exam-test.trycloudflare.com/exam/{}", sess.session_token);
        let dict = build_seb_dict(&access_url, "quit-password").unwrap();
        let seb_key = compute_seb_config_key(&dict);
        queries::update_session_network_and_seb(
            &conn,
            &sess.id,
            &access_url,
            &seb_key,
            "cloudflare",
        )
        .unwrap();
        drop(conn);

        let runtime_tmp = tempfile::tempdir().unwrap();
        let runtime_dirs = RuntimeDirs::new(runtime_tmp.path(), None);
        let state = ServerState {
            db: db.clone(),
            data_dir: runtime_tmp.path().to_path_buf(),
            rate_limiter: Arc::new(RateLimiter::new()),
            runtime_dirs: runtime_dirs.clone(),
            heavy_runtime_semaphore: Arc::new(Semaphore::new(
                MAX_CONCURRENT_HEAVY_RUNTIME_DOWNLOADS,
            )),
            last_seen: Arc::new(RwLock::new(HashMap::new())),
            on_session_updated: Arc::new(|_| {}),
            on_auto_expire: None,
        };
        let app = build_router(state);

        TestCtx {
            app,
            db,
            _runtime_tmp: runtime_tmp,
            runtime_dirs,
            session_id: sess.id,
            session_token: sess.session_token,
            seb_key,
            students,
            q_closed_id: exam.questions[0].id.clone(),
            q_open_id: exam.questions[1].id.clone(),
        }
    }

    async fn read_body_str(resp: axum::response::Response) -> String {
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn test_no_admin_routes_and_security_headers() {
        let ctx = setup_server_ctx(false, 1);

        for admin_path in ["/admin", "/admin/classes", "/api/admin/exams", "/api/settings"] {
            let resp = ctx
                .app
                .clone()
                .oneshot(Request::get(admin_path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "path {admin_path}");
        }

        let html_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(html_resp.status(), StatusCode::OK);
        let csp = html_resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(csp.contains("script-src 'self'"));
        assert!(!csp.contains("unsafe-eval"));
        assert!(csp.contains("worker-src 'self'"));
        assert!(csp.contains("frame-src 'self'"));
        assert_eq!(
            html_resp
                .headers()
                .get("x-content-type-options")
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff"
        );
        assert_eq!(
            html_resp
                .headers()
                .get("x-frame-options")
                .unwrap()
                .to_str()
                .unwrap(),
            "DENY"
        );
        assert_eq!(
            html_resp
                .headers()
                .get("strict-transport-security")
                .unwrap()
                .to_str()
                .unwrap(),
            "max-age=31536000"
        );
    }

    #[tokio::test]
    async fn test_seb_config_key_uses_canonical_access_url_ignoring_host_header() {
        let ctx = setup_server_ctx(true, 1);
        let path = format!("/api/exam/{}/info", ctx.session_token);

        // /health must stay reachable without SEB header
        let health_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/api/exam/{}/health", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);

        // Missing header -> 403
        let denied = ctx
            .app
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);

        // Hash computed with attacker Host header instead of canonical access_url -> 403
        let attacker_hash =
            expected_config_key_hash(&format!("https://evil.com{path}"), &ctx.seb_key);
        let spoofed = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("host", "evil.com")
                    .header("x-safeexambrowser-configkeyhash", attacker_hash)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(spoofed.status(), StatusCode::FORBIDDEN);

        // Hash computed against canonical access_url -> 200 even if Host header differs
        let canonical_hash = expected_config_key_hash(
            &format!("https://exam-test.trycloudflare.com{path}"),
            &ctx.seb_key,
        );
        let allowed = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("host", "127.0.0.1:3847")
                    .header("x-safeexambrowser-configkeyhash", canonical_hash)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(allowed.status(), StatusCode::OK);
        assert_eq!(
            allowed
                .headers()
                .get("cache-control")
                .unwrap()
                .to_str()
                .unwrap(),
            "no-store"
        );
        let body = read_body_str(allowed).await;
        // Must not leak PIN or solutions or rubric
        assert!(!body.contains(&ctx.students[0].1));
        assert!(!body.contains("SEGRETO_SOLUZIONE"));
        assert!(!body.contains("CRITERIO_SEGRETO"));
    }

    #[tokio::test]
    async fn test_auth_pin_rate_limit_reauth_resume_autosave_body_cap_and_submit() {
        let ctx = setup_server_ctx(false, 1);
        let (student_id, pin) = &ctx.students[0];
        let auth_url = format!("/api/exam/{}/auth", ctx.session_token);

        // 5 wrong PIN attempts -> 401 then 429 on 5th+
        for attempt in 0..6 {
            let resp = ctx
                .app
                .clone()
                .oneshot(
                    Request::post(&auth_url)
                        .header("content-type", "application/json")
                        .header("cf-connecting-ip", "203.0.113.5")
                        .body(Body::from(
                            serde_json::json!({
                                "student_id": student_id,
                                "pin_code": "9999"
                            })
                            .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            if attempt < 4 {
                assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
            } else {
                assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
            }
        }

        // Different IP still blocked for locked student until 60s expires
        let blocked_other_ip = ctx
            .app
            .clone()
            .oneshot(
                Request::post(&auth_url)
                    .header("content-type", "application/json")
                    .header("cf-connecting-ip", "203.0.113.99")
                    .body(Body::from(
                        serde_json::json!({
                            "student_id": student_id,
                            "pin_code": pin
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked_other_ip.status(), StatusCode::TOO_MANY_REQUESTS);

        // Fresh context without lockout for full auth -> reauth -> resume -> autosave -> submit lifecycle
        let ctx = setup_server_ctx(false, 1);
        let (student_id, pin) = &ctx.students[0];
        let auth_url = format!("/api/exam/{}/auth", ctx.session_token);

        let ok_auth = ctx
            .app
            .clone()
            .oneshot(
                Request::post(&auth_url)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "student_id": student_id,
                            "pin_code": pin
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_auth.status(), StatusCode::OK);
        let auth_body = read_body_str(ok_auth).await;
        assert!(!auth_body.contains("correct_option_indices"));
        assert!(!auth_body.contains("SEGRETO_SOLUZIONE"));
        assert!(!auth_body.contains("CRITERIO_SEGRETO"));
        let auth_json: serde_json::Value = serde_json::from_str(&auth_body).unwrap();
        let token1 = auth_json["auth_token"].as_str().unwrap().to_string();
        let sub_id = auth_json["submission_id"].as_str().unwrap().to_string();

        // /resume works with Bearer token
        let resume_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/api/exam/{}/resume", ctx.session_token))
                    .header("authorization", format!("Bearer {token1}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resume_resp.status(), StatusCode::OK);

        // Second login while in_progress -> 423 REAUTH_REQUIRED
        let reauth_blocked = ctx
            .app
            .clone()
            .oneshot(
                Request::post(&auth_url)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "student_id": student_id,
                            "pin_code": pin
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reauth_blocked.status(), StatusCode::LOCKED);

        // Teacher approves once -> login succeeds with rotated token2, old token1 rejected
        {
            let conn = ctx.db.lock_conn_sync();
            queries::approve_student_reauth(&conn, &sub_id).unwrap();
        }
        let reauth_ok = ctx
            .app
            .clone()
            .oneshot(
                Request::post(&auth_url)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "student_id": student_id,
                            "pin_code": pin
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reauth_ok.status(), StatusCode::OK);
        let auth_json2: serde_json::Value = serde_json::from_str(&read_body_str(reauth_ok).await).unwrap();
        let token2 = auth_json2["auth_token"].as_str().unwrap().to_string();
        assert_ne!(token1, token2);

        let old_token_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/autosave", ctx.session_token))
                    .header("authorization", format!("Bearer {token1}"))
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::json!({ "answers": {}, "client_events": [] }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(old_token_resp.status(), StatusCode::UNAUTHORIZED);

        // Body > 512 KB -> 413 Payload Too Large
        let big_body = "x".repeat(520 * 1024);
        let too_big = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/autosave", ctx.session_token))
                    .header("authorization", format!("Bearer {token2}"))
                    .header("content-type", "application/json")
                    .body(Body::from(big_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // Submit -> auto-grades closed question to 2.0; subsequent autosave returns 409 Conflict
        let mut answers = HashMap::new();
        answers.insert(
            ctx.q_closed_id.clone(),
            StudentAnswer {
                selected_indices: vec![1],
                text: String::new(),
            },
        );
        answers.insert(
            ctx.q_open_id.clone(),
            StudentAnswer {
                selected_indices: vec![],
                text: "Risposta aperta valida".into(),
            },
        );

        let submit_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/submit", ctx.session_token))
                    .header("authorization", format!("Bearer {token2}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "answers": answers, "client_events": [] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(submit_resp.status(), StatusCode::OK);

        let subs = {
            let conn = ctx.db.lock_conn_sync();
            queries::list_session_submissions(&conn, &ctx.session_id).unwrap()
        };
        assert_eq!(subs[0].status, SubmissionStatus::Submitted);
        assert_eq!(subs[0].closed_points, 2.0);

        // Subsequent autosave after final submit -> 409 Conflict
        let post_submit_autosave = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/autosave", ctx.session_token))
                    .header("authorization", format!("Bearer {token2}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "answers": {}, "client_events": [] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(post_submit_autosave.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn test_30_concurrent_students_submit_via_axum_no_sqlite_busy() {
        let ctx = setup_server_ctx(false, 30);
        let mut handles = Vec::with_capacity(30);

        for (student_id, pin) in ctx.students.clone() {
            let app = ctx.app.clone();
            let token = ctx.session_token.clone();
            let q_closed = ctx.q_closed_id.clone();
            let q_open = ctx.q_open_id.clone();
            handles.push(tokio::spawn(async move {
                let auth_resp = app
                    .clone()
                    .oneshot(
                        Request::post(format!("/api/exam/{token}/auth"))
                            .header("content-type", "application/json")
                            .body(Body::from(
                                serde_json::json!({
                                    "student_id": student_id,
                                    "pin_code": pin
                                })
                                .to_string(),
                            ))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(auth_resp.status(), StatusCode::OK);
                let auth_val: serde_json::Value =
                    serde_json::from_slice(&auth_resp.into_body().collect().await.unwrap().to_bytes())
                        .unwrap();
                let bearer = auth_val["auth_token"].as_str().unwrap().to_string();

                let submit_resp = app
                    .oneshot(
                        Request::post(format!("/api/exam/{token}/submit"))
                            .header("authorization", format!("Bearer {bearer}"))
                            .header("content-type", "application/json")
                            .body(Body::from(
                                serde_json::json!({
                                    "answers": {
                                        q_closed: { "selected_indices": [1], "text": "" },
                                        q_open: { "selected_indices": [], "text": "HTTP stateless" }
                                    },
                                    "client_events": []
                                })
                                .to_string(),
                            ))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(submit_resp.status(), StatusCode::OK);
            }));
        }

        for h in handles {
            h.await.unwrap();
        }

        let conn = ctx.db.lock_conn_sync();
        let subs = queries::list_session_submissions(&conn, &ctx.session_id).unwrap();
        assert_eq!(subs.len(), 30);
        assert!(subs.iter().all(|s| s.status == SubmissionStatus::Submitted));
        assert!(subs.iter().all(|s| (s.closed_points - 2.0).abs() < 1e-6));
    }

    #[tokio::test]
    async fn test_axum_runtime_route_enforces_seb_allowed_languages_and_brotli() {
        use std::io::Write;
        use crate::models::CodeLanguage;

        let ctx = setup_server_ctx(true, 1);
        let qjs_path = ctx
            .runtime_dirs
            .user_runtimes_dir
            .join("quickjs/emscripten-module.wasm.br");
        std::fs::create_dir_all(qjs_path.parent().unwrap()).unwrap();
        let raw_wasm = b"\x00asm\x01\x00\x00\x00quickjs-test-bytes";
        {
            let file = std::fs::File::create(&qjs_path).unwrap();
            let mut enc = brotli::CompressorWriter::new(file, 4096, 4, 22);
            enc.write_all(raw_wasm).unwrap();
            enc.flush().unwrap();
        }

        let path = format!(
            "/exam/{}/runtimes/quickjs/emscripten-module.wasm",
            ctx.session_token
        );
        let canonical_hash = expected_config_key_hash(
            &format!("https://exam-test.trycloudflare.com{path}"),
            &ctx.seb_key,
        );

        // 1. Missing SEB header -> 403
        let no_seb = ctx
            .app
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(no_seb.status(), StatusCode::FORBIDDEN);

        // 2. Valid SEB header, but javascript is NOT enabled in session -> 403 CODE_RUN_DISABLED
        let disabled = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("x-safeexambrowser-configkeyhash", &canonical_hash)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(disabled.status(), StatusCode::FORBIDDEN);

        // 3. Enable javascript live -> 200 with Content-Encoding: br when Accept-Encoding includes br
        {
            let conn = ctx.db.lock_conn_sync();
            queries::set_session_allowed_run_languages(
                &conn,
                &ctx.session_id,
                &[CodeLanguage::Javascript],
            )
            .unwrap();
        }

        let ok_br = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("x-safeexambrowser-configkeyhash", &canonical_hash)
                    .header("accept-encoding", "gzip, deflate, br")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_br.status(), StatusCode::OK);
        assert_eq!(
            ok_br
                .headers()
                .get("content-encoding")
                .unwrap()
                .to_str()
                .unwrap(),
            "br"
        );
        assert_eq!(
            ok_br
                .headers()
                .get("content-type")
                .unwrap()
                .to_str()
                .unwrap(),
            "application/wasm"
        );
        assert_eq!(
            ok_br
                .headers()
                .get("x-content-type-options")
                .unwrap()
                .to_str()
                .unwrap(),
            "nosniff"
        );
        let br_bytes = ok_br.into_body().collect().await.unwrap().to_bytes();
        let plain_roundtrip = crate::runtimes::decompress_brotli_bounded(&br_bytes).unwrap();
        assert_eq!(plain_roundtrip, raw_wasm);

        // 4. Without Accept-Encoding: br -> transparent plain bytes
        let ok_plain = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&path)
                    .header("x-safeexambrowser-configkeyhash", &canonical_hash)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_plain.status(), StatusCode::OK);
        assert!(ok_plain.headers().get("content-encoding").is_none());
        let plain_bytes = ok_plain.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&plain_bytes[..], raw_wasm);

        // 5. Path traversal rejected even with valid SEB header and enabled language
        let trav_path = format!("/exam/{}/runtimes/quickjs/..%2Fsafegrade.db", ctx.session_token);
        let trav_hash = expected_config_key_hash(
            &format!("https://exam-test.trycloudflare.com{trav_path}"),
            &ctx.seb_key,
        );
        let trav_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get(&trav_path)
                    .header("x-safeexambrowser-configkeyhash", &trav_hash)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(trav_resp.status(), StatusCode::NOT_FOUND);

        // 6. Dedicated opaque-origin preview host carries strict isolated CSP
        let prev_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get("/exam-assets/preview-host.html")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(prev_resp.status(), StatusCode::OK);
        let prev_csp = prev_resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(prev_csp.contains("default-src 'none'"));
        assert!(prev_csp.contains("form-action 'none'"));
        assert!(!prev_csp.contains("allow-same-origin"));
    }

    #[tokio::test]
    async fn test_heartbeat_tracks_online_stale_offline_and_sleep_events() {
        let ctx = setup_server_ctx(false, 1);
        let (student_id, pin) = &ctx.students[0];

        let auth_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/auth", ctx.session_token))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "student_id": student_id, "pin_code": pin }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_resp.status(), StatusCode::OK);
        let auth_val: serde_json::Value =
            serde_json::from_str(&read_body_str(auth_resp).await).unwrap();
        let bearer = auth_val["auth_token"].as_str().unwrap().to_string();
        let sub_id = auth_val["submission_id"].as_str().unwrap().to_string();

        // Heartbeat with sleep_resume event returns 200 and records event
        let hb_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/heartbeat", ctx.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "client_events": [
                                { "event": "sleep_resume", "at": Utc::now().to_rfc3339() }
                            ]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hb_resp.status(), StatusCode::OK);
        let hb_val: serde_json::Value = serde_json::from_str(&read_body_str(hb_resp).await).unwrap();
        assert_eq!(hb_val["ok"], serde_json::json!(true));

        let conn = ctx.db.lock_conn_sync();
        let empty_locked = std::collections::HashSet::new();

        // Online (5s ago)
        let mut seen_online = HashMap::new();
        seen_online.insert(sub_id.clone(), Utc::now() - chrono::Duration::seconds(5));
        let ov_online = queries::get_live_session_overview(
            &conn,
            &ctx.session_id,
            true,
            &empty_locked,
            &seen_online,
        )
        .unwrap();
        assert_eq!(ov_online.submissions[0].connection_state, "online");
        assert!(ov_online.submissions[0]
            .client_events
            .iter()
            .any(|e| e.event == "sleep_resume"));

        // Stale (30s ago)
        let mut seen_stale = HashMap::new();
        seen_stale.insert(sub_id.clone(), Utc::now() - chrono::Duration::seconds(30));
        let ov_stale = queries::get_live_session_overview(
            &conn,
            &ctx.session_id,
            true,
            &empty_locked,
            &seen_stale,
        )
        .unwrap();
        assert_eq!(ov_stale.submissions[0].connection_state, "stale");

        // Offline (70s ago)
        let mut seen_offline = HashMap::new();
        seen_offline.insert(sub_id.clone(), Utc::now() - chrono::Duration::seconds(70));
        let ov_offline = queries::get_live_session_overview(
            &conn,
            &ctx.session_id,
            true,
            &empty_locked,
            &seen_offline,
        )
        .unwrap();
        assert_eq!(ov_offline.submissions[0].connection_state, "offline");
    }

    #[tokio::test]
    async fn test_offline_import_revokes_auth_token_and_blocks_heartbeat() {
        let ctx = setup_server_ctx(false, 1);
        let (student_id, pin) = &ctx.students[0];

        let auth_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/auth", ctx.session_token))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "student_id": student_id, "pin_code": pin }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let auth_val: serde_json::Value =
            serde_json::from_str(&read_body_str(auth_resp).await).unwrap();
        let bearer = auth_val["auth_token"].as_str().unwrap().to_string();
        let sub_id = auth_val["submission_id"].as_str().unwrap().to_string();
        let hmac_key = auth_val["submission_hmac_key"].as_str().unwrap().to_string();

        // Build a valid signed .consegna v2 and import it
        let payload = serde_json::json!({
            "version": 2,
            "session_token": ctx.session_token,
            "student_id": student_id,
            "submission_id": sub_id,
            "answers": {
                ctx.q_closed_id.clone(): { "selected_indices": [1], "text": "" }
            },
            "client_events": [],
            "client_created_at": Utc::now().to_rfc3339(),
        });
        use base64::Engine as _;
        let payload_b64 = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&payload).unwrap());
        let sig = crate::backup::sign_payload_b64(&hmac_key, &payload_b64);
        let envelope = serde_json::json!({
            "format": "safegrade-consegna-v2",
            "payload_b64": payload_b64,
            "signature": sig,
        })
        .to_string();

        {
            let mut conn = ctx.db.lock_conn_sync();
            crate::backup::import_offline_submission(&mut conn, &ctx.session_id, &envelope)
                .unwrap();
        }

        // Old bearer token is revoked -> heartbeat, autosave, and resume all return 401
        let hb_after = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/heartbeat", ctx.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hb_after.status(), StatusCode::UNAUTHORIZED);

        let resume_after = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/api/exam/{}/resume", ctx.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resume_after.status(), StatusCode::UNAUTHORIZED);

        // Re-login attempt is rejected as ALREADY_SUBMITTED
        let auth_after = ctx
            .app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/auth", ctx.session_token))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "student_id": student_id, "pin_code": pin }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_after.status(), StatusCode::FORBIDDEN);
        let body_after = read_body_str(auth_after).await;
        assert!(body_after.contains("ALREADY_SUBMITTED"));
    }

    #[tokio::test]
    async fn test_join_and_start_seb_return_410_after_expiry() {
        let ctx = setup_server_ctx(true, 1);

        // Live session: /join returns 200 with sebs:// link and /start.seb returns valid SEB plist
        let join_ok = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/join", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(join_ok.status(), StatusCode::OK);
        let join_html = read_body_str(join_ok).await;
        assert!(join_html.contains(&format!(
            "sebs://exam-test.trycloudflare.com/exam/{}/start.seb",
            ctx.session_token
        )));
        assert!(
            !join_html.contains("download="),
            "/join page must offer direct SEB launch only, without a .seb download link"
        );
        assert!(!join_html.contains("Scarica file .seb"));

        let seb_ok = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/start.seb", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(seb_ok.status(), StatusCode::OK);
        assert_eq!(
            seb_ok.headers().get("content-type").unwrap().to_str().unwrap(),
            "application/seb"
        );
        let seb_xml = read_body_str(seb_ok).await;
        assert!(seb_xml.contains("<key>clipboardPolicy</key>\n    <integer>1</integer>"));

        // Expire session ends_at -> /join, /start.seb return 410 Gone and /auth rejects login
        {
            let conn = ctx.db.lock_conn_sync();
            let past = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
            conn.execute(
                "UPDATE sessions SET ends_at = ?1 WHERE id = ?2",
                rusqlite::params![past, ctx.session_id],
            )
            .unwrap();
        }

        let join_gone = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/join", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(join_gone.status(), StatusCode::GONE);

        let seb_gone = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/start.seb", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(seb_gone.status(), StatusCode::GONE);
    }

    #[tokio::test]
    async fn test_auto_expiry_respects_individual_extra_minutes() {
        let ctx = setup_server_ctx(false, 2);
        {
            let mut conn = ctx.db.lock_conn_sync();
            let subs = queries::list_session_submissions(&conn, &ctx.session_id).unwrap();
            // Base ends_at is 2 minutes in the past, but student 0 has +10 extra minutes (DSA/BES).
            let past = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
            conn.execute(
                "UPDATE sessions SET ends_at = ?1 WHERE id = ?2",
                rusqlite::params![past, ctx.session_id],
            )
            .unwrap();
            queries::set_student_extra_time(&conn, &subs[0].id, 10).unwrap();

            // Must NOT auto-expire while DSA/BES student still has time!
            let expired_early =
                queries::check_and_expire_session(&mut conn, &ctx.session_id, 60).unwrap();
            assert!(!expired_early);

            // Once even the longest extra_minutes + 60s grace has elapsed -> expires and closes!
            let long_past = (Utc::now() - chrono::Duration::minutes(15)).to_rfc3339();
            conn.execute(
                "UPDATE sessions SET ends_at = ?1 WHERE id = ?2",
                rusqlite::params![long_past, ctx.session_id],
            )
            .unwrap();
            let expired_now =
                queries::check_and_expire_session(&mut conn, &ctx.session_id, 60).unwrap();
            assert!(expired_now);

            let sess = queries::get_session_by_id(&conn, &ctx.session_id).unwrap();
            assert_eq!(sess.status, crate::models::SessionStatus::Closed);
            let after_subs = queries::list_session_submissions(&conn, &ctx.session_id).unwrap();
            assert!(after_subs
                .iter()
                .all(|s| s.status == SubmissionStatus::ForceSubmitted));
        }
    }

    #[tokio::test]
    async fn test_lock_sections_disabled_by_default_and_enforces_one_way_server_side() {
        let db = Database::open_in_memory().unwrap();
        let (sess, stu_id, pin, q_closed_id, q_code_id) = {
            let mut conn = db.lock_conn_sync();
            let cls = queries::create_class(&conn, "5BI", "2026").unwrap();
            let stu = queries::create_student(&conn, &cls.id, "Bianchi", "Luca").unwrap();

            // Verify lock_sections defaults to false when deserialized without the field
            let json_without_lock = serde_json::json!({
                "id": null,
                "title": "Default Check",
                "subject": "Info",
                "duration_minutes": 45,
                "pass_threshold_pct": 60.0,
                "grade_rounding": 0.25,
                "shuffle_questions": false,
                "shuffle_options": false,
                "grading_grid": ExamGradingGrid::default(),
                "questions": []
            });
            let parsed_default: SaveExamInput = serde_json::from_value(json_without_lock).unwrap();
            assert!(!parsed_default.lock_sections);

            let exam = queries::save_exam_with_questions(
                &mut conn,
                SaveExamInput {
                    id: None,
                    title: "Verifica Sezioni".into(),
                    subject: "Informatica".into(),
                    duration_minutes: 60,
                    pass_threshold_pct: 60.0,
                    grade_rounding: 0.25,
                    shuffle_questions: false,
                    shuffle_options: false,
                    lock_sections: true,
                    render_prompt_code_as_image: false,
                    grading_grid: ExamGradingGrid::default(),
                    questions: vec![
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Closed,
                            prompt_md: "Teoria 1?".into(),
                            options: vec!["A".into(), "B".into()],
                            correct_option_indices: vec![1],
                            code_language: None,
                            starter_code: None,
                            allow_code_run: false,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 2.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: String::new(),
                            variant_label: String::new(),
                        },
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Code,
                            prompt_md: "Scrivi Python".into(),
                            options: vec![],
                            correct_option_indices: vec![],
                            code_language: Some(crate::models::CodeLanguage::Python),
                            starter_code: Some("print(1)".into()),
                            allow_code_run: true,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 4.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: String::new(),
                            variant_label: String::new(),
                        },
                    ],
                },
            )
            .unwrap();
            assert!(exam.lock_sections);

            let sess = queries::create_session_with_submissions(
                &mut conn,
                &StartSessionInput {
                    exam_id: exam.id.clone(),
                    class_id: cls.id.clone(),
                    network_mode: NetworkMode::Localhost,
                    tunnel_provider: None,
                    lan_ip: None,
                    seb_quit_password: "quit".into(),
                    require_seb_header: false,
                    allow_auto_reauth: false,
                    allowed_run_languages: vec![crate::models::CodeLanguage::Python],
                    auto_close_on_expiry: true,
                    seb_kiosk_mode: "create_new_desktop".into(),
                },
            )
            .unwrap();
            (
                sess,
                stu.id,
                stu.pin_code,
                exam.questions[0].id.clone(),
                exam.questions[1].id.clone(),
            )
        };

        let runtime_tmp = tempfile::tempdir().unwrap();
        let state = ServerState {
            db: db.clone(),
            data_dir: runtime_tmp.path().to_path_buf(),
            rate_limiter: Arc::new(RateLimiter::new()),
            runtime_dirs: RuntimeDirs::new(runtime_tmp.path(), None),
            heavy_runtime_semaphore: Arc::new(Semaphore::new(4)),
            last_seen: Arc::new(RwLock::new(HashMap::new())),
            on_session_updated: Arc::new(|_| {}),
            on_auto_expire: None,
        };
        let app = build_router(state);

        // Login
        let auth_resp = app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/auth", sess.session_token))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "student_id": stu_id, "pin_code": pin }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_resp.status(), StatusCode::OK);
        let auth_val: serde_json::Value =
            serde_json::from_str(&read_body_str(auth_resp).await).unwrap();
        assert_eq!(auth_val["lock_sections"], serde_json::json!(true));
        assert!(auth_val["theory_locked_at"].is_null());
        let bearer = auth_val["auth_token"].as_str().unwrap().to_string();
        let sub_id = auth_val["submission_id"].as_str().unwrap().to_string();

        // Phase 1 (before lock): autosave sends BOTH theory (wrong option 0) and forged code answer.
        // Server must keep theory and drop forged code answer!
        let pre_lock_resp = app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/autosave", sess.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "answers": {
                                q_closed_id.clone(): { "selected_indices": [0], "text": "" },
                                q_code_id.clone(): { "selected_indices": [], "text": "FORGED_PRE_LOCK" }
                            },
                            "client_events": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pre_lock_resp.status(), StatusCode::OK);

        // Lock theory section via /lock-theory
        let lock_resp = app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/lock-theory", sess.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "answers": {
                                q_closed_id.clone(): { "selected_indices": [0], "text": "" },
                                q_code_id.clone(): { "selected_indices": [], "text": "STILL_BLOCKED" }
                            },
                            "client_events": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(lock_resp.status(), StatusCode::OK);

        // Phase 2 (after lock): client tries to tamper with closed question (0 -> 1) while saving code.
        // Server MUST preserve original closed answer [0] and accept the code answer!
        let submit_resp = app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/submit", sess.session_token))
                    .header("authorization", format!("Bearer {bearer}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "answers": {
                                q_closed_id.clone(): { "selected_indices": [1], "text": "" },
                                q_code_id.clone(): { "selected_indices": [], "text": "print(42)" }
                            },
                            "client_events": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(submit_resp.status(), StatusCode::OK);

        let conn = db.lock_conn_sync();
        let detail = crate::grading::get_submission_detail(&conn, &sub_id).unwrap();
        assert!(detail.submission.theory_locked_at.is_some());
        // Closed answer stayed frozen at [0] (0.0 points, NOT tampered [1] -> 2.0 points!)
        assert_eq!(detail.answers.get(&q_closed_id).unwrap().selected_indices, vec![0]);
        assert_eq!(detail.submission.closed_points, 0.0);
        // Code answer was accepted cleanly
        assert_eq!(detail.answers.get(&q_code_id).unwrap().text, "print(42)");
    }

    #[tokio::test]
    async fn test_exam_responses_include_coop_coep_corp_headers() {
        let ctx = setup_server_ctx(false, 1);

        let html_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}", ctx.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(html_resp.status(), StatusCode::OK);
        assert_eq!(
            html_resp
                .headers()
                .get("cross-origin-opener-policy")
                .and_then(|v| v.to_str().ok()),
            Some("same-origin")
        );
        assert_eq!(
            html_resp
                .headers()
                .get("cross-origin-embedder-policy")
                .and_then(|v| v.to_str().ok()),
            Some("credentialless")
        );
        assert_eq!(
            html_resp
                .headers()
                .get("cross-origin-resource-policy")
                .and_then(|v| v.to_str().ok()),
            Some("same-origin")
        );

        let preview_resp = ctx
            .app
            .clone()
            .oneshot(
                Request::get("/exam-assets/preview-host.html")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(preview_resp.status(), StatusCode::OK);
        assert_eq!(
            preview_resp
                .headers()
                .get("cross-origin-resource-policy")
                .and_then(|v| v.to_str().ok()),
            Some("same-origin")
        );
    }

    #[tokio::test]
    async fn test_variants_balanced_assignment_and_fair_max_points() {
        let db = Database::open_in_memory().unwrap();
        let (sess, students) = {
            let mut conn = db.lock_conn_sync();
            let cls = queries::create_class(&conn, "5CI", "2026").unwrap();
            let mut students = Vec::new();
            for i in 0..3 {
                let s = queries::create_student(&conn, &cls.id, &format!("Studente{i}"), "Test")
                    .unwrap();
                students.push((s.id, s.pin_code));
            }

            let exam = queries::save_exam_with_questions(
                &mut conn,
                SaveExamInput {
                    id: None,
                    title: "Verifica Varianti".into(),
                    subject: "Informatica".into(),
                    duration_minutes: 45,
                    pass_threshold_pct: 60.0,
                    grade_rounding: 0.25,
                    shuffle_questions: false,
                    shuffle_options: false,
                    lock_sections: false,
                    render_prompt_code_as_image: true,
                    grading_grid: ExamGradingGrid::default(),
                    questions: vec![
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Closed,
                            prompt_md: "Variante A: 2+2?".into(),
                            options: vec!["3".into(), "4".into()],
                            correct_option_indices: vec![1],
                            code_language: None,
                            starter_code: None,
                            allow_code_run: false,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 3.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: "grp_1".into(),
                            variant_label: "A".into(),
                        },
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Closed,
                            prompt_md: "Variante B: 3+3?".into(),
                            options: vec!["5".into(), "6".into()],
                            correct_option_indices: vec![1],
                            code_language: None,
                            starter_code: None,
                            allow_code_run: false,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 3.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: "grp_1".into(),
                            variant_label: "B".into(),
                        },
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Closed,
                            prompt_md: "Variante C: 4+4?".into(),
                            options: vec!["7".into(), "8".into()],
                            correct_option_indices: vec![1],
                            code_language: None,
                            starter_code: None,
                            allow_code_run: false,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 3.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: "grp_1".into(),
                            variant_label: "C".into(),
                        },
                        SaveQuestionInput {
                            id: None,
                            q_type: QuestionType::Open,
                            prompt_md: "Domanda comune".into(),
                            options: vec![],
                            correct_option_indices: vec![],
                            code_language: None,
                            starter_code: None,
                            allow_code_run: false,
                            code_setup_script: String::new(),
                            sample_stdin: String::new(),
                            max_points: 4.0,
                            rubric: String::new(),
                            rubric_criteria: vec![],
                            reference_solution: String::new(),
                            variant_group_id: String::new(),
                            variant_label: String::new(),
                        },
                    ],
                },
            )
            .unwrap();

            // Slot-based exam summary must count 2 slots totaling 7.0 pt (not 4 questions / 13.0 pt)
            let summaries = queries::list_exams(&conn).unwrap();
            assert_eq!(summaries[0].question_count, 2);
            assert!((summaries[0].total_points - 7.0).abs() < 1e-6);

            let sess = queries::create_session_with_submissions(
                &mut conn,
                &StartSessionInput {
                    exam_id: exam.id.clone(),
                    class_id: cls.id.clone(),
                    network_mode: NetworkMode::Localhost,
                    tunnel_provider: None,
                    lan_ip: None,
                    seb_quit_password: "quit".into(),
                    require_seb_header: false,
                    allow_auto_reauth: false,
                    allowed_run_languages: vec![],
                    auto_close_on_expiry: true,
                    seb_kiosk_mode: "create_new_desktop".into(),
                },
            )
            .unwrap();
            (sess, students)
        };

        let runtime_tmp = tempfile::tempdir().unwrap();
        let state = ServerState {
            db: db.clone(),
            data_dir: runtime_tmp.path().to_path_buf(),
            rate_limiter: Arc::new(RateLimiter::new()),
            runtime_dirs: RuntimeDirs::new(runtime_tmp.path(), None),
            heavy_runtime_semaphore: Arc::new(Semaphore::new(4)),
            last_seen: Arc::new(RwLock::new(HashMap::new())),
            on_session_updated: Arc::new(|_| {}),
            on_auto_expire: None,
        };
        let app = build_router(state);

        let mut assigned_variant_ids = std::collections::HashSet::new();
        let mut first_sub_id = String::new();
        for (stu_id, pin) in &students {
            let resp = app
                .clone()
                .oneshot(
                    Request::post(format!("/api/exam/{}/auth", sess.session_token))
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::json!({ "student_id": stu_id, "pin_code": pin }).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let val: serde_json::Value =
                serde_json::from_str(&read_body_str(resp).await).unwrap();
            assert_eq!(val["render_prompt_code_as_image"], serde_json::json!(true));
            let qs = val["questions"].as_array().unwrap();
            // Each student receives strictly 2 questions (1 assigned variant + 1 common open)
            assert_eq!(qs.len(), 2);
            let q0_id = qs[0]["id"].as_str().unwrap().to_string();
            assigned_variant_ids.insert(q0_id.clone());

            let bearer = val["auth_token"].as_str().unwrap().to_string();
            let sub_id = val["submission_id"].as_str().unwrap().to_string();
            if first_sub_id.is_empty() {
                first_sub_id = sub_id.clone();
            }

            // Submit correct answer [1] for assigned closed variant
            let sub_resp = app
                .clone()
                .oneshot(
                    Request::post(format!("/api/exam/{}/submit", sess.session_token))
                        .header("authorization", format!("Bearer {bearer}"))
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::json!({
                                "answers": {
                                    q0_id: { "selected_indices": [1], "text": "" }
                                },
                                "client_events": []
                            })
                            .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(sub_resp.status(), StatusCode::OK);
        }

        // Balanced assignment across 3 students for 3 variants -> all 3 distinct variants assigned!
        assert_eq!(assigned_variant_ids.len(), 3);

        // Grading detail & totals must reflect ONLY the 2 assigned questions (max_points = 7.0, closed = 3.0)
        let conn = db.lock_conn_sync();
        let detail = crate::grading::get_submission_detail(&conn, &first_sub_id).unwrap();
        assert_eq!(detail.questions.len(), 2);
        assert!((detail.submission.max_points - 7.0).abs() < 1e-6);
        assert!((detail.submission.closed_points - 3.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn test_session_asset_route_requires_student_auth_and_serves_raster_only() {
        use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};

        let db = Database::open_in_memory().unwrap();
        let (sess, stu_id, pin, asset_id) = {
            let mut conn = db.lock_conn_sync();
            let cls = queries::create_class(&conn, "5DI", "2026").unwrap();
            let stu = queries::create_student(&conn, &cls.id, "Neri", "Chiara").unwrap();
            let exam = queries::save_exam_with_questions(
                &mut conn,
                SaveExamInput {
                    id: None,
                    title: "Verifica Diagramma".into(),
                    subject: "Reti".into(),
                    duration_minutes: 45,
                    pass_threshold_pct: 60.0,
                    grade_rounding: 0.25,
                    shuffle_questions: false,
                    shuffle_options: false,
                    lock_sections: false,
                    render_prompt_code_as_image: false,
                    grading_grid: ExamGradingGrid::default(),
                    questions: vec![SaveQuestionInput {
                        id: None,
                        q_type: QuestionType::Open,
                        prompt_md: "Analizza lo schema".into(),
                        options: vec![],
                        correct_option_indices: vec![],
                        code_language: None,
                        starter_code: None,
                        allow_code_run: false,
                        code_setup_script: String::new(),
                        sample_stdin: String::new(),
                        max_points: 5.0,
                        rubric: String::new(),
                        rubric_criteria: vec![],
                        reference_solution: String::new(),
                        variant_group_id: String::new(),
                        variant_label: String::new(),
                    }],
                },
            )
            .unwrap();

            // Minimal valid 1x1 PNG header + IHDR
            let mut png = Vec::new();
            png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            png.extend_from_slice(&13u32.to_be_bytes());
            png.extend_from_slice(b"IHDR");
            png.extend_from_slice(&1u32.to_be_bytes());
            png.extend_from_slice(&1u32.to_be_bytes());
            png.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
            let meta = crate::assets::upload_exam_asset(
                &conn,
                &exam.id,
                "rete.png",
                &BASE64_STANDARD.encode(&png),
            )
            .unwrap();

            let sess = queries::create_session_with_submissions(
                &mut conn,
                &StartSessionInput {
                    exam_id: exam.id.clone(),
                    class_id: cls.id.clone(),
                    network_mode: NetworkMode::Localhost,
                    tunnel_provider: None,
                    lan_ip: None,
                    seb_quit_password: "quit".into(),
                    require_seb_header: false,
                    allow_auto_reauth: false,
                    allowed_run_languages: vec![],
                    auto_close_on_expiry: true,
                    seb_kiosk_mode: "create_new_desktop".into(),
                },
            )
            .unwrap();
            (sess, stu.id, stu.pin_code, meta.id)
        };

        let runtime_tmp = tempfile::tempdir().unwrap();
        let state = ServerState {
            db: db.clone(),
            data_dir: runtime_tmp.path().to_path_buf(),
            rate_limiter: Arc::new(RateLimiter::new()),
            runtime_dirs: RuntimeDirs::new(runtime_tmp.path(), None),
            heavy_runtime_semaphore: Arc::new(Semaphore::new(4)),
            last_seen: Arc::new(RwLock::new(HashMap::new())),
            on_session_updated: Arc::new(|_| {}),
            on_auto_expire: None,
        };
        let app = build_router(state);

        // 1. Unauthenticated access must fail with 401
        let unauth = app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/assets/{asset_id}", sess.session_token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 2. Login issues HttpOnly sg_student_tok cookie
        let auth_resp = app
            .clone()
            .oneshot(
                Request::post(format!("/api/exam/{}/auth", sess.session_token))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "student_id": stu_id, "pin_code": pin }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_resp.status(), StatusCode::OK);
        let set_cookie = auth_resp
            .headers()
            .get("set-cookie")
            .and_then(|v| v.to_str().ok())
            .expect("Set-Cookie header")
            .to_string();
        assert!(set_cookie.contains("sg_student_tok="));
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

        // 3. Authenticated via cookie serves image/png with nosniff + CORP
        let asset_resp = app
            .clone()
            .oneshot(
                Request::get(format!("/exam/{}/assets/{asset_id}", sess.session_token))
                    .header("cookie", cookie_pair)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asset_resp.status(), StatusCode::OK);
        assert_eq!(
            asset_resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("image/png")
        );
        assert_eq!(
            asset_resp
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            asset_resp
                .headers()
                .get("cross-origin-resource-policy")
                .and_then(|v| v.to_str().ok()),
            Some("same-origin")
        );
    }
}
