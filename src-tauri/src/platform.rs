use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tokio::process::Command;

/// Returns the normalized platform identifier (`"macos"`, `"windows"`, `"linux"`, ...).
pub fn current_os() -> &'static str {
    std::env::consts::OS
}

/// Resolves the current user's home directory across macOS/Linux (`HOME`) and Windows
/// (`USERPROFILE`, fallback `HOMEDRIVE` + `HOMEPATH`, fallback `HOME`).
pub fn user_home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(profile));
        }
        if let (Some(drive), Some(path)) = (
            std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty()),
            std::env::var_os("HOMEPATH").filter(|v| !v.is_empty()),
        ) {
            let mut combined = OsString::from(drive);
            combined.push(path);
            return Some(PathBuf::from(combined));
        }
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

/// Prevents Windows from flashing a black console window when spawning background CLI tools
/// (`cloudflared.exe`, `ollama.exe`, `agy.exe`). No-op on macOS/Linux.
pub fn apply_no_window(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        // CREATE_NO_WINDOW = 0x08000000
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

/// Returns candidate executable paths for a tool `stem` inside `dir`.
/// On Windows prefers `.exe`, then `.cmd`, `.bat`, and bare name; on Unix returns `dir/stem`.
pub fn executable_candidates(dir: &Path, stem: &str) -> Vec<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        vec![
            dir.join(format!("{stem}.exe")),
            dir.join(format!("{stem}.cmd")),
            dir.join(format!("{stem}.bat")),
            dir.join(stem),
        ]
    }
    #[cfg(not(target_os = "windows"))]
    {
        vec![dir.join(stem)]
    }
}

/// Joins `extra_dirs` ahead of the current process `PATH` using the native OS separator
/// (`:` on macOS/Linux, `;` on Windows) without duplicates.
pub fn join_path_entries(extra_dirs: &[PathBuf]) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in extra_dirs {
        if !dir.as_os_str().is_empty() && !dirs.iter().any(|existing| existing == dir) {
            dirs.push(dir.clone());
        }
    }
    if let Some(existing_path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&existing_path) {
            if !dir.as_os_str().is_empty() && !dirs.iter().any(|existing| existing == &dir) {
                dirs.push(dir);
            }
        }
    }
    std::env::join_paths(&dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

/// Clears ambient environment variables and copies only a strict non-secret OS/TLS/proxy allowlist
/// plus optional `extra_keys` and `path_override`. Also applies `CREATE_NO_WINDOW` on Windows.
pub fn apply_sanitized_env(
    cmd: &mut Command,
    extra_keys: &[&str],
    path_override: Option<&std::ffi::OsStr>,
) {
    const COMMON_ALLOWLIST: &[&str] = &[
        "HOME",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "CURL_CA_BUNDLE",
        "NODE_EXTRA_CA_CERTS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
    ];

    #[cfg(target_os = "windows")]
    const WINDOWS_ALLOWLIST: &[&str] = &[
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "APPDATA",
        "ProgramData",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "PATHEXT",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
    ];

    cmd.env_clear();
    apply_no_window(cmd);

    if let Some(p) = path_override {
        cmd.env("PATH", p);
    } else if let Some(p) = std::env::var_os("PATH") {
        cmd.env("PATH", p);
    }

    for key in COMMON_ALLOWLIST {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }

    #[cfg(target_os = "windows")]
    {
        for key in WINDOWS_ALLOWLIST {
            if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
    }

    for key in extra_keys {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_current_os_is_known() {
        let os = current_os();
        assert!(
            matches!(os, "macos" | "windows" | "linux" | "freebsd"),
            "unexpected OS: {os}"
        );
    }

    #[test]
    fn test_join_path_entries_prepends_and_deduplicates() {
        let dir = std::env::temp_dir().join("safegrade-test-bin");
        let joined = join_path_entries(&[dir.clone(), dir.clone()]);
        let split: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(split.first(), Some(&dir));
        let count = split.iter().filter(|p| *p == &dir).count();
        assert_eq!(count, 1);
    }

    #[test]
    fn test_executable_candidates_non_empty() {
        let dir = std::env::temp_dir();
        let cands = executable_candidates(&dir, "cloudflared");
        assert!(!cands.is_empty());
        assert!(cands
            .iter()
            .any(|p| p.file_name().and_then(|s| s.to_str()).unwrap_or("").starts_with("cloudflared")));
    }
}
