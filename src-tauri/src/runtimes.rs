use std::collections::HashMap;
use std::fs::File;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use brotli::{CompressorWriter, Decompressor};
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};

use crate::error::AppError;
use crate::models::{RuntimeInstallProgressEvent, RuntimePackId, RuntimePackStatus};

const MAX_DOWNLOAD_ARCHIVE_BYTES: u64 = 60 * 1024 * 1024;
const MAX_EXTRACTED_FILE_BYTES: u64 = 96 * 1024 * 1024;
const MAX_DECOMPRESSED_IPC_BYTES: usize = 96 * 1024 * 1024;
const HEAVY_FILE_THRESHOLD_BYTES: u64 = 1024 * 1024;

const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &[
    "registry.npmjs.org",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

#[derive(Debug, Clone, Copy)]
pub struct RuntimeAssetSpec {
    pub relative_path: &'static str,
    pub content_type: &'static str,
    pub tar_source_path: Option<&'static str>,
}

#[derive(Debug, Clone, Copy)]
pub struct RuntimePackSpec {
    pub id: RuntimePackId,
    pub label: &'static str,
    pub version: &'static str,
    pub bundled: bool,
    pub download_url: Option<&'static str>,
    pub download_sha256: Option<&'static str>,
    pub estimated_compressed_bytes: u64,
    pub assets: &'static [RuntimeAssetSpec],
}

pub const RUNTIME_PACK_SPECS: &[RuntimePackSpec] = &[
    RuntimePackSpec {
        id: RuntimePackId::Quickjs,
        label: "JavaScript (QuickJS-WASM)",
        version: "0.32.0",
        bundled: true,
        download_url: None,
        download_sha256: None,
        estimated_compressed_bytes: 220 * 1024,
        assets: &[RuntimeAssetSpec {
            relative_path: "emscripten-module.wasm",
            content_type: "application/wasm",
            tar_source_path: Some("package/dist/emscripten-module.wasm"),
        }],
    },
    RuntimePackSpec {
        id: RuntimePackId::Sqlite,
        label: "SQL (SQLite-WASM)",
        version: "3.55.0",
        bundled: true,
        download_url: None,
        download_sha256: None,
        estimated_compressed_bytes: 390 * 1024,
        assets: &[RuntimeAssetSpec {
            relative_path: "sqlite3.wasm",
            content_type: "application/wasm",
            tar_source_path: Some("package/dist/sqlite3.wasm"),
        }],
    },
    RuntimePackSpec {
        id: RuntimePackId::Php,
        label: "PHP 8.3 + MySQL-compat (mysqli / PDO)",
        version: "8.3.37 / wp-sqlite 3.2.1",
        bundled: true,
        download_url: None,
        download_sha256: None,
        estimated_compressed_bytes: 5_900 * 1024,
        assets: &[
            RuntimeAssetSpec {
                relative_path: "php_8_3.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/asyncify/8_3_37/php_8_3.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "mysql-on-sqlite.json",
                content_type: "application/json; charset=utf-8",
                tar_source_path: None,
            },
        ],
    },
    RuntimePackSpec {
        id: RuntimePackId::Python,
        label: "Python 3.13 (Pyodide + sqlite3)",
        version: "0.29.5",
        bundled: true,
        download_url: None,
        download_sha256: None,
        estimated_compressed_bytes: 5_300 * 1024,
        assets: &[
            RuntimeAssetSpec {
                relative_path: "pyodide.asm.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/pyodide.asm.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "python_stdlib.zip",
                content_type: "application/zip",
                tar_source_path: Some("package/python_stdlib.zip"),
            },
            RuntimeAssetSpec {
                relative_path: "pyodide-lock.json",
                content_type: "application/json; charset=utf-8",
                tar_source_path: Some("package/pyodide-lock.json"),
            },
            RuntimeAssetSpec {
                relative_path: "sqlite3-1.0.0-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
                content_type: "application/octet-stream",
                tar_source_path: None,
            },
        ],
    },
    RuntimePackSpec {
        id: RuntimePackId::Java,
        label: "Java (OpenJDK javac + TeaVM WasmGC)",
        version: "0.1.0",
        bundled: false,
        download_url: Some(
            "https://registry.npmjs.org/@live-codes/java-wasm/-/java-wasm-0.1.0.tgz",
        ),
        download_sha256: Some(
            "885006c6a8f97cb90e93bf37498d4b16ca4f386731f9f8b5f08898e5b6c37de0",
        ),
        estimated_compressed_bytes: 4_500 * 1024,
        assets: &[
            RuntimeAssetSpec {
                relative_path: "compiler.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/dist/teavm/compiler.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "compile-classlib-teavm.bin",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/dist/teavm/compile-classlib-teavm.bin"),
            },
            RuntimeAssetSpec {
                relative_path: "runtime-classlib-teavm.bin",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/dist/teavm/runtime-classlib-teavm.bin"),
            },
        ],
    },
    RuntimePackSpec {
        id: RuntimePackId::Clang,
        label: "C / C++ (Clang + LLD + WASI sysroot)",
        version: "22.0.0-yowasp",
        bundled: false,
        download_url: Some(
            "https://registry.npmjs.org/@yowasp/clang/-/clang-22.0.0-git20695-13.tgz",
        ),
        download_sha256: Some(
            "1fb5582be2ef27b0d2452ea5972b59bbc64b6cbbf99c33c4ac3510c60f3f56d6",
        ),
        estimated_compressed_bytes: 20_500 * 1024,
        assets: &[
            RuntimeAssetSpec {
                relative_path: "llvm-resources.tar",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/gen/llvm-resources.tar"),
            },
            RuntimeAssetSpec {
                relative_path: "llvm.core.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/gen/llvm.core.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "llvm.core2.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/gen/llvm.core2.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "llvm.core3.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/gen/llvm.core3.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "llvm.core4.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/gen/llvm.core4.wasm"),
            },
        ],
    },
    RuntimePackSpec {
        id: RuntimePackId::CPosix,
        label: "C POSIX / Processi (v86 Linux + musl + TinyCC)",
        version: "1.0.0",
        bundled: false,
        download_url: Some(
            "https://github.com/Jaco2308/SafeGrade/releases/download/runtime-c-posix-v1/safegrade-c-posix-v1.tgz",
        ),
        download_sha256: Some(
            "d173e88bf8ce968ff4c883dafed56b3ebc1874898c02b23c00b3c130bfe4d8cf",
        ),
        estimated_compressed_bytes: 8_307_423,
        assets: &[
            RuntimeAssetSpec {
                relative_path: "v86.wasm",
                content_type: "application/wasm",
                tar_source_path: Some("package/v86.wasm"),
            },
            RuntimeAssetSpec {
                relative_path: "seabios.bin",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/seabios.bin"),
            },
            RuntimeAssetSpec {
                relative_path: "vgabios.bin",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/vgabios.bin"),
            },
            RuntimeAssetSpec {
                relative_path: "bzImage",
                content_type: "application/octet-stream",
                tar_source_path: Some("package/bzImage"),
            },
            RuntimeAssetSpec {
                relative_path: "initramfs.cpio.gz",
                content_type: "application/gzip",
                tar_source_path: Some("package/initramfs.cpio.gz"),
            },
        ],
    },
];

/// Explicit runtime storage roots injected at startup (no ambient or `debug_assertions` fallbacks).
#[derive(Debug, Clone)]
pub struct RuntimeDirs {
    pub user_runtimes_dir: PathBuf,
    pub bundled_roots: Vec<PathBuf>,
}

impl RuntimeDirs {
    pub fn new(app_data_dir: &Path, resource_dir: Option<&Path>) -> Self {
        let mut bundled_roots = Vec::new();
        if let Some(res) = resource_dir {
            bundled_roots.push(res.join("runtimes"));
            bundled_roots.push(res.join("resources").join("runtimes"));
        }
        Self {
            user_runtimes_dir: app_data_dir.join("runtimes"),
            bundled_roots,
        }
    }
}

pub struct OpenedRuntimeAsset {
    pub br_bytes: Vec<u8>,
    pub content_type: &'static str,
    pub is_heavy: bool,
}

pub fn pack_spec(id: RuntimePackId) -> &'static RuntimePackSpec {
    RUNTIME_PACK_SPECS
        .iter()
        .find(|p| p.id == id)
        .expect("all RuntimePackId variants must be present in RUNTIME_PACK_SPECS")
}

/// Validates that `relative_path` is strictly an allowlisted file in `pack` with no traversal,
/// drive prefix, backslash, null byte, or `.map` suffix (`I21`).
pub fn lookup_allowed_asset(
    pack_id: RuntimePackId,
    relative_path: &str,
) -> Option<&'static RuntimeAssetSpec> {
    let trimmed = relative_path.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.ends_with(".map")
    {
        return None;
    }

    let p = Path::new(trimmed);
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return None,
        }
    }

    pack_spec(pack_id)
        .assets
        .iter()
        .find(|a| a.relative_path == trimmed)
}

fn candidate_pack_roots(dirs: &RuntimeDirs, pack_id: RuntimePackId) -> Vec<(PathBuf, &'static str)> {
    let mut out = Vec::with_capacity(1 + dirs.bundled_roots.len());
    out.push((dirs.user_runtimes_dir.join(pack_id.as_str()), "downloaded"));
    for root in &dirs.bundled_roots {
        out.push((root.join(pack_id.as_str()), "bundled"));
    }
    out
}

/// Opens a regular, non-symlink `.br` file once and validates its open descriptor metadata (`I21`).
fn read_non_symlink_regular_file(path: &Path) -> Result<Option<Vec<u8>>, AppError> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(AppError::Io(e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(AppError::Validation(
            "File runtime non valido (symlink o tipo non regolare rifiutato).".to_string(),
        ));
    }

    let file = File::open(path)?;
    let fd_meta = file.metadata()?;
    if !fd_meta.is_file() || fd_meta.len() > MAX_DOWNLOAD_ARCHIVE_BYTES {
        return Err(AppError::Validation(
            "File runtime non regolare o oltre il limite consentito.".to_string(),
        ));
    }

    let mut buf = Vec::with_capacity(fd_meta.len() as usize);
    file.take(MAX_DOWNLOAD_ARCHIVE_BYTES + 1)
        .read_to_end(&mut buf)?;
    if (buf.len() as u64) > MAX_DOWNLOAD_ARCHIVE_BYTES {
        return Err(AppError::Validation(
            "File runtime oltre il limite di sicurezza.".to_string(),
        ));
    }
    Ok(Some(buf))
}

/// Opens a verified pre-compressed (`.br`) runtime asset using the closed manifest allowlist.
pub fn open_verified_runtime_asset(
    dirs: &RuntimeDirs,
    pack_id: RuntimePackId,
    relative_path: &str,
) -> Result<OpenedRuntimeAsset, AppError> {
    let asset = lookup_allowed_asset(pack_id, relative_path)
        .ok_or_else(|| AppError::NotFound("File runtime non presente nel manifest.".to_string()))?;

    let br_name = format!("{}.br", asset.relative_path);
    for (pack_dir, _src) in candidate_pack_roots(dirs, pack_id) {
        let candidate = pack_dir.join(&br_name);
        if let Some(bytes) = read_non_symlink_regular_file(&candidate)? {
            let is_heavy = (bytes.len() as u64) >= HEAVY_FILE_THRESHOLD_BYTES;
            return Ok(OpenedRuntimeAsset {
                br_bytes: bytes,
                content_type: asset.content_type,
                is_heavy,
            });
        }
    }

    Err(AppError::NotFound(format!(
        "Pacchetto compilatore '{}' non installato. Scaricalo da Impostazioni.",
        pack_id.as_str()
    )))
}

pub fn decompress_brotli_bounded(br_bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let mut decoder = Decompressor::new(Cursor::new(br_bytes), 4096);
    let mut out = Vec::new();
    let mut limited = (&mut decoder).take((MAX_DECOMPRESSED_IPC_BYTES + 1) as u64);
    limited.read_to_end(&mut out)?;
    if out.len() > MAX_DECOMPRESSED_IPC_BYTES {
        return Err(AppError::Validation(
            "File runtime decompresso oltre il limite consentito.".to_string(),
        ));
    }
    Ok(out)
}

/// Reads and decompresses a manifest-allowlisted runtime asset for offline teacher IPC execution.
pub fn read_runtime_asset_decompressed(
    dirs: &RuntimeDirs,
    pack_id: RuntimePackId,
    relative_path: &str,
) -> Result<(Vec<u8>, &'static str), AppError> {
    let opened = open_verified_runtime_asset(dirs, pack_id, relative_path)?;
    let plain = decompress_brotli_bounded(&opened.br_bytes)?;
    Ok((plain, opened.content_type))
}

pub fn list_runtime_packs_status(dirs: &RuntimeDirs) -> Vec<RuntimePackStatus> {
    RUNTIME_PACK_SPECS
        .iter()
        .map(|spec| {
            let mut installed = false;
            let mut source = "missing".to_string();
            let mut total_bytes = 0u64;
            let mut error: Option<String> = None;

            for (pack_dir, src_label) in candidate_pack_roots(dirs, spec.id) {
                let mut all_ok = true;
                let mut dir_bytes = 0u64;
                for asset in spec.assets {
                    let path = pack_dir.join(format!("{}.br", asset.relative_path));
                    match std::fs::symlink_metadata(&path) {
                        Ok(m) if !m.file_type().is_symlink() && m.is_file() => {
                            dir_bytes = dir_bytes.saturating_add(m.len());
                        }
                        Ok(_) => {
                            all_ok = false;
                            error = Some("File non valido nella cartella runtime.".to_string());
                            break;
                        }
                        Err(_) => {
                            all_ok = false;
                            break;
                        }
                    }
                }
                if all_ok {
                    installed = true;
                    source = src_label.to_string();
                    total_bytes = dir_bytes;
                    error = None;
                    break;
                }
            }

            RuntimePackStatus {
                id: spec.id,
                label: spec.label.to_string(),
                languages: spec.id.languages().to_vec(),
                bundled: spec.bundled,
                installed,
                source,
                compressed_bytes: if installed {
                    total_bytes
                } else {
                    spec.estimated_compressed_bytes
                },
                version: spec.version.to_string(),
                error,
            }
        })
        .collect()
}

/// Verifies that a download or redirect URL is strictly HTTPS on the pinned host allowlist (`I21`).
pub fn is_allowed_download_url(url: &reqwest::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    ALLOWED_DOWNLOAD_HOSTS
        .iter()
        .any(|allowed| host.eq_ignore_ascii_case(allowed))
}

/// Verifies `tgz_bytes` against `expected_sha256`, extracts ONLY manifest-allowlisted files
/// (anti-ZIP-slip / anti-symlink), pre-compresses each to `.br`, and atomically installs them.
pub fn verify_and_install_tgz_pack(
    dirs: &RuntimeDirs,
    pack_id: RuntimePackId,
    tgz_bytes: &[u8],
    expected_sha256: &str,
) -> Result<RuntimePackStatus, AppError> {
    let spec = pack_spec(pack_id);
    if (tgz_bytes.len() as u64) > MAX_DOWNLOAD_ARCHIVE_BYTES {
        return Err(AppError::Validation(
            "Archivio runtime oltre il limite massimo di 60 MB.".to_string(),
        ));
    }

    let actual_sha256 = hex::encode(Sha256::digest(tgz_bytes));
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
        return Err(AppError::Validation(format!(
            "Verifica SHA-256 fallita per il pacchetto {}: archivio alterato o corrotto.",
            pack_id.as_str()
        )));
    }

    let mut wanted_by_tar_path: HashMap<&str, &RuntimeAssetSpec> = HashMap::new();
    for asset in spec.assets {
        if let Some(src) = asset.tar_source_path {
            wanted_by_tar_path.insert(src, asset);
        }
    }

    let mut extracted: HashMap<&'static str, Vec<u8>> = HashMap::new();
    let gz = GzDecoder::new(Cursor::new(tgz_bytes));
    let mut archive = tar::Archive::new(gz);
    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let entry_path = entry.path()?.to_string_lossy().replace('\\', "/");
        let normalized = entry_path.trim_start_matches("./");
        if normalized.contains("..") || normalized.starts_with('/') {
            continue;
        }
        let Some(&asset) = wanted_by_tar_path.get(normalized) else {
            continue;
        };
        let declared_size = entry.size();
        if declared_size > MAX_EXTRACTED_FILE_BYTES {
            return Err(AppError::Validation(format!(
                "Voce {} supera il limite massimo consentito.",
                asset.relative_path
            )));
        }
        let mut plain = Vec::with_capacity(declared_size.min(4 * 1024 * 1024) as usize);
        (&mut entry)
            .take(MAX_EXTRACTED_FILE_BYTES + 1)
            .read_to_end(&mut plain)?;
        if (plain.len() as u64) > MAX_EXTRACTED_FILE_BYTES {
            return Err(AppError::Validation(format!(
                "Voce {} supera il limite massimo consentito.",
                asset.relative_path
            )));
        }
        extracted.insert(asset.relative_path, plain);
    }

    for asset in spec.assets {
        if !extracted.contains_key(asset.relative_path) {
            return Err(AppError::Validation(format!(
                "File atteso '{}' mancante nell’archivio scaricato.",
                asset.relative_path
            )));
        }
    }

    std::fs::create_dir_all(&dirs.user_runtimes_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            &dirs.user_runtimes_dir,
            std::fs::Permissions::from_mode(0o700),
        )?;
    }

    let stage_dir = dirs
        .user_runtimes_dir
        .join(format!(".staging-{}-{}", pack_id.as_str(), uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&stage_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stage_dir, std::fs::Permissions::from_mode(0o700))?;
    }

    let write_result: Result<(), AppError> = (|| {
        for asset in spec.assets {
            let plain = extracted
                .get(asset.relative_path)
                .ok_or_else(|| AppError::Internal("Voce estratta mancante.".to_string()))?;
            let out_path = stage_dir.join(format!("{}.br", asset.relative_path));
            let file = File::create(&out_path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(0o600))?;
            }
            let mut encoder = CompressorWriter::new(file, 4096, 5, 22);
            encoder.write_all(plain)?;
            encoder.flush()?;
        }
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = std::fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let final_dir = dirs.user_runtimes_dir.join(pack_id.as_str());
    if final_dir.exists() {
        std::fs::remove_dir_all(&final_dir)?;
    }
    std::fs::rename(&stage_dir, &final_dir)?;

    list_runtime_packs_status(dirs)
        .into_iter()
        .find(|s| s.id == pack_id)
        .ok_or_else(|| AppError::Internal("Stato pacchetto non trovato dopo l’installazione.".into()))
}

/// Downloads an optional runtime pack (`clang` or `java`) over HTTPS with strict redirect allowlist,
/// verifies its pinned SHA-256 checksum, and installs it into `app_data_dir/runtimes/<pack>/`.
pub async fn install_runtime_pack(
    dirs: RuntimeDirs,
    pack_id: RuntimePackId,
    on_progress: Arc<dyn Fn(RuntimeInstallProgressEvent) + Send + Sync>,
) -> Result<RuntimePackStatus, AppError> {
    let spec = pack_spec(pack_id);
    if spec.bundled {
        return Err(AppError::Validation(
            "Questo compilatore è già integrato nell’applicazione.".to_string(),
        ));
    }
    let url = spec.download_url.ok_or_else(|| {
        AppError::Internal("URL di download mancante nel manifest runtime.".to_string())
    })?;
    let expected_sha256 = spec.download_sha256.ok_or_else(|| {
        AppError::Internal("SHA-256 mancante nel manifest runtime.".to_string())
    })?;

    on_progress(RuntimeInstallProgressEvent {
        pack_id,
        stage: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes: Some(spec.estimated_compressed_bytes),
        message: format!("Download {}…", spec.label),
    });

    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("Troppi redirect durante il download del compilatore.")
        } else if !is_allowed_download_url(attempt.url()) {
            attempt.error("Redirect verso host non consentito bloccato.")
        } else {
            attempt.follow()
        }
    });

    let client = reqwest::Client::builder()
        .redirect(redirect_policy)
        .timeout(std::time::Duration::from_secs(300))
        .user_agent("SafeGrade/0.1")
        .build()
        .map_err(|e| AppError::Internal(format!("Client HTTP download non inizializzato: {e}")))?;

    let initial_url = reqwest::Url::parse(url)
        .map_err(|e| AppError::Internal(format!("URL manifest non valido: {e}")))?;
    if !is_allowed_download_url(&initial_url) {
        return Err(AppError::Validation(
            "Host di download non presente nella allowlist di sicurezza.".to_string(),
        ));
    }

    let mut resp = client
        .get(initial_url)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Download fallito ({e}). Verifica la connessione internet.")))?;

    if !resp.status().is_success() {
        return Err(AppError::Internal(format!(
            "Il server ha risposto HTTP {} durante il download di {}.",
            resp.status(),
            pack_id.as_str()
        )));
    }

    let total_bytes = resp.content_length();
    if let Some(len) = total_bytes {
        if len > MAX_DOWNLOAD_ARCHIVE_BYTES {
            return Err(AppError::Validation(
                "Archivio remoto supera il limite di sicurezza di 60 MB.".to_string(),
            ));
        }
    }

    let mut downloaded: Vec<u8> = Vec::with_capacity(
        total_bytes
            .unwrap_or(spec.estimated_compressed_bytes)
            .min(MAX_DOWNLOAD_ARCHIVE_BYTES) as usize,
    );
    let mut last_reported = 0u64;

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| AppError::Internal(format!("Errore rete durante il download: {e}")))?
    {
        if (downloaded.len() as u64).saturating_add(chunk.len() as u64) > MAX_DOWNLOAD_ARCHIVE_BYTES
        {
            return Err(AppError::Validation(
                "Download interrotto: dimensione oltre il limite di sicurezza di 60 MB."
                    .to_string(),
            ));
        }
        downloaded.extend_from_slice(&chunk);
        let cur = downloaded.len() as u64;
        if cur.saturating_sub(last_reported) >= 256 * 1024 {
            last_reported = cur;
            on_progress(RuntimeInstallProgressEvent {
                pack_id,
                stage: "downloading".to_string(),
                downloaded_bytes: cur,
                total_bytes,
                message: format!("Download {}…", spec.label),
            });
        }
    }

    on_progress(RuntimeInstallProgressEvent {
        pack_id,
        stage: "verifying".to_string(),
        downloaded_bytes: downloaded.len() as u64,
        total_bytes: Some(downloaded.len() as u64),
        message: "Verifica integrità SHA-256 e compressione locale…".to_string(),
    });

    let status = tokio::task::spawn_blocking(move || {
        verify_and_install_tgz_pack(&dirs, pack_id, &downloaded, expected_sha256)
    })
    .await
    .map_err(|e| AppError::Internal(format!("Task installazione interrotto: {e}")))??;

    on_progress(RuntimeInstallProgressEvent {
        pack_id,
        stage: "ready".to_string(),
        downloaded_bytes: status.compressed_bytes,
        total_bytes: Some(status.compressed_bytes),
        message: format!("{} pronto offline.", spec.label),
    });

    Ok(status)
}

pub fn remove_runtime_pack(dirs: &RuntimeDirs, pack_id: RuntimePackId) -> Result<(), AppError> {
    if pack_spec(pack_id).bundled {
        return Err(AppError::Validation(
            "I compilatori integrati nell’app non possono essere rimossi.".to_string(),
        ));
    }
    let dir = dirs.user_runtimes_dir.join(pack_id.as_str());
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;

    fn write_br_file(path: &Path, content: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let file = File::create(path).unwrap();
        let mut enc = CompressorWriter::new(file, 4096, 4, 22);
        enc.write_all(content).unwrap();
        enc.flush().unwrap();
    }

    #[test]
    fn test_runtime_manifest_blocks_path_traversal_and_symlinks() {
        // Allowlist blocks traversal, rooted paths, backslashes, .map, and unknown names.
        for bad in [
            "../safegrade.db",
            "../../etc/passwd",
            "/etc/passwd",
            "emscripten-module.wasm.map",
            "foo\\bar.wasm",
            "emscripten-module.wasm\0.txt",
            "unknown.wasm",
        ] {
            assert!(
                lookup_allowed_asset(RuntimePackId::Quickjs, bad).is_none(),
                "expected reject for {bad}"
            );
        }
        assert!(lookup_allowed_asset(RuntimePackId::Quickjs, "emscripten-module.wasm").is_some());

        // Symlink inside runtime dir must be refused.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir = tempfile::tempdir().unwrap();
            let dirs = RuntimeDirs::new(dir.path(), None);
            let secret = dir.path().join("safegrade.db");
            std::fs::write(&secret, b"SECRET_PIN_1234").unwrap();
            let qjs_dir = dirs.user_runtimes_dir.join("quickjs");
            std::fs::create_dir_all(&qjs_dir).unwrap();
            symlink(&secret, qjs_dir.join("emscripten-module.wasm.br")).unwrap();

            let err = open_verified_runtime_asset(&dirs, RuntimePackId::Quickjs, "emscripten-module.wasm")
                .err()
                .expect("symlink must be rejected");
            assert!(matches!(err, AppError::Validation(_)));
        }
    }

    #[test]
    fn test_open_and_decompress_brotli_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let res_dir = dir.path().join("res");
        let dirs = RuntimeDirs::new(&dir.path().join("data"), Some(&res_dir));

        let payload = b"\x00asm\x01\x00\x00\x00test-quickjs-wasm-payload";
        write_br_file(
            &res_dir.join("runtimes/quickjs/emscripten-module.wasm.br"),
            payload,
        );

        let (plain, ct) = read_runtime_asset_decompressed(
            &dirs,
            RuntimePackId::Quickjs,
            "emscripten-module.wasm",
        )
        .expect("read decompressed");
        assert_eq!(ct, "application/wasm");
        assert_eq!(plain, payload);

        let statuses = list_runtime_packs_status(&dirs);
        let qjs = statuses
            .iter()
            .find(|s| s.id == RuntimePackId::Quickjs)
            .unwrap();
        assert!(qjs.installed);
        assert_eq!(qjs.source, "bundled");
    }

    #[test]
    fn test_redirect_host_allowlist_blocks_untrusted_hosts() {
        assert!(is_allowed_download_url(
            &reqwest::Url::parse("https://registry.npmjs.org/@yowasp/clang/-/clang.tgz").unwrap()
        ));
        assert!(is_allowed_download_url(
            &reqwest::Url::parse("https://github.com/org/repo/releases/download/v1/a.zip").unwrap()
        ));
        assert!(!is_allowed_download_url(
            &reqwest::Url::parse("http://registry.npmjs.org/a.tgz").unwrap()
        ));
        assert!(!is_allowed_download_url(
            &reqwest::Url::parse("https://evil.example/a.tgz").unwrap()
        ));
        assert!(!is_allowed_download_url(
            &reqwest::Url::parse("https://user:pass@github.com/a.tgz").unwrap()
        ));
        assert!(!is_allowed_download_url(
            &reqwest::Url::parse("https://127.0.0.1/a.tgz").unwrap()
        ));
    }

    #[test]
    fn test_verify_and_install_tgz_pack_checks_sha256_and_extracts_allowlist_only() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = RuntimeDirs::new(dir.path(), None);

        // Build a synthetic .tgz matching Java pack allowlist + an extra unexpected file.
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);
            for (name, data) in [
                ("package/dist/teavm/compiler.wasm", b"WASM_JAVA_COMPILER".as_slice()),
                (
                    "package/dist/teavm/compile-classlib-teavm.bin",
                    b"COMPILE_CLASSLIB".as_slice(),
                ),
                (
                    "package/dist/teavm/runtime-classlib-teavm.bin",
                    b"RUNTIME_CLASSLIB".as_slice(),
                ),
                ("package/evil.sh", b"#!/bin/sh\necho pwn".as_slice()),
            ] {
                let mut hdr = tar::Header::new_gnu();
                hdr.set_size(data.len() as u64);
                hdr.set_mode(0o644);
                hdr.set_cksum();
                builder.append_data(&mut hdr, name, data).unwrap();
            }
            builder.finish().unwrap();
        }
        let mut tgz = Vec::new();
        {
            let mut gz = GzEncoder::new(&mut tgz, Compression::fast());
            gz.write_all(&tar_buf).unwrap();
            gz.finish().unwrap();
        }
        let good_sha = hex::encode(Sha256::digest(&tgz));

        // Wrong SHA-256 must fail before writing anything.
        let bad = verify_and_install_tgz_pack(&dirs, RuntimePackId::Java, &tgz, "0000");
        assert!(matches!(bad, Err(AppError::Validation(_))));
        assert!(!dirs.user_runtimes_dir.join("java").exists());

        // Matching SHA-256 installs only allowlisted assets.
        let status = verify_and_install_tgz_pack(&dirs, RuntimePackId::Java, &tgz, &good_sha)
            .expect("install synthetic java pack");
        assert!(status.installed);
        assert_eq!(status.source, "downloaded");
        assert!(!dirs.user_runtimes_dir.join("java/evil.sh.br").exists());

        let (plain, _) =
            read_runtime_asset_decompressed(&dirs, RuntimePackId::Java, "compiler.wasm").unwrap();
        assert_eq!(plain, b"WASM_JAVA_COMPILER");

        // Remove works on optional pack, rejected on bundled pack.
        assert!(remove_runtime_pack(&dirs, RuntimePackId::Python).is_err());
        remove_runtime_pack(&dirs, RuntimePackId::Java).unwrap();
        assert!(!dirs.user_runtimes_dir.join("java").exists());
    }

    #[test]
    fn test_all_optional_packs_have_pinned_https_url_and_real_sha256() {
        for spec in RUNTIME_PACK_SPECS {
            if spec.bundled {
                continue;
            }
            let raw_url = spec
                .download_url
                .expect("optional pack must declare download_url");
            let parsed = reqwest::Url::parse(raw_url).expect("valid download_url");
            assert!(
                is_allowed_download_url(&parsed),
                "pack {} download URL not in allowlist: {}",
                spec.id.as_str(),
                raw_url
            );
            let sha = spec
                .download_sha256
                .expect("optional pack must declare download_sha256");
            assert_eq!(sha.len(), 64, "pack {} sha256 must be 64 hex chars", spec.id.as_str());
            assert!(
                sha.chars().all(|c| c.is_ascii_hexdigit()) && !sha.chars().all(|c| c == '0'),
                "pack {} sha256 must be a real pinned digest (not placeholder)",
                spec.id.as_str()
            );
        }
    }

    #[test]
    fn test_c_posix_pack_manifest_and_language_mapping() {
        use crate::models::CodeLanguage;
        assert_eq!(CodeLanguage::CPosix.as_str(), "c_posix");
        assert_eq!(CodeLanguage::from_str("c_posix"), Some(CodeLanguage::CPosix));
        assert_eq!(RuntimePackId::from_str("c_posix"), Some(RuntimePackId::CPosix));
        for asset in ["v86.wasm", "seabios.bin", "vgabios.bin", "bzImage", "initramfs.cpio.gz"] {
            assert!(
                lookup_allowed_asset(RuntimePackId::CPosix, asset).is_some(),
                "expected {asset} in c_posix allowlist"
            );
        }
        assert!(lookup_allowed_asset(RuntimePackId::CPosix, "../bzImage").is_none());
        assert!(lookup_allowed_asset(RuntimePackId::CPosix, "libv86.mjs.map").is_none());
    }
}
