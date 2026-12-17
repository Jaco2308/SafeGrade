use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::process::Child;
use tokio::sync::{oneshot, Mutex, RwLock, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::ai;
use crate::ai_author;
use crate::antigravity;
use crate::assets;
use crate::backup;
use crate::db::{queries, Database};
use crate::docx_export;
use crate::error::AppError;
use crate::excel;
use crate::grading;
use crate::importer::{self, ExamImportPreview, GridImportPreview};
use crate::models::{
    AiAuthorProgressEvent, AiImportProfile, AiProviderStatusItem, AiProviderTestResult,
    AntigravityExportSummary, AntigravityImportPreview, AntigravityImportResult, AppSettings,
    AssetBinaryPayload, ClassDocExportSummary, ClassRecord, CodeLanguage, DocumentExtractResult,
    EnvironmentStatus, ExamAssetMeta, ExamDetail, ExamSummary, GenerateExamRequest,
    GradingProgressEvent, LiveSessionOverview, NetworkInterfaceInfo, NetworkMode,
    OfflineImportPreview, OllamaSetupProgressEvent, RuntimeInstallProgressEvent, RuntimePackId,
    RuntimePackStatus, SaveExamInput, SessionRecord, StartSessionInput, StudentRecord,
    SubmissionDetailRecord, SubmissionRecord, UpdateQuestionGradeInput,
};
use crate::pin_export::{self, PinPrintLayout};
use crate::runtimes::{self, RuntimeDirs};
use crate::seb;
use crate::secrets::{self, SecretSlot, SecretStatus};
use crate::server::rate_limit::RateLimiter;
use crate::server::{self, ServerState, MAX_CONCURRENT_HEAVY_RUNTIME_DOWNLOADS};
use crate::tunnel;

pub struct ActiveServerHandle {
    pub session_id: String,
    pub shutdown_tx: Option<oneshot::Sender<()>>,
    pub server_task: Option<JoinHandle<()>>,
    pub tunnel_handle: Option<tunnel::ActiveTunnelHandle>,
    pub seb_quit_password: String,
    pub last_seen: Arc<RwLock<HashMap<String, DateTime<Utc>>>>,
}

impl ActiveServerHandle {
    pub async fn stop(&mut self) {
        self.seb_quit_password.clear();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.tunnel_handle.take() {
            handle.stop().await;
        }
        if let Some(handle) = self.server_task.take() {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), handle).await;
        }
    }
}

pub struct AppState {
    pub db: Database,
    pub data_dir: PathBuf,
    pub rate_limiter: Arc<RateLimiter>,
    pub runtime_dirs: RuntimeDirs,
    pub runtime: Arc<Mutex<Option<ActiveServerHandle>>>,
    pub ollama_child: Arc<Mutex<Option<Child>>>,
    pub grading_cancel: Arc<Mutex<Option<CancellationToken>>>,
    pub ai_author_cancel: Arc<Mutex<Option<CancellationToken>>>,
    pub ollama_setup_cancel: Arc<Mutex<Option<CancellationToken>>>,
}

impl AppState {
    pub async fn stop_active_runtime(&self) {
        let grading_tok = {
            let mut guard = self.grading_cancel.lock().await;
            guard.take()
        };
        if let Some(tok) = grading_tok {
            tok.cancel();
        }
        let author_tok = {
            let mut guard = self.ai_author_cancel.lock().await;
            guard.take()
        };
        if let Some(tok) = author_tok {
            tok.cancel();
        }
        let setup_tok = {
            let mut guard = self.ollama_setup_cancel.lock().await;
            guard.take()
        };
        if let Some(tok) = setup_tok {
            tok.cancel();
        }
        let taken = {
            let mut guard = self.runtime.lock().await;
            guard.take()
        };
        if let Some(mut handle) = taken {
            handle.stop().await;
        }
        ai_author::stop_managed_ollama(&self.ollama_child).await;
    }
}

#[tauri::command]
pub async fn list_classes(state: State<'_, AppState>) -> Result<Vec<ClassRecord>, AppError> {
    state.db.call(|conn| queries::list_classes(conn)).await
}

#[tauri::command]
pub async fn create_class(
    state: State<'_, AppState>,
    name: String,
    academic_year: String,
) -> Result<ClassRecord, AppError> {
    state
        .db
        .call(move |conn| queries::create_class(conn, &name, &academic_year))
        .await
}

#[tauri::command]
pub async fn delete_class(
    state: State<'_, AppState>,
    class_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::delete_class(conn, &class_id))
        .await
}

#[tauri::command]
pub async fn list_students(
    state: State<'_, AppState>,
    class_id: String,
) -> Result<Vec<StudentRecord>, AppError> {
    state
        .db
        .call(move |conn| queries::list_students(conn, &class_id))
        .await
}

#[tauri::command]
pub async fn create_student(
    state: State<'_, AppState>,
    class_id: String,
    last_name: String,
    first_name: String,
) -> Result<StudentRecord, AppError> {
    state
        .db
        .call(move |conn| queries::create_student(conn, &class_id, &last_name, &first_name))
        .await
}

#[tauri::command]
pub async fn update_student(
    state: State<'_, AppState>,
    student_id: String,
    last_name: String,
    first_name: String,
) -> Result<StudentRecord, AppError> {
    state
        .db
        .call(move |conn| queries::update_student(conn, &student_id, &last_name, &first_name))
        .await
}

#[tauri::command]
pub async fn import_students(
    state: State<'_, AppState>,
    class_id: String,
    raw_text: Option<String>,
    file_path: Option<String>,
) -> Result<Vec<StudentRecord>, AppError> {
    let text = match (raw_text, file_path) {
        (_, Some(path)) if !path.trim().is_empty() => {
            let p = PathBuf::from(path);
            let meta = std::fs::metadata(&p)?;
            if meta.len() > 2 * 1024 * 1024 {
                return Err(AppError::Validation(
                    "Il file elenco studenti supera i 2 MB.".to_string(),
                ));
            }
            std::fs::read_to_string(&p)?
        }
        (Some(raw), _) => raw,
        _ => {
            return Err(AppError::Validation(
                "Fornisci un elenco di studenti o seleziona un file CSV/TXT.".to_string(),
            ))
        }
    };

    state
        .db
        .call(move |conn| queries::import_students(conn, &class_id, &text))
        .await
}

#[tauri::command]
pub async fn regenerate_student_pin(
    state: State<'_, AppState>,
    student_id: String,
) -> Result<StudentRecord, AppError> {
    state
        .db
        .call(move |conn| queries::regenerate_student_pin(conn, &student_id))
        .await
}

#[tauri::command]
pub async fn regenerate_class_pins(
    state: State<'_, AppState>,
    class_id: String,
) -> Result<Vec<StudentRecord>, AppError> {
    state
        .db
        .call(move |conn| queries::regenerate_class_pins(conn, &class_id))
        .await
}

#[tauri::command]
pub async fn delete_student(
    state: State<'_, AppState>,
    student_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::delete_student(conn, &student_id))
        .await
}

#[tauri::command]
pub async fn open_class_pins_print_sheet(
    app: AppHandle,
    state: State<'_, AppState>,
    class_id: String,
    student_ids: Option<Vec<String>>,
    layout_mode: String,
) -> Result<String, AppError> {
    let layout = PinPrintLayout::from_str(&layout_mode)?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| AppError::Internal(format!("Cartella cache non disponibile: {e}")))?;
    let path = state
        .db
        .call(move |conn| {
            pin_export::write_class_pins_print_html(
                conn,
                &cache_dir,
                &class_id,
                student_ids.as_deref(),
                layout,
            )
        })
        .await?;
    let path_str = path.to_string_lossy().to_string();
    app.opener()
        .open_path(path_str.clone(), None::<&str>)
        .map_err(|e| {
            AppError::Internal(format!(
                "Scheda generata, ma impossibile aprire il browser di sistema: {e}"
            ))
        })?;
    Ok(path_str)
}

#[tauri::command]
pub async fn export_class_pins_docx(
    state: State<'_, AppState>,
    class_id: String,
    student_ids: Option<Vec<String>>,
    layout_mode: String,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation(
            "Percorso file .docx non valido.".to_string(),
        ));
    }
    let layout = PinPrintLayout::from_str(&layout_mode)?;
    state
        .db
        .call(move |conn| {
            pin_export::export_class_pins_docx(
                conn,
                &class_id,
                student_ids.as_deref(),
                layout,
                PathBuf::from(target_path).as_path(),
            )
        })
        .await
}

#[tauri::command]
pub async fn list_exams(state: State<'_, AppState>) -> Result<Vec<ExamSummary>, AppError> {
    state.db.call(|conn| queries::list_exams(conn)).await
}

#[tauri::command]
pub async fn get_exam(
    state: State<'_, AppState>,
    exam_id: String,
) -> Result<ExamDetail, AppError> {
    state
        .db
        .call(move |conn| queries::get_exam(conn, &exam_id))
        .await
}

#[tauri::command]
pub async fn save_exam(
    state: State<'_, AppState>,
    input: SaveExamInput,
) -> Result<ExamDetail, AppError> {
    state
        .db
        .call(move |conn| queries::save_exam_with_questions(conn, input))
        .await
}

#[tauri::command]
pub async fn duplicate_exam(
    state: State<'_, AppState>,
    exam_id: String,
) -> Result<ExamDetail, AppError> {
    state
        .db
        .call(move |conn| queries::duplicate_exam(conn, &exam_id))
        .await
}

#[tauri::command]
pub async fn delete_exam(
    state: State<'_, AppState>,
    exam_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::delete_exam(conn, &exam_id))
        .await
}

#[tauri::command]
pub async fn upload_exam_asset(
    state: State<'_, AppState>,
    exam_id: String,
    filename: String,
    bytes_base64: String,
) -> Result<ExamAssetMeta, AppError> {
    state
        .db
        .call(move |conn| assets::upload_exam_asset(conn, &exam_id, &filename, &bytes_base64))
        .await
}

#[tauri::command]
pub async fn list_exam_assets(
    state: State<'_, AppState>,
    exam_id: String,
) -> Result<Vec<ExamAssetMeta>, AppError> {
    state
        .db
        .call(move |conn| assets::list_exam_assets(conn, &exam_id))
        .await
}

#[tauri::command]
pub async fn read_exam_asset(
    state: State<'_, AppState>,
    asset_id: String,
) -> Result<AssetBinaryPayload, AppError> {
    state
        .db
        .call(move |conn| assets::read_exam_asset(conn, &asset_id))
        .await
}

#[tauri::command]
pub async fn read_session_asset(
    state: State<'_, AppState>,
    session_id: String,
    asset_id: String,
) -> Result<AssetBinaryPayload, AppError> {
    state
        .db
        .call(move |conn| assets::read_session_asset(conn, &session_id, &asset_id))
        .await
}

#[tauri::command]
pub async fn delete_exam_asset(
    state: State<'_, AppState>,
    exam_id: String,
    asset_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| assets::delete_exam_asset(conn, &exam_id, &asset_id))
        .await
}

#[tauri::command]
pub async fn export_exam_markdown(
    state: State<'_, AppState>,
    exam_id: String,
    target_path: Option<String>,
) -> Result<String, AppError> {
    let detail = state
        .db
        .call(move |conn| queries::get_exam(conn, &exam_id))
        .await?;
    let markdown = importer::export_exam_markdown(&detail);
    if let Some(path) = target_path {
        if !path.trim().is_empty() {
            std::fs::write(path, &markdown)?;
        }
    }
    Ok(markdown)
}

#[tauri::command]
pub async fn extract_document_text(file_path: String) -> Result<DocumentExtractResult, AppError> {
    if file_path.trim().is_empty() {
        return Err(AppError::Validation("Percorso file non valido.".to_string()));
    }
    let path = PathBuf::from(file_path);
    tokio::task::spawn_blocking(move || importer::extract_document_to_markdown(&path))
        .await
        .map_err(|e| AppError::Internal(format!("Task lettura documento interrotto: {e}")))?
}

#[tauri::command]
pub async fn export_exam_docx(
    state: State<'_, AppState>,
    exam_id: String,
    include_solutions: bool,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation(
            "Percorso di salvataggio .docx non valido.".to_string(),
        ));
    }
    let (detail, assets_map) = state
        .db
        .call(move |conn| {
            let detail = queries::get_exam(conn, &exam_id)?;
            let assets_map = assets::load_exam_assets_map(conn, &exam_id)?;
            Ok((detail, assets_map))
        })
        .await?;
    let path = PathBuf::from(target_path);
    tokio::task::spawn_blocking(move || {
        docx_export::export_exam_docx_with_assets(&detail, &assets_map, include_solutions, &path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Task scrittura .docx interrotto: {e}")))?
}

#[tauri::command]
pub async fn preview_exam_import(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: Option<String>,
    raw_markdown: Option<String>,
    grid_file_path: Option<String>,
    use_ai: Option<bool>,
    ai_provider: Option<String>,
    model_override: Option<String>,
) -> Result<ExamImportPreview, AppError> {
    let mut extract_warnings: Vec<String> = Vec::new();
    let md_text = match (file_path, raw_markdown) {
        (Some(path), _) if !path.trim().is_empty() => {
            let p = PathBuf::from(path);
            let res = tokio::task::spawn_blocking(move || {
                importer::extract_document_to_markdown(&p)
            })
            .await
            .map_err(|e| AppError::Internal(format!("Task lettura file interrotto: {e}")))??;
            extract_warnings.extend(res.warnings);
            res.markdown_text
        }
        (_, Some(raw)) if !raw.trim().is_empty() => raw,
        _ => {
            return Err(AppError::Validation(
                "Seleziona un file .docx/.md/.pdf oppure incolla il testo.".to_string(),
            ))
        }
    };

    let grid_md_opt = match grid_file_path {
        Some(grid_path) if !grid_path.trim().is_empty() => {
            let gp = PathBuf::from(grid_path);
            let res = tokio::task::spawn_blocking(move || {
                importer::extract_document_to_markdown(&gp)
            })
            .await
            .map_err(|e| AppError::Internal(format!("Task lettura griglia interrotto: {e}")))??;
            extract_warnings.extend(res.warnings);
            Some(res.markdown_text)
        }
        _ => None,
    };

    if use_ai.unwrap_or(false) {
        let cancel = CancellationToken::new();
        {
            let mut guard = state.ai_author_cancel.lock().await;
            if let Some(prev) = guard.replace(cancel.clone()) {
                prev.cancel();
            }
        }
        let app_prog = app.clone();
        let on_progress: Arc<dyn Fn(AiAuthorProgressEvent) + Send + Sync> = Arc::new(move |ev| {
            let _ = app_prog.emit("ai-author-progress", ev);
        });
        let result = ai_author::parse_document_with_ai(
            &state.db,
            &state.ollama_child,
            &md_text,
            grid_md_opt.as_deref(),
            ai_provider.as_deref(),
            model_override.as_deref(),
            cancel,
            Some(on_progress),
        )
        .await;
        {
            let mut guard = state.ai_author_cancel.lock().await;
            *guard = None;
        }
        let mut preview = result?;
        preview.warnings.extend(extract_warnings);
        return Ok(preview);
    }

    let profile = state
        .db
        .call(|conn| queries::get_ai_import_profile(conn))
        .await?;
    let mut preview = importer::parse_exam_markdown_with_profile(&md_text, &profile)?;
    preview.warnings.extend(extract_warnings);
    if let Some(grid_md) = grid_md_opt {
        let grid_preview = importer::parse_grid_markdown(&grid_md)?;
        let extra_warnings = importer::merge_grid_into_preview(&mut preview.exam, grid_preview);
        preview.warnings.extend(extra_warnings);
    }
    Ok(preview)
}

#[tauri::command]
pub async fn generate_exam_with_ai(
    app: AppHandle,
    state: State<'_, AppState>,
    request: GenerateExamRequest,
) -> Result<ExamImportPreview, AppError> {
    let cancel = CancellationToken::new();
    {
        let mut guard = state.ai_author_cancel.lock().await;
        if let Some(prev) = guard.replace(cancel.clone()) {
            prev.cancel();
        }
    }
    let app_prog = app.clone();
    let on_progress: Arc<dyn Fn(AiAuthorProgressEvent) + Send + Sync> = Arc::new(move |ev| {
        let _ = app_prog.emit("ai-author-progress", ev);
    });
    let result = ai_author::generate_exam_with_ai(
        &state.db,
        &state.ollama_child,
        request,
        cancel,
        Some(on_progress),
    )
    .await;
    {
        let mut guard = state.ai_author_cancel.lock().await;
        *guard = None;
    }
    result
}

#[tauri::command]
pub async fn cancel_ai_authoring(state: State<'_, AppState>) -> Result<(), AppError> {
    let tok = {
        let mut guard = state.ai_author_cancel.lock().await;
        guard.take()
    };
    if let Some(t) = tok {
        t.cancel();
    }
    Ok(())
}

#[tauri::command]
pub async fn unload_ollama_models(state: State<'_, AppState>) -> Result<usize, AppError> {
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    let unloaded = ai_author::unload_ollama_models(&settings.ollama_url)
        .await
        .unwrap_or(0);
    let stopped = ai_author::stop_managed_ollama(&state.ollama_child).await;
    Ok(if stopped { unloaded.max(1) } else { unloaded })
}

#[tauri::command]
pub async fn get_ai_import_profile(
    state: State<'_, AppState>,
) -> Result<AiImportProfile, AppError> {
    state
        .db
        .call(|conn| queries::get_ai_import_profile(conn))
        .await
}

#[tauri::command]
pub async fn save_ai_import_profile(
    state: State<'_, AppState>,
    profile: AiImportProfile,
) -> Result<AiImportProfile, AppError> {
    state
        .db
        .call(move |conn| queries::save_ai_import_profile(conn, profile))
        .await
}

#[tauri::command]
pub async fn export_ai_training_dataset(
    state: State<'_, AppState>,
    exam_ids: Vec<String>,
    target_path: String,
) -> Result<usize, AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation(
            "Percorso file dataset .jsonl non valido.".to_string(),
        ));
    }
    state
        .db
        .call(move |conn| {
            ai_author::export_training_jsonl(conn, &exam_ids, PathBuf::from(target_path).as_path())
        })
        .await
}

#[tauri::command]
pub async fn preview_grid_import(
    file_path: Option<String>,
    raw_markdown: Option<String>,
) -> Result<GridImportPreview, AppError> {
    let md_text = match (file_path, raw_markdown) {
        (Some(path), _) if !path.trim().is_empty() => {
            importer::read_import_file_to_markdown(PathBuf::from(path).as_path())?
        }
        (_, Some(raw)) if !raw.trim().is_empty() => raw,
        _ => {
            return Err(AppError::Validation(
                "Seleziona un file griglia .docx/.md oppure incolla il testo Markdown.".to_string(),
            ))
        }
    };
    importer::parse_grid_markdown(&md_text)
}

#[tauri::command]
pub fn get_ai_prompt_template() -> String {
    importer::ai_prompt_template()
}

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> Result<Vec<SessionRecord>, AppError> {
    state.db.call(|conn| queries::list_sessions(conn)).await
}

#[tauri::command]
pub async fn get_active_session(
    state: State<'_, AppState>,
) -> Result<Option<SessionRecord>, AppError> {
    state.db.call(|conn| queries::get_active_session(conn)).await
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<AppSettings, AppError> {
    state.db.call(|conn| queries::get_settings(conn)).await
}

#[tauri::command]
pub async fn update_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, AppError> {
    state
        .db
        .call(move |conn| queries::update_settings(conn, settings))
        .await
}

#[tauri::command]
pub fn get_network_interfaces() -> Vec<NetworkInterfaceInfo> {
    tunnel::list_lan_interfaces()
}

fn read_bounded_json_input(
    file_path: Option<String>,
    raw_json: Option<String>,
) -> Result<String, AppError> {
    match (file_path, raw_json) {
        (Some(path), _) if !path.trim().is_empty() => {
            let p = PathBuf::from(path);
            let meta = std::fs::metadata(&p)?;
            if meta.len() > 2 * 1024 * 1024 {
                return Err(AppError::Validation(
                    "Il file .consegna supera i 2 MB.".to_string(),
                ));
            }
            Ok(std::fs::read_to_string(&p)?)
        }
        (_, Some(raw)) if !raw.trim().is_empty() => Ok(raw),
        _ => Err(AppError::Validation(
            "Seleziona un file .consegna o incolla il contenuto firmato.".to_string(),
        )),
    }
}

async fn build_overview(
    state: &AppState,
    session_id: String,
) -> Result<LiveSessionOverview, AppError> {
    let (server_running, last_seen_map, has_saved_quit_password) = {
        let guard = state.runtime.lock().await;
        if let Some(rt) = guard.as_ref().filter(|rt| rt.session_id == session_id) {
            (
                true,
                rt.last_seen.read().await.clone(),
                !rt.seb_quit_password.trim().is_empty(),
            )
        } else {
            (false, HashMap::new(), false)
        }
    };
    let locked = state.rate_limiter.locked_student_ids(&session_id);
    let mut overview = state
        .db
        .call(move |conn| {
            queries::get_live_session_overview(
                conn,
                &session_id,
                server_running,
                &locked,
                &last_seen_map,
            )
        })
        .await?;
    overview.has_saved_quit_password = has_saved_quit_password;
    Ok(overview)
}

#[tauri::command]
pub async fn start_session(
    app: AppHandle,
    state: State<'_, AppState>,
    input: StartSessionInput,
) -> Result<LiveSessionOverview, AppError> {
    if state.runtime.lock().await.is_some() {
        return Err(AppError::Validation(
            "Server già attivo per un’altra sessione.".to_string(),
        ));
    }

    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    let port: u16 = settings
        .server_port
        .trim()
        .parse()
        .ok()
        .filter(|&p| p >= 1024)
        .unwrap_or(3847);

    let preferred_tunnel_provider = tunnel::TunnelProviderKind::parse(
        input
            .tunnel_provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&settings.tunnel_provider),
    );

    if input.network_mode == NetworkMode::Tunnel {
        if preferred_tunnel_provider == tunnel::TunnelProviderKind::Cloudflare
            && tunnel::resolve_cloudflared_binary(&settings.cloudflared_path).is_none()
        {
            let install_hint = if cfg!(target_os = "windows") {
                "Reinstalla SafeGrade, scegli provider Automatico/Tunnelmole oppure installa cloudflared (`winget install Cloudflare.cloudflared`)."
            } else {
                "Reinstalla SafeGrade, scegli provider Automatico/Tunnelmole oppure installa cloudflared (`brew install cloudflared`)."
            };
            return Err(AppError::Validation(format!(
                "Eseguibile cloudflared non trovato. {install_hint}"
            )));
        }
        if preferred_tunnel_provider == tunnel::TunnelProviderKind::LocalhostRun
            && tunnel::resolve_ssh_binary().is_none()
        {
            return Err(AppError::Validation(
                "Client OpenSSH (ssh) non trovato sul sistema. Scegli Automatico, Cloudflare o Tunnelmole."
                    .to_string(),
            ));
        }
    }

    let selected_lan_ip = if input.network_mode == NetworkMode::Lan {
        let chosen = input
            .lan_ip
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| {
                tunnel::list_lan_interfaces()
                    .into_iter()
                    .next()
                    .map(|i| i.ip)
            });
        let Some(ip_str) = chosen else {
            return Err(AppError::Validation(
                "Nessuna interfaccia LAN IPv4 attiva rilevata su questo computer.".to_string(),
            ));
        };
        if ip_str.parse::<Ipv4Addr>().is_err() {
            return Err(AppError::Validation(
                "Indirizzo IPv4 LAN non valido.".to_string(),
            ));
        }
        Some(ip_str)
    } else {
        None
    };

    let quit_pwd = input.seb_quit_password.trim().to_string();
    let input_for_db = input.clone();
    let session = state
        .db
        .call(move |conn| queries::create_session_with_submissions(conn, &input_for_db))
        .await?;

    let bind_ip = if input.network_mode == NetworkMode::Lan {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };
    let bind_addr = SocketAddr::new(bind_ip, port);

    let emit_app = app.clone();
    let last_seen = Arc::new(RwLock::new(HashMap::new()));
    let runtime_for_expire = Arc::clone(&state.runtime);
    let app_for_expire = app.clone();
    let on_auto_expire: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |expired_sid| {
        let rt_arc = Arc::clone(&runtime_for_expire);
        let app_emit = app_for_expire.clone();
        tauri::async_runtime::spawn(async move {
            let taken = {
                let mut guard = rt_arc.lock().await;
                if guard.as_ref().is_some_and(|rt| rt.session_id == expired_sid) {
                    guard.take()
                } else {
                    None
                }
            };
            if let Some(mut handle) = taken {
                handle.stop().await;
            }
            let _ = app_emit.emit("session-updated", expired_sid);
        });
    });

    let server_state = ServerState {
        db: state.db.clone(),
        data_dir: state.data_dir.clone(),
        rate_limiter: Arc::clone(&state.rate_limiter),
        runtime_dirs: state.runtime_dirs.clone(),
        heavy_runtime_semaphore: Arc::new(Semaphore::new(
            MAX_CONCURRENT_HEAVY_RUNTIME_DOWNLOADS,
        )),
        last_seen: Arc::clone(&last_seen),
        on_session_updated: Arc::new(move |sid| {
            let _ = emit_app.emit("session-updated", sid);
        }),
        on_auto_expire: Some(on_auto_expire),
    };

    let (bound_addr, shutdown_tx, server_task) =
        match server::start_exam_server(bind_addr, session.id.clone(), server_state).await {
            Ok(v) => v,
            Err(err) => {
                let sid = session.id.clone();
                let _ = state
                    .db
                    .call(move |conn| queries::delete_session(conn, &sid))
                    .await;
                return Err(err);
            }
        };

    let mut active_handle = ActiveServerHandle {
        session_id: session.id.clone(),
        shutdown_tx: Some(shutdown_tx),
        server_task: Some(server_task),
        tunnel_handle: None,
        seb_quit_password: quit_pwd.clone(),
        last_seen,
    };

    let mut startup_warning: Option<String> = None;
    let mut active_tunnel_provider_id = String::new();
    let access_url = match input.network_mode {
        NetworkMode::Tunnel => {
            match tunnel::start_tunnel_with_failover(
                preferred_tunnel_provider,
                &settings.cloudflared_path,
                &settings.cloudflared_protocol,
                bound_addr.port(),
                &session.session_token,
            )
            .await
            {
                Ok((handle, origin, provider, warning)) => {
                    active_handle.tunnel_handle = Some(handle);
                    active_tunnel_provider_id = provider.as_str().to_string();
                    startup_warning = warning;
                    format!("{origin}/exam/{}", session.session_token)
                }
                Err(err) => {
                    active_handle.stop().await;
                    let sid = session.id.clone();
                    let _ = state
                        .db
                        .call(move |conn| queries::delete_session(conn, &sid))
                        .await;
                    return Err(err);
                }
            }
        }
        NetworkMode::Lan => {
            let ip = selected_lan_ip.expect("checked above");
            format!("http://{ip}:{}/exam/{}", bound_addr.port(), session.session_token)
        }
        NetworkMode::Localhost => {
            format!("http://127.0.0.1:{}/exam/{}", bound_addr.port(), session.session_token)
        }
    };

    let seb_opts = seb::SebBuildOptions::from_kiosk_mode_str(&session.seb_kiosk_mode);
    let dict = match seb::build_seb_dict_with_options(&access_url, &quit_pwd, seb_opts) {
        Ok(d) => d,
        Err(err) => {
            active_handle.stop().await;
            let sid = session.id.clone();
            let _ = state
                .db
                .call(move |conn| queries::delete_session(conn, &sid))
                .await;
            return Err(err);
        }
    };
    let seb_config_key = seb::compute_seb_config_key(&dict);

    let sid = session.id.clone();
    let url_clone = access_url.clone();
    let key_clone = seb_config_key.clone();
    let provider_clone = active_tunnel_provider_id.clone();
    if let Err(err) = state
        .db
        .call(move |conn| {
            queries::update_session_network_and_seb(
                conn,
                &sid,
                &url_clone,
                &key_clone,
                &provider_clone,
            )
        })
        .await
    {
        active_handle.stop().await;
        let sid_close = session.id.clone();
        let _ = state
            .db
            .call(move |conn| queries::delete_session(conn, &sid_close))
            .await;
        return Err(err);
    }

    {
        let mut guard = state.runtime.lock().await;
        *guard = Some(active_handle);
    }

    let _ = app.emit("session-updated", &session.id);
    let mut overview = build_overview(&state, session.id).await?;
    overview.startup_warning = startup_warning;
    Ok(overview)
}

#[tauri::command]
pub async fn get_live_session_overview(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<LiveSessionOverview, AppError> {
    build_overview(&state, session_id).await
}

#[tauri::command]
pub async fn get_session_submissions(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<SubmissionRecord>, AppError> {
    state
        .db
        .call(move |conn| queries::list_session_submissions(conn, &session_id))
        .await
}

#[tauri::command]
pub async fn stop_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SessionRecord, AppError> {
    state.stop_active_runtime().await;
    let sid = session_id.clone();
    let closed = state
        .db
        .call(move |conn| queries::close_session(conn, &sid))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(closed)
}

#[tauri::command]
pub async fn delete_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    {
        let guard = state.runtime.lock().await;
        if guard
            .as_ref()
            .is_some_and(|rt| rt.session_id == session_id)
        {
            return Err(AppError::Validation(
                "Termina la sessione attiva prima di eliminarla.".to_string(),
            ));
        }
    }
    let sid = session_id.clone();
    state
        .db
        .call(move |conn| queries::delete_closed_session(conn, &sid))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(())
}

/// Returns the plaintext SEB quit password strictly via local Tauri IPC **only** while the
/// session is actively live in RAM (`I32`). Never persisted in SQLite (`I6`) or OS Keychain,
/// never exposed on Axum (`G1`), and immediately wiped as soon as the session stops or expires.
#[tauri::command]
pub async fn get_session_quit_password(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<String>, AppError> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Ok(None);
    }
    let guard = state.runtime.lock().await;
    if let Some(rt) = guard.as_ref().filter(|rt| rt.session_id == sid) {
        if !rt.seb_quit_password.trim().is_empty() {
            return Ok(Some(rt.seb_quit_password.clone()));
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn clear_session_quit_password(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Ok(());
    }
    let mut guard = state.runtime.lock().await;
    if let Some(rt) = guard.as_mut().filter(|rt| rt.session_id == sid) {
        rt.seb_quit_password.clear();
    }
    Ok(())
}

#[tauri::command]
pub async fn generate_seb_file(
    state: State<'_, AppState>,
    session_id: String,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation(
            "Percorso di salvataggio .seb non valido.".to_string(),
        ));
    }
    let internal = state
        .db
        .call(move |conn| queries::get_session_internal_by_id(conn, &session_id))
        .await?;
    let seb_opts = seb::SebBuildOptions::from_kiosk_mode_str(&internal.record.seb_kiosk_mode);
    let (xml, _key) = seb::generate_seb_plist_and_key_with_options(
        &internal.record.access_url,
        &internal.seb_quit_password,
        seb_opts,
    )?;
    std::fs::write(&target_path, xml)?;
    Ok(())
}

#[tauri::command]
pub async fn set_session_security_flags(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    require_seb_header: bool,
    allow_auto_reauth: bool,
) -> Result<SessionRecord, AppError> {
    let sid = session_id.clone();
    let updated = state
        .db
        .call(move |conn| {
            queries::set_session_security_flags(conn, &sid, require_seb_header, allow_auto_reauth)
        })
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(updated)
}

#[tauri::command]
pub async fn set_session_allowed_run_languages(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    allowed_run_languages: Vec<CodeLanguage>,
) -> Result<SessionRecord, AppError> {
    let sid = session_id.clone();
    let updated = state
        .db
        .call(move |conn| {
            queries::set_session_allowed_run_languages(conn, &sid, &allowed_run_languages)
        })
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(updated)
}

#[tauri::command]
pub async fn list_runtime_packs_status(
    state: State<'_, AppState>,
) -> Result<Vec<RuntimePackStatus>, AppError> {
    let dirs = state.runtime_dirs.clone();
    tokio::task::spawn_blocking(move || runtimes::list_runtime_packs_status(&dirs))
        .await
        .map_err(|e| AppError::Internal(format!("Task verifica compilatori interrotto: {e}")))
}

#[tauri::command]
pub async fn install_runtime_pack(
    app: AppHandle,
    state: State<'_, AppState>,
    pack_id: RuntimePackId,
) -> Result<RuntimePackStatus, AppError> {
    let dirs = state.runtime_dirs.clone();
    let app_prog = app.clone();
    let on_progress: Arc<dyn Fn(RuntimeInstallProgressEvent) + Send + Sync> = Arc::new(move |ev| {
        let _ = app_prog.emit("runtime-install-progress", ev);
    });
    runtimes::install_runtime_pack(dirs, pack_id, on_progress).await
}

#[tauri::command]
pub async fn remove_runtime_pack(
    state: State<'_, AppState>,
    pack_id: RuntimePackId,
) -> Result<Vec<RuntimePackStatus>, AppError> {
    let dirs = state.runtime_dirs.clone();
    tokio::task::spawn_blocking(move || {
        runtimes::remove_runtime_pack(&dirs, pack_id)?;
        Ok(runtimes::list_runtime_packs_status(&dirs))
    })
    .await
    .map_err(|e| AppError::Internal(format!("Task rimozione compilatore interrotto: {e}")))?
}

#[tauri::command]
pub async fn read_runtime_asset(
    state: State<'_, AppState>,
    pack_id: RuntimePackId,
    relative_path: String,
) -> Result<tauri::ipc::Response, AppError> {
    let dirs = state.runtime_dirs.clone();
    let (bytes, _ct) = tokio::task::spawn_blocking(move || {
        runtimes::read_runtime_asset_decompressed(&dirs, pack_id, &relative_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Task lettura runtime interrotto: {e}")))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn add_session_time(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    add_minutes: i64,
) -> Result<SessionRecord, AppError> {
    let sid = session_id.clone();
    let updated = state
        .db
        .call(move |conn| queries::add_session_time(conn, &sid, add_minutes))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(updated)
}

#[tauri::command]
pub async fn set_student_extra_time(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    submission_id: String,
    extra_minutes: i64,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::set_student_extra_time(conn, &submission_id, extra_minutes))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(())
}

#[tauri::command]
pub async fn approve_student_reauth(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    submission_id: String,
) -> Result<(), AppError> {
    let sub_id = submission_id.clone();
    let student_id_opt = state
        .db
        .call(move |conn| {
            queries::approve_student_reauth(conn, &sub_id)?;
            queries::get_submission_student_id(conn, &sub_id)
        })
        .await?;
    if let Some(stu_id) = student_id_opt {
        state.rate_limiter.clear_student_failures(&session_id, &stu_id);
    }
    let _ = app.emit("session-updated", &session_id);
    Ok(())
}

#[tauri::command]
pub async fn force_submit_student(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    submission_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::force_submit_student(conn, &submission_id))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(())
}

#[tauri::command]
pub async fn force_submit_all(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<usize, AppError> {
    let sid = session_id.clone();
    let count = state
        .db
        .call(move |conn| queries::force_submit_all(conn, &sid))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(count)
}

#[tauri::command]
pub async fn reopen_submission(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    submission_id: String,
) -> Result<(), AppError> {
    state
        .db
        .call(move |conn| queries::reopen_submission(conn, &submission_id))
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(())
}

#[tauri::command]
pub async fn preview_offline_submission(
    state: State<'_, AppState>,
    session_id: String,
    file_path: Option<String>,
    raw_json: Option<String>,
) -> Result<OfflineImportPreview, AppError> {
    let content = read_bounded_json_input(file_path, raw_json)?;
    state
        .db
        .call(move |conn| backup::preview_offline_submission(conn, &session_id, &content))
        .await
}

#[tauri::command]
pub async fn import_offline_submission(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    file_path: Option<String>,
    raw_json: Option<String>,
) -> Result<SubmissionRecord, AppError> {
    let content = read_bounded_json_input(file_path, raw_json)?;
    let sid = session_id.clone();
    let data_dir = state.data_dir.clone();
    let rec = state
        .db
        .call(move |conn| {
            backup::import_offline_submission_with_backup_dir(conn, &sid, &content, &data_dir)
        })
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(rec)
}

#[tauri::command]
pub async fn get_submission_detail(
    state: State<'_, AppState>,
    submission_id: String,
) -> Result<SubmissionDetailRecord, AppError> {
    state
        .db
        .call(move |conn| grading::get_submission_detail(conn, &submission_id))
        .await
}

#[tauri::command]
pub async fn update_question_grade(
    app: AppHandle,
    state: State<'_, AppState>,
    input: UpdateQuestionGradeInput,
) -> Result<SubmissionDetailRecord, AppError> {
    let detail = state
        .db
        .call(move |conn| grading::update_teacher_question_grade(conn, input))
        .await?;
    let _ = app.emit("session-updated", &detail.submission.session_id);
    Ok(detail)
}

#[tauri::command]
pub async fn finalize_submission_review(
    app: AppHandle,
    state: State<'_, AppState>,
    submission_id: String,
    feedback_summary: String,
) -> Result<SubmissionDetailRecord, AppError> {
    let detail = state
        .db
        .call(move |conn| grading::finalize_submission_review(conn, &submission_id, &feedback_summary))
        .await?;
    let _ = app.emit("session-updated", &detail.submission.session_id);
    Ok(detail)
}

async fn spawn_ai_grading_job(
    app: AppHandle,
    state: &AppState,
    session_id: String,
    provider: Option<String>,
    model: Option<String>,
    only_ungraded: bool,
) -> Result<(), AppError> {
    let cancel_token = {
        let mut guard = state.grading_cancel.lock().await;
        if guard.is_some() {
            return Err(AppError::Validation(
                "Una correzione AI è già in corso.".to_string(),
            ));
        }
        let tok = CancellationToken::new();
        *guard = Some(tok.clone());
        tok
    };

    let db = state.db.clone();
    let ollama_slot = Arc::clone(&state.ollama_child);
    let cancel_slot = Arc::clone(&state.grading_cancel);
    let app_prog = app.clone();
    let app_upd = app.clone();

    tokio::spawn(async move {
        let on_progress: Arc<dyn Fn(GradingProgressEvent) + Send + Sync> = Arc::new(move |ev| {
            let _ = app_prog.emit("grading-progress", ev);
        });
        let on_updated: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |sid| {
            let _ = app_upd.emit("session-updated", sid);
        });

        let _ = grading::run_ai_grading_job(
            db,
            ollama_slot,
            session_id,
            provider,
            model,
            only_ungraded,
            cancel_token,
            on_progress,
            on_updated,
        )
        .await;

        let mut guard = cancel_slot.lock().await;
        *guard = None;
    });

    Ok(())
}

#[tauri::command]
pub async fn run_ai_grading(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    provider: Option<String>,
    model: Option<String>,
    only_ungraded: bool,
) -> Result<(), AppError> {
    spawn_ai_grading_job(app, &state, session_id, provider, model, only_ungraded).await
}

#[tauri::command]
pub async fn run_ollama_grading(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    model: Option<String>,
    only_ungraded: bool,
) -> Result<(), AppError> {
    spawn_ai_grading_job(
        app,
        &state,
        session_id,
        Some("ollama".to_string()),
        model,
        only_ungraded,
    )
    .await
}

#[tauri::command]
pub async fn run_agy_grading(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    model: Option<String>,
    only_ungraded: bool,
) -> Result<(), AppError> {
    spawn_ai_grading_job(
        app,
        &state,
        session_id,
        Some("agy".to_string()),
        model,
        only_ungraded,
    )
    .await
}

#[tauri::command]
pub async fn list_ai_providers_status(
    state: State<'_, AppState>,
) -> Result<Vec<AiProviderStatusItem>, AppError> {
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    Ok(ai::list_ai_providers_status(&settings).await)
}

#[tauri::command]
pub async fn save_ai_api_key(
    provider_id: String,
    api_key: String,
) -> Result<SecretStatus, AppError> {
    let slot = SecretSlot::from_provider_id(&provider_id)?;
    secrets::save_api_key(slot, &api_key)
}

#[tauri::command]
pub async fn delete_ai_api_key(provider_id: String) -> Result<SecretStatus, AppError> {
    let slot = SecretSlot::from_provider_id(&provider_id)?;
    secrets::delete_api_key(slot)
}

#[tauri::command]
pub async fn test_ai_provider(
    state: State<'_, AppState>,
    provider_id: String,
) -> Result<AiProviderTestResult, AppError> {
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    ai::test_ai_provider(&settings, &state.ollama_child, &provider_id).await
}

#[tauri::command]
pub async fn setup_ollama_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    tier: String,
) -> Result<String, AppError> {
    let parsed_tier = ai::ollama_setup::OllamaProfileTier::from_str(&tier)?;
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    let cancel = CancellationToken::new();
    {
        let mut guard = state.ollama_setup_cancel.lock().await;
        if let Some(prev) = guard.replace(cancel.clone()) {
            prev.cancel();
        }
    }
    let app_prog = app.clone();
    let on_progress: Arc<dyn Fn(OllamaSetupProgressEvent) + Send + Sync> = Arc::new(move |ev| {
        let _ = app_prog.emit("ollama-setup-progress", ev);
    });

    let res = ai::ollama_setup::setup_ollama_profile(
        &state.ollama_child,
        &settings.ollama_url,
        parsed_tier,
        cancel,
        Some(on_progress),
    )
    .await;

    {
        let mut guard = state.ollama_setup_cancel.lock().await;
        *guard = None;
    }

    let created_model = res?;
    let model_for_db = created_model.clone();
    let _ = state
        .db
        .call(move |conn| queries::set_setting_key(conn, "ollama_model", &model_for_db))
        .await;
    Ok(created_model)
}

#[tauri::command]
pub async fn cancel_ollama_setup(state: State<'_, AppState>) -> Result<(), AppError> {
    let tok = {
        let mut guard = state.ollama_setup_cancel.lock().await;
        guard.take()
    };
    if let Some(t) = tok {
        t.cancel();
    }
    Ok(())
}

#[tauri::command]
pub async fn complete_onboarding(
    state: State<'_, AppState>,
    completed: bool,
) -> Result<(), AppError> {
    let val = if completed { "1" } else { "0" };
    state
        .db
        .call(move |conn| queries::set_setting_key(conn, "onboarding_completed", val))
        .await
}

#[tauri::command]
pub async fn launch_agy_login(state: State<'_, AppState>) -> Result<String, AppError> {
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    crate::agy::launch_agy_login(&settings.agy_path).await
}

#[tauri::command]
pub async fn cancel_ollama_grading(state: State<'_, AppState>) -> Result<(), AppError> {
    let tok_opt = state.grading_cancel.lock().await.clone();
    if let Some(tok) = tok_opt {
        tok.cancel();
    }
    Ok(())
}

#[tauri::command]
pub async fn export_antigravity_bundle(
    state: State<'_, AppState>,
    session_id: String,
    target_dir: String,
) -> Result<AntigravityExportSummary, AppError> {
    if target_dir.trim().is_empty() {
        return Err(AppError::Validation(
            "Seleziona una cartella valida per esportare il pacchetto Antigravity.".to_string(),
        ));
    }
    state
        .db
        .call(move |conn| {
            antigravity::export_antigravity_bundle(conn, &session_id, PathBuf::from(target_dir).as_path())
        })
        .await
}

#[tauri::command]
pub async fn preview_antigravity_grades(
    state: State<'_, AppState>,
    session_id: String,
    json_path: String,
) -> Result<AntigravityImportPreview, AppError> {
    if json_path.trim().is_empty() {
        return Err(AppError::Validation("Seleziona il file valutazioni.json.".to_string()));
    }
    state
        .db
        .call(move |conn| {
            antigravity::preview_antigravity_grades(conn, &session_id, PathBuf::from(json_path).as_path())
        })
        .await
}

#[tauri::command]
pub async fn import_antigravity_grades(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    json_path: String,
    overwrite_reviewed: bool,
) -> Result<AntigravityImportResult, AppError> {
    if json_path.trim().is_empty() {
        return Err(AppError::Validation("Seleziona il file valutazioni.json.".to_string()));
    }
    let sid = session_id.clone();
    let res = state
        .db
        .call(move |conn| {
            antigravity::import_antigravity_grades(
                conn,
                &sid,
                PathBuf::from(json_path).as_path(),
                overwrite_reviewed,
            )
        })
        .await?;
    let _ = app.emit("session-updated", &session_id);
    Ok(res)
}

#[tauri::command]
pub async fn export_excel(
    state: State<'_, AppState>,
    session_id: String,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation("Percorso file Excel non valido.".to_string()));
    }
    state
        .db
        .call(move |conn| excel::export_excel(conn, &session_id, PathBuf::from(target_path).as_path()))
        .await
}

#[tauri::command]
pub async fn export_feedback_html(
    state: State<'_, AppState>,
    session_id: String,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation("Percorso file HTML non valido.".to_string()));
    }
    state
        .db
        .call(move |conn| {
            excel::export_feedback_html(conn, &session_id, PathBuf::from(target_path).as_path())
        })
        .await
}

#[tauri::command]
pub async fn export_submission_docx(
    state: State<'_, AppState>,
    submission_id: String,
    target_path: String,
) -> Result<(), AppError> {
    if target_path.trim().is_empty() {
        return Err(AppError::Validation(
            "Percorso file .docx non valido.".to_string(),
        ));
    }
    state
        .db
        .call(move |conn| {
            docx_export::export_submission_docx(
                conn,
                &submission_id,
                PathBuf::from(target_path).as_path(),
            )
        })
        .await
}

#[tauri::command]
pub async fn export_submission_markdown(
    state: State<'_, AppState>,
    submission_id: String,
    target_path: Option<String>,
) -> Result<String, AppError> {
    state
        .db
        .call(move |conn| {
            let path_opt = target_path
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from);
            docx_export::export_submission_markdown(conn, &submission_id, path_opt.as_deref())
        })
        .await
}

#[tauri::command]
pub async fn export_session_submissions_batch(
    state: State<'_, AppState>,
    session_id: String,
    target_dir: String,
    format: String,
) -> Result<ClassDocExportSummary, AppError> {
    if target_dir.trim().is_empty() {
        return Err(AppError::Validation(
            "Seleziona una cartella valida per l’esportazione della classe.".to_string(),
        ));
    }
    state
        .db
        .call(move |conn| {
            docx_export::export_session_submissions_batch(
                conn,
                &session_id,
                PathBuf::from(target_dir).as_path(),
                &format,
            )
        })
        .await
}

#[tauri::command]
pub async fn check_environment_status(
    state: State<'_, AppState>,
) -> Result<EnvironmentStatus, AppError> {
    let settings = state.db.call(|conn| queries::get_settings(conn)).await?;
    let cf = tunnel::resolve_cloudflared_info(&settings.cloudflared_path);
    let ssh_bin = tunnel::resolve_ssh_binary();
    let ollama_installed = ai_author::resolve_ollama_binary().is_some();
    let (ollama_res, agy_status) = tokio::join!(
        grading::list_ollama_models(&settings.ollama_url),
        crate::agy::check_agy_status(&settings.agy_path),
    );
    let (ollama_reachable, ollama_models, ollama_error) = match ollama_res {
        Ok(models) => (true, models, None),
        Err(err) => {
            if ollama_installed && ai_author::is_loopback_ollama_url(&settings.ollama_url) {
                let disk_models = ai_author::list_installed_ollama_models_from_disk();
                (false, disk_models, None)
            } else {
                (false, Vec::new(), Some(err.to_string()))
            }
        }
    };

    Ok(EnvironmentStatus {
        platform: crate::platform::current_os().to_string(),
        cloudflared_found: cf.is_some(),
        cloudflared_path: cf.as_ref().map(|r| r.path.display().to_string()),
        cloudflared_source: cf.as_ref().map(|r| r.source.as_str().to_string()),
        ssh_available: ssh_bin.is_some(),
        ssh_path: ssh_bin.as_ref().map(|p| p.display().to_string()),
        agy_found: agy_status.found,
        agy_path: agy_status.path,
        agy_authenticated: agy_status.authenticated,
        agy_account: agy_status.account,
        agy_models: agy_status.models,
        agy_error: agy_status.error,
        ollama_installed,
        ollama_reachable,
        ollama_url: settings.ollama_url,
        ollama_models,
        ollama_error,
    })
}
