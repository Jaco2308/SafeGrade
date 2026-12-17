pub mod agy;
pub mod ai;
pub mod ai_author;
pub mod antigravity;
pub mod assets;
pub mod backup;
pub mod commands;
pub mod db;
pub mod docx_export;
pub mod error;
pub mod excel;
pub mod grading;
pub mod importer;
pub mod models;
pub mod pin_export;
pub mod platform;
pub mod runtimes;
pub mod seb;
pub mod secrets;
pub mod server;
pub mod tunnel;

use std::sync::Arc;

use tauri::{Manager, RunEvent};
use tokio::sync::Mutex;

use commands::AppState;
use db::Database;
use server::rate_limit::RateLimiter;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("sgpreview", |_ctx, _req| {
            tauri::http::Response::builder()
                .status(200)
                .header("content-type", "text/html; charset=utf-8")
                .header("content-security-policy", server::routes::PREVIEW_HOST_CSP)
                .header("x-content-type-options", "nosniff")
                .header("cache-control", "no-store")
                .body(server::routes::PREVIEW_HOST_HTML.as_bytes().to_vec())
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
        })
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let resource_dir = app.path().resource_dir().ok();
            let runtime_dirs = runtimes::RuntimeDirs::new(&data_dir, resource_dir.as_deref());
            let db_path = data_dir.join("safegrade.db");
            let db = Database::open_path(&db_path)
                .map_err(|e| -> Box<dyn std::error::Error> { Box::new(e) })?;
            let _ = secrets::purge_legacy_seb_quit_slot();
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                pin_export::cleanup_stale_print_files(&cache_dir);
            }
            app.manage(AppState {
                db,
                data_dir,
                rate_limiter: Arc::new(RateLimiter::new()),
                runtime_dirs,
                runtime: Arc::new(Mutex::new(None)),
                ollama_child: Arc::new(Mutex::new(None)),
                grading_cancel: Arc::new(Mutex::new(None)),
                ai_author_cancel: Arc::new(Mutex::new(None)),
                ollama_setup_cancel: Arc::new(Mutex::new(None)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_classes,
            commands::create_class,
            commands::delete_class,
            commands::list_students,
            commands::create_student,
            commands::update_student,
            commands::import_students,
            commands::regenerate_student_pin,
            commands::regenerate_class_pins,
            commands::delete_student,
            commands::open_class_pins_print_sheet,
            commands::export_class_pins_docx,
            commands::list_exams,
            commands::get_exam,
            commands::save_exam,
            commands::duplicate_exam,
            commands::delete_exam,
            commands::export_exam_markdown,
            commands::export_exam_docx,
            commands::upload_exam_asset,
            commands::list_exam_assets,
            commands::read_exam_asset,
            commands::read_session_asset,
            commands::delete_exam_asset,
            commands::extract_document_text,
            commands::preview_exam_import,
            commands::generate_exam_with_ai,
            commands::cancel_ai_authoring,
            commands::unload_ollama_models,
            commands::get_ai_import_profile,
            commands::save_ai_import_profile,
            commands::export_ai_training_dataset,
            commands::preview_grid_import,
            commands::get_ai_prompt_template,
            commands::list_sessions,
            commands::get_active_session,
            commands::get_settings,
            commands::update_settings,
            commands::get_network_interfaces,
            commands::start_session,
            commands::get_live_session_overview,
            commands::get_session_submissions,
            commands::stop_session,
            commands::delete_session,
            commands::get_session_quit_password,
            commands::clear_session_quit_password,
            commands::generate_seb_file,
            commands::set_session_security_flags,
            commands::set_session_allowed_run_languages,
            commands::list_runtime_packs_status,
            commands::install_runtime_pack,
            commands::remove_runtime_pack,
            commands::read_runtime_asset,
            commands::add_session_time,
            commands::set_student_extra_time,
            commands::approve_student_reauth,
            commands::force_submit_student,
            commands::force_submit_all,
            commands::reopen_submission,
            commands::preview_offline_submission,
            commands::import_offline_submission,
            commands::get_submission_detail,
            commands::update_question_grade,
            commands::finalize_submission_review,
            commands::run_ai_grading,
            commands::run_ollama_grading,
            commands::run_agy_grading,
            commands::cancel_ollama_grading,
            commands::list_ai_providers_status,
            commands::save_ai_api_key,
            commands::delete_ai_api_key,
            commands::test_ai_provider,
            commands::setup_ollama_profile,
            commands::cancel_ollama_setup,
            commands::complete_onboarding,
            commands::launch_agy_login,
            commands::export_antigravity_bundle,
            commands::preview_antigravity_grades,
            commands::import_antigravity_grades,
            commands::export_excel,
            commands::export_feedback_html,
            commands::export_submission_docx,
            commands::export_submission_markdown,
            commands::export_session_submissions_batch,
            commands::check_environment_status,
        ])
        .build(tauri::generate_context!())
        .expect("Errore durante il build di SafeGrade");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            tauri::async_runtime::block_on(async {
                state.stop_active_runtime().await;
            });
        }
    });
}
