use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::error::AppError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SebValue {
    Bool(bool),
    Int(i64),
    Str(String),
    Array(Vec<SebValue>),
    Dict(Vec<(String, SebValue)>),
}

const STORED_HASH_PREFIX: &str = "sha256:";

/// Computes lowercase SHA-256 hex used by Safe Exam Browser for admin/quit passwords.
pub fn seb_password_hash(plain: &str) -> String {
    hex::encode(Sha256::digest(plain.as_bytes()))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Returns the lowercase 64-char SHA-256 hex digest whether given a plaintext password
/// or a pre-hashed `"sha256:<hex>"` string stored in SQLite.
pub fn normalize_seb_password_hash(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(hex_part) = trimmed.strip_prefix(STORED_HASH_PREFIX) {
        if is_valid_sha256_hex(hex_part) {
            return hex_part.to_ascii_lowercase();
        }
    }
    seb_password_hash(trimmed)
}

/// Encodes a plaintext (or already encoded) SEB quit password as `"sha256:<hex>"`
/// so the plaintext password is never persisted in SQLite.
pub fn encode_stored_seb_password_hash(raw: &str) -> String {
    format!("{STORED_HASH_PREFIX}{}", normalize_seb_password_hash(raw))
}

fn origin_wildcard_from_url(access_url: &str) -> Result<String, AppError> {
    let trimmed = access_url.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return Err(AppError::Validation(
            "URL sessione non valido per filtro SEB.".to_string(),
        ));
    };
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return Err(AppError::Validation(
            "Lo schema URL per SEB deve essere http o https.".to_string(),
        ));
    }
    let authority = rest.split(&['/', '?', '#'][..]).next().unwrap_or("").trim();
    if authority.is_empty() {
        return Err(AppError::Validation(
            "Host URL mancante per filtro SEB.".to_string(),
        ));
    }
    Ok(format!("{scheme_lower}://{authority}/*"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SebKioskMode {
    /// Default SEB 3.x Windows mode: isolated Win32 desktop (`createNewDesktop = true`).
    CreateNewDesktop,
    /// Sleep-resilient alternative for laptops that freeze on resume (`killExplorerShell = true`).
    KillExplorer,
}

impl SebKioskMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CreateNewDesktop => "create_new_desktop",
            Self::KillExplorer => "kill_explorer",
        }
    }

    pub fn from_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "kill_explorer" => Self::KillExplorer,
            _ => Self::CreateNewDesktop,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SebBuildOptions {
    /// SEB 3.x `clipboardPolicy`: `0` = Allow, `1` = Block (default), `2` = SEB Only.
    pub clipboard_policy: i64,
    pub kiosk_mode: SebKioskMode,
}

impl Default for SebBuildOptions {
    fn default() -> Self {
        Self {
            clipboard_policy: 1,
            kiosk_mode: SebKioskMode::CreateNewDesktop,
        }
    }
}

impl SebBuildOptions {
    pub fn from_kiosk_mode_str(kiosk_mode: &str) -> Self {
        Self {
            clipboard_policy: 1,
            kiosk_mode: SebKioskMode::from_str(kiosk_mode),
        }
    }
}

/// Builds the full SEB 3.x Windows configuration dictionary for a session using default options.
/// Accepts either a plaintext quit password or a pre-hashed `"sha256:<hex>"` value.
pub fn build_seb_dict(
    access_url: &str,
    quit_password: &str,
) -> Result<Vec<(String, SebValue)>, AppError> {
    build_seb_dict_with_options(access_url, quit_password, SebBuildOptions::default())
}

/// Builds the full SEB 3.x Windows configuration dictionary with explicit kiosk & clipboard policy.
pub fn build_seb_dict_with_options(
    access_url: &str,
    quit_password: &str,
    options: SebBuildOptions,
) -> Result<Vec<(String, SebValue)>, AppError> {
    let pwd_hash = normalize_seb_password_hash(quit_password);
    let origin_wildcard = origin_wildcard_from_url(access_url)?;
    let create_new_desktop = options.kiosk_mode == SebKioskMode::CreateNewDesktop;
    let kill_explorer_shell = options.kiosk_mode == SebKioskMode::KillExplorer;

    Ok(vec![
        (
            "originatorVersion".to_string(),
            SebValue::Str("SEB_Win_3.7.0".to_string()),
        ),
        ("sebConfigPurpose".to_string(), SebValue::Int(0)),
        ("startURL".to_string(), SebValue::Str(access_url.to_string())),
        ("sendBrowserExamKey".to_string(), SebValue::Bool(true)),
        ("hashedAdminPassword".to_string(), SebValue::Str(pwd_hash.clone())),
        ("hashedQuitPassword".to_string(), SebValue::Str(pwd_hash)),
        ("allowQuit".to_string(), SebValue::Bool(true)),
        ("quitURL".to_string(), SebValue::Str(String::new())),
        ("quitURLConfirm".to_string(), SebValue::Bool(false)),
        ("createNewDesktop".to_string(), SebValue::Bool(create_new_desktop)),
        ("killExplorerShell".to_string(), SebValue::Bool(kill_explorer_shell)),
        ("disableSessionChangeLockScreen".to_string(), SebValue::Bool(true)),
        ("clipboardPolicy".to_string(), SebValue::Int(options.clipboard_policy)),
        ("browserViewMode".to_string(), SebValue::Int(1)),
        ("mainBrowserWindowWidth".to_string(), SebValue::Str("100%".to_string())),
        ("mainBrowserWindowHeight".to_string(), SebValue::Str("100%".to_string())),
        ("allowSwitchToApplications".to_string(), SebValue::Bool(false)),
        ("enableAltTab".to_string(), SebValue::Bool(false)),
        ("enableAltEsc".to_string(), SebValue::Bool(false)),
        ("enableCtrlEsc".to_string(), SebValue::Bool(false)),
        ("enablePrintScreen".to_string(), SebValue::Bool(false)),
        ("enableF1".to_string(), SebValue::Bool(false)),
        ("enableF2".to_string(), SebValue::Bool(false)),
        ("enableF3".to_string(), SebValue::Bool(false)),
        ("enableF4".to_string(), SebValue::Bool(false)),
        ("enableF5".to_string(), SebValue::Bool(false)),
        ("enableF6".to_string(), SebValue::Bool(false)),
        ("enableF7".to_string(), SebValue::Bool(false)),
        ("enableF8".to_string(), SebValue::Bool(false)),
        ("enableF9".to_string(), SebValue::Bool(false)),
        ("enableF10".to_string(), SebValue::Bool(false)),
        ("enableF11".to_string(), SebValue::Bool(false)),
        ("enableF12".to_string(), SebValue::Bool(false)),
        ("allowScreenSharing".to_string(), SebValue::Bool(false)),
        ("allowDisplayMirroring".to_string(), SebValue::Bool(false)),
        ("enableTouchExit".to_string(), SebValue::Bool(false)),
        ("enableRightMouse".to_string(), SebValue::Bool(false)),
        ("allowDeveloperConsole".to_string(), SebValue::Bool(false)),
        ("allowSpellCheck".to_string(), SebValue::Bool(false)),
        ("allowBrowsingBackForward".to_string(), SebValue::Bool(false)),
        ("newBrowserWindowByLinkPolicy".to_string(), SebValue::Int(0)),
        ("browserWindowAllowReload".to_string(), SebValue::Bool(true)),
        ("examSessionClearCookiesOnEnd".to_string(), SebValue::Bool(true)),
        ("showTaskBar".to_string(), SebValue::Bool(false)),
        ("showReloadButton".to_string(), SebValue::Bool(true)),
        ("showTime".to_string(), SebValue::Bool(true)),
        ("showInputLanguage".to_string(), SebValue::Bool(true)),
        ("allowDownloads".to_string(), SebValue::Bool(true)),
        ("allowUploads".to_string(), SebValue::Bool(false)),
        ("allowCustomDownUploadLocation".to_string(), SebValue::Bool(false)),
        (
            "downloadDirectoryWin".to_string(),
            SebValue::Str("%USERPROFILE%\\Desktop".to_string()),
        ),
        ("URLFilterEnable".to_string(), SebValue::Bool(true)),
        ("URLFilterEnableContentFilter".to_string(), SebValue::Bool(false)),
        (
            "URLFilterRules".to_string(),
            SebValue::Array(vec![SebValue::Dict(vec![
                ("active".to_string(), SebValue::Bool(true)),
                ("regex".to_string(), SebValue::Bool(false)),
                ("action".to_string(), SebValue::Int(1)),
                ("expression".to_string(), SebValue::Str(origin_wildcard)),
            ])]),
        ),
    ])
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn write_plist_value(out: &mut String, val: &SebValue, indent: usize) {
    let pad = "  ".repeat(indent);
    match val {
        SebValue::Bool(true) => out.push_str(&format!("{pad}<true />\n")),
        SebValue::Bool(false) => out.push_str(&format!("{pad}<false />\n")),
        SebValue::Int(n) => out.push_str(&format!("{pad}<integer>{n}</integer>\n")),
        SebValue::Str(s) => out.push_str(&format!("{pad}<string>{}</string>\n", escape_xml(s))),
        SebValue::Array(items) => {
            if items.is_empty() {
                out.push_str(&format!("{pad}<array />\n"));
            } else {
                out.push_str(&format!("{pad}<array>\n"));
                for item in items {
                    write_plist_value(out, item, indent + 1);
                }
                out.push_str(&format!("{pad}</array>\n"));
            }
        }
        SebValue::Dict(entries) => {
            if entries.is_empty() {
                out.push_str(&format!("{pad}<dict />\n"));
            } else {
                out.push_str(&format!("{pad}<dict>\n"));
                for (k, v) in entries {
                    out.push_str(&format!("{pad}  <key>{}</key>\n", escape_xml(k)));
                    write_plist_value(out, v, indent + 1);
                }
                out.push_str(&format!("{pad}</dict>\n"));
            }
        }
    }
}

/// Renders an XML Plist 1.0 `.seb` file compatible with Safe Exam Browser 3.x Windows.
pub fn render_seb_plist_xml(dict: &[(String, SebValue)]) -> String {
    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple Computer//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n",
    );
    write_plist_value(&mut out, &SebValue::Dict(dict.to_vec()), 1);
    out.push_str("</plist>\n");
    out
}

pub fn generate_seb_plist_and_key(
    access_url: &str,
    quit_password: &str,
) -> Result<(String, String), AppError> {
    generate_seb_plist_and_key_with_options(access_url, quit_password, SebBuildOptions::default())
}

pub fn generate_seb_plist_and_key_with_options(
    access_url: &str,
    quit_password: &str,
    options: SebBuildOptions,
) -> Result<(String, String), AppError> {
    let dict = build_seb_dict_with_options(access_url, quit_password, options)?;
    let xml = render_seb_plist_xml(&dict);
    let key = compute_seb_config_key(&dict);
    Ok((xml, key))
}

fn push_seb_json_string(out: &mut String, s: &str) {
    out.push('"');
    // SEB-JSON keeps backslashes unescaped per official Config Key specification.
    for ch in s.chars() {
        if ch == '"' {
            out.push_str("\\\"");
        } else {
            out.push(ch);
        }
    }
    out.push('"');
}

fn canonicalize_dict_entries(entries: &[(String, SebValue)], strip_originator: bool) -> Vec<(String, SebValue)> {
    let mut cleaned: Vec<(String, SebValue)> = entries
        .iter()
        .filter_map(|(k, v)| {
            if strip_originator && k == "originatorVersion" {
                return None;
            }
            match v {
                SebValue::Dict(inner) => {
                    let next = canonicalize_dict_entries(inner, false);
                    if next.is_empty() {
                        None
                    } else {
                        Some((k.clone(), SebValue::Dict(next)))
                    }
                }
                SebValue::Array(items) => {
                    let next_items: Vec<SebValue> = items
                        .iter()
                        .filter_map(|item| match item {
                            SebValue::Dict(inner) => {
                                let d = canonicalize_dict_entries(inner, false);
                                if d.is_empty() {
                                    None
                                } else {
                                    Some(SebValue::Dict(d))
                                }
                            }
                            other => Some(other.clone()),
                        })
                        .collect();
                    Some((k.clone(), SebValue::Array(next_items)))
                }
                other => Some((k.clone(), other.clone())),
            }
        })
        .collect();

    cleaned.sort_by(|a, b| {
        a.0.to_ascii_lowercase()
            .cmp(&b.0.to_ascii_lowercase())
            .then_with(|| a.0.cmp(&b.0))
    });
    cleaned
}

fn write_seb_json(out: &mut String, val: &SebValue) {
    match val {
        SebValue::Bool(true) => out.push_str("true"),
        SebValue::Bool(false) => out.push_str("false"),
        SebValue::Int(n) => out.push_str(&n.to_string()),
        SebValue::Str(s) => push_seb_json_string(out, s),
        SebValue::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_seb_json(out, item);
            }
            out.push(']');
        }
        SebValue::Dict(entries) => {
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_seb_json_string(out, k);
                out.push(':');
                write_seb_json(out, v);
            }
            out.push('}');
        }
    }
}

/// Computes the deterministic SEB-JSON representation and SHA-256 Config Key.
pub fn serialize_seb_json(dict: &[(String, SebValue)]) -> String {
    let canonical = canonicalize_dict_entries(dict, true);
    let mut out = String::new();
    write_seb_json(&mut out, &SebValue::Dict(canonical));
    out
}

pub fn compute_seb_config_key(dict: &[(String, SebValue)]) -> String {
    let json = serialize_seb_json(dict);
    hex::encode(Sha256::digest(json.as_bytes()))
}

pub fn expected_config_key_hash(canonical_url: &str, seb_config_key: &str) -> String {
    let url_no_fragment = canonical_url.split('#').next().unwrap_or(canonical_url);
    let payload = format!("{url_no_fragment}{seb_config_key}");
    hex::encode(Sha256::digest(payload.as_bytes()))
}

pub fn verify_config_key_header(
    canonical_url: &str,
    seb_config_key: &str,
    header_value: &str,
) -> bool {
    if seb_config_key.is_empty() {
        return false;
    }
    let expected = expected_config_key_hash(canonical_url, seb_config_key);
    let received_norm = header_value.trim().to_ascii_lowercase();
    let exp_hash = Sha256::digest(expected.as_bytes());
    let rec_hash = Sha256::digest(received_norm.as_bytes());
    bool::from(exp_hash.as_slice().ct_eq(rec_hash.as_slice()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_seb_plist_structure_escapes_and_no_block_all() {
        let url = "https://safe-test.trycloudflare.com/exam/tok123?a=1&b=2";
        let dict = build_seb_dict(url, "Pass<word>&\"'1").expect("build seb dict");
        let xml = render_seb_plist_xml(&dict);

        assert!(xml.contains("<key>sebConfigPurpose</key>\n    <integer>0</integer>"));
        assert!(xml.contains("<key>startURL</key>\n    <string>https://safe-test.trycloudflare.com/exam/tok123?a=1&amp;b=2</string>"));
        assert!(xml.contains("<string>https://safe-test.trycloudflare.com/*</string>"));
        assert!(!xml.contains("Block"));
        assert!(!xml.contains("<integer>0</integer></dict></array>") && xml.contains("<key>action</key>\n        <integer>1</integer>"));
    }

    #[test]
    fn test_seb_password_hash_and_config_key_canonical_json() {
        assert_eq!(
            seb_password_hash("quit123").len(),
            64
        );
        let dict = build_seb_dict("http://192.168.1.50:3847/exam/abc", "quit123").unwrap();
        let json = serialize_seb_json(&dict);

        assert!(!json.contains("originatorVersion"));
        assert!(json.contains("\"%USERPROFILE%\\Desktop\""));
        assert!(!json.contains("\"%USERPROFILE%\\\\Desktop\""));

        // Case-insensitive sort places URLFilterEnable after startURL ("s" < "u")
        let pos_start = json.find("\"startURL\"").unwrap();
        let pos_url_filter = json.find("\"URLFilterEnable\"").unwrap();
        assert!(pos_start < pos_url_filter);

        let key = compute_seb_config_key(&dict);
        assert_eq!(key.len(), 64);

        let target = "http://192.168.1.50:3847/api/exam/abc/info";
        let header = expected_config_key_hash(target, &key);
        assert!(verify_config_key_header(target, &key, &header));
        assert!(verify_config_key_header(target, &key, &header.to_ascii_uppercase()));
        assert!(!verify_config_key_header(
            "http://evil.example/api/exam/abc/info",
            &key,
            &header
        ));
    }

    #[test]
    fn test_stored_seb_password_hash_is_idempotent_and_matches_plaintext() {
        let url = "https://safe-test.trycloudflare.com/exam/tok123";
        let encoded = encode_stored_seb_password_hash("StrongPass-92!");
        assert!(encoded.starts_with("sha256:"));
        assert!(!encoded.contains("StrongPass"));
        assert_eq!(encode_stored_seb_password_hash(&encoded), encoded);

        let (xml_plain, key_plain) = generate_seb_plist_and_key(url, "StrongPass-92!").unwrap();
        let (xml_hash, key_hash) = generate_seb_plist_and_key(url, &encoded).unwrap();
        assert_eq!(xml_plain, xml_hash);
        assert_eq!(key_plain, key_hash);
    }

    #[test]
    fn test_seb_plist_clipboard_blocked_and_kiosk_modes() {
        let url = "https://safe-test.trycloudflare.com/exam/tok123";
        let (xml_default, key_default) = generate_seb_plist_and_key_with_options(
            url,
            "StrongPass-92!",
            SebBuildOptions::from_kiosk_mode_str("create_new_desktop"),
        )
        .unwrap();
        assert!(xml_default.contains("<key>clipboardPolicy</key>\n    <integer>1</integer>"));
        assert!(xml_default.contains("<key>createNewDesktop</key>\n    <true />"));
        assert!(xml_default.contains("<key>killExplorerShell</key>\n    <false />"));
        assert!(xml_default.contains("<key>disableSessionChangeLockScreen</key>\n    <true />"));

        let (xml_kill, key_kill) = generate_seb_plist_and_key_with_options(
            url,
            "StrongPass-92!",
            SebBuildOptions::from_kiosk_mode_str("kill_explorer"),
        )
        .unwrap();
        assert!(xml_kill.contains("<key>createNewDesktop</key>\n    <false />"));
        assert!(xml_kill.contains("<key>killExplorerShell</key>\n    <true />"));
        assert!(xml_kill.contains("<key>clipboardPolicy</key>\n    <integer>1</integer>"));
        assert_ne!(key_default, key_kill);
    }
}
