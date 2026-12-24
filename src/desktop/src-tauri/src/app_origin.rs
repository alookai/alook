use url::Url;

pub(crate) const PRODUCTION_ORIGIN: &str = "https://alook.ai";
pub(crate) const PRODUCTION_HOST: &str = "alook.ai";
pub(crate) const PRODUCTION_APP_TARGET: &str = "https://alook.ai/c";
#[cfg(any(desktop, test))]
pub(crate) const PRODUCTION_WS_URL: &str = "wss://alook.ai/api/ws/community-daemon";
pub(crate) const PRODUCTION_TELEMETRY_ENDPOINT: &str = "https://alook.ai/api/client-errors";
#[cfg(any(desktop, test))]
pub(crate) const PRODUCTION_ANALYTICS_ENDPOINT: &str = "https://alook.ai/api/analytics/events";

pub(crate) const DEV_ORIGIN: &str = "http://localhost:3000";
#[cfg(any(not(target_os = "android"), test))]
pub(crate) const DEV_APP_TARGET: &str = "http://localhost:3000/c";
#[cfg(any(desktop, test))]
pub(crate) const DEV_WS_URL: &str = "ws://localhost:8789/api/ws/community-daemon";
pub(crate) const DEFAULT_DEV_PORT: u16 = 3000;

pub(crate) fn is_dev_mode() -> bool {
    tauri::is_dev()
}

pub(crate) fn app_origin(is_dev: bool) -> &'static str {
    if is_dev {
        DEV_ORIGIN
    } else {
        PRODUCTION_ORIGIN
    }
}

#[cfg(any(not(target_os = "android"), test))]
pub(crate) fn app_target(is_dev: bool) -> &'static str {
    if is_dev {
        DEV_APP_TARGET
    } else {
        PRODUCTION_APP_TARGET
    }
}

#[cfg(any(desktop, test))]
pub(crate) fn daemon_endpoints(is_dev: bool) -> (&'static str, &'static str) {
    if is_dev {
        (DEV_ORIGIN, DEV_WS_URL)
    } else {
        (PRODUCTION_ORIGIN, PRODUCTION_WS_URL)
    }
}

pub(crate) fn is_production_origin_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(PRODUCTION_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

pub(crate) fn is_dev_origin_url(url: &Url, dev_port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("localhost")
        && url.port() == Some(dev_port)
        && url.username().is_empty()
        && url.password().is_none()
}

pub(crate) fn is_trusted_app_origin(url: &Url, is_dev: bool) -> bool {
    if is_dev {
        is_dev_origin_url(url, DEFAULT_DEV_PORT)
    } else {
        is_production_origin_url(url)
    }
}

#[cfg(any(desktop, test))]
pub(crate) fn is_localhost_http_url(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|url| {
        url.scheme() == "http"
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn parse(raw: &str) -> Url {
        Url::parse(raw).unwrap_or_else(|err| panic!("expected valid test URL {raw}: {err}"))
    }

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .expect("source directory must be readable")
            .map(|entry| entry.expect("directory entry must be readable").path())
            .collect();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    fn skip_raw_string(bytes: &[u8], start: usize) -> Option<usize> {
        let mut i = start;
        if bytes.get(i) == Some(&b'b') {
            i += 1;
        }
        if bytes.get(i) != Some(&b'r') {
            return None;
        }
        i += 1;
        let mut hashes = 0usize;
        while bytes.get(i) == Some(&b'#') {
            hashes += 1;
            i += 1;
        }
        if bytes.get(i) != Some(&b'"') {
            return None;
        }
        i += 1;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                let mut matched = 0usize;
                while matched < hashes && bytes.get(i + 1 + matched) == Some(&b'#') {
                    matched += 1;
                }
                if matched == hashes {
                    return Some(i + 1 + hashes);
                }
            }
            i += 1;
        }
        Some(bytes.len())
    }

    fn skip_quoted_string(bytes: &[u8], start: usize) -> usize {
        let mut i = start + 1;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i = (i + 2).min(bytes.len());
                continue;
            }
            if bytes[i] == b'"' {
                return i + 1;
            }
            i += 1;
        }
        bytes.len()
    }

    fn skip_line_comment(bytes: &[u8], start: usize) -> usize {
        let mut i = start + 2;
        while i < bytes.len() && bytes[i] != b'\n' {
            i += 1;
        }
        i
    }

    fn skip_block_comment(bytes: &[u8], start: usize) -> usize {
        let mut i = start + 2;
        let mut depth = 1usize;
        while i + 1 < bytes.len() && depth > 0 {
            if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                depth += 1;
                i += 2;
            } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                depth -= 1;
                i += 2;
            } else {
                i += 1;
            }
        }
        i.min(bytes.len())
    }

    fn skip_char_literal(bytes: &[u8], start: usize) -> Option<usize> {
        if bytes.get(start) != Some(&b'\'') {
            return None;
        }
        let mut i = start + 1;
        if bytes.get(i) == Some(&b'\\') {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\'' && bytes[i] != b'\n' {
                i += 1;
            }
            if bytes.get(i) == Some(&b'\'') {
                return Some(i + 1);
            }
            return None;
        }
        let rest = std::str::from_utf8(&bytes[i..]).ok()?;
        let ch = rest.chars().next()?;
        let after = i + ch.len_utf8();
        if bytes.get(after) == Some(&b'\'') {
            Some(after + 1)
        } else {
            None
        }
    }

    fn skip_non_code_token(bytes: &[u8], i: usize) -> Option<usize> {
        if bytes.get(i) == Some(&b'/') && bytes.get(i + 1) == Some(&b'/') {
            return Some(skip_line_comment(bytes, i));
        }
        if bytes.get(i) == Some(&b'/') && bytes.get(i + 1) == Some(&b'*') {
            return Some(skip_block_comment(bytes, i));
        }
        if let Some(end) = skip_raw_string(bytes, i) {
            return Some(end);
        }
        if bytes.get(i) == Some(&b'"') {
            return Some(skip_quoted_string(bytes, i));
        }
        if bytes.get(i) == Some(&b'b') && bytes.get(i + 1) == Some(&b'"') {
            return Some(skip_quoted_string(bytes, i + 1));
        }
        if let Some(end) = skip_char_literal(bytes, i) {
            return Some(end);
        }
        None
    }

    fn cfg_test_attr_len(bytes: &[u8], start: usize) -> Option<usize> {
        let prefix = b"#[cfg(";
        if !bytes[start..].starts_with(prefix) {
            return None;
        }
        let mut i = start + prefix.len();
        let mut paren_depth = 1usize;
        while i < bytes.len() && paren_depth > 0 {
            match bytes[i] {
                b'(' => paren_depth += 1,
                b')' => paren_depth -= 1,
                _ => {}
            }
            i += 1;
        }
        if paren_depth != 0 || bytes.get(i) != Some(&b']') {
            return None;
        }
        let inner = std::str::from_utf8(&bytes[start + prefix.len()..i - 1])
            .ok()?
            .trim();
        let is_test_only = inner == "test"
            || inner
                .strip_prefix("all(")
                .and_then(|rest| rest.strip_suffix(')'))
                .is_some_and(|args| {
                    let mut depth = 0usize;
                    let mut seg_start = 0usize;
                    for (idx, ch) in args.char_indices() {
                        match ch {
                            '(' => depth += 1,
                            ')' => depth = depth.saturating_sub(1),
                            ',' if depth == 0 => {
                                if args[seg_start..idx].trim() == "test" {
                                    return true;
                                }
                                seg_start = idx + 1;
                            }
                            _ => {}
                        }
                    }
                    args[seg_start..].trim() == "test"
                });
        is_test_only.then_some(i + 1 - start)
    }

    fn strip_cfg_test_items(source: &str) -> String {
        let bytes = source.as_bytes();
        let mut out = String::with_capacity(source.len());
        let mut i = 0usize;

        while i < bytes.len() {
            if let Some(next) = skip_non_code_token(bytes, i) {
                out.push_str(&source[i..next]);
                i = next;
                continue;
            }

            if let Some(attr_len) = cfg_test_attr_len(bytes, i) {
                let prev_ok = i == 0
                    || bytes[i - 1].is_ascii_whitespace()
                    || matches!(bytes[i - 1], b';' | b'{' | b'}');
                if prev_ok {
                    i += attr_len;
                    let mut brace_depth = 0usize;
                    let mut entered_block = false;
                    while i < bytes.len() {
                        if let Some(next) = skip_non_code_token(bytes, i) {
                            i = next;
                            continue;
                        }
                        match bytes[i] {
                            b'{' => {
                                entered_block = true;
                                brace_depth += 1;
                                i += 1;
                            }
                            b'}' if entered_block => {
                                brace_depth -= 1;
                                i += 1;
                                if brace_depth == 0 {
                                    break;
                                }
                            }
                            b';' if !entered_block => {
                                i += 1;
                                break;
                            }
                            _ => {
                                i += 1;
                            }
                        }
                    }
                    continue;
                }
            }

            let ch = source[i..].chars().next().expect("valid UTF-8 char");
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    #[test]
    fn release_mode_is_compile_time_locked_to_production_endpoints_and_origin() {
        assert_eq!(PRODUCTION_ORIGIN, "https://alook.ai");
        assert_eq!(PRODUCTION_HOST, "alook.ai");
        assert_eq!(PRODUCTION_APP_TARGET, "https://alook.ai/c");
        assert_eq!(
            PRODUCTION_WS_URL,
            "wss://alook.ai/api/ws/community-daemon"
        );
        assert_eq!(
            PRODUCTION_TELEMETRY_ENDPOINT,
            "https://alook.ai/api/client-errors"
        );

        assert_eq!(app_origin(false), "https://alook.ai");
        assert_eq!(app_target(false), "https://alook.ai/c");
        assert_eq!(
            daemon_endpoints(false),
            ("https://alook.ai", "wss://alook.ai/api/ws/community-daemon")
        );

        for accepted in [
            "https://alook.ai",
            "https://alook.ai/",
            "https://alook.ai/c",
            "https://alook.ai/c/me?seq=1#msg",
            "https://alook.ai:443/c",
            "https://ALOOK.AI/c",
        ] {
            let url = parse(accepted);
            assert!(
                is_production_origin_url(&url),
                "release rejected valid production URL {accepted}"
            );
            assert!(
                is_trusted_app_origin(&url, false),
                "release trusted-origin rejected {accepted}"
            );
        }

        for rejected in [
            "http://localhost:3000",
            "http://localhost:3000/c",
            "http://127.0.0.1:3000/c",
            "https://staging.alook.ai/c",
            "http://alook.ai/c",
            "https://alook.ai:8443/c",
            "https://user@alook.ai/c",
            "https://user:pass@alook.ai/c",
            "https://alook.ai.evil.example/c",
            "https://alook.ai./c",
            "https://page.alook.ai/a/art_123",
            "https://auth.alook.ai/auth/native/return",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "about:blank",
            "tauri://localhost/c",
        ] {
            let url = parse(rejected);
            assert!(
                !is_production_origin_url(&url),
                "release accepted forbidden URL {rejected}"
            );
            assert!(
                !is_trusted_app_origin(&url, false),
                "release trusted-origin accepted {rejected}"
            );
        }
    }

    #[test]
    fn dev_mode_allows_only_expected_localhost_origin_and_rejects_untrusted_hosts() {
        assert_eq!(DEV_ORIGIN, "http://localhost:3000");
        assert_eq!(DEV_APP_TARGET, "http://localhost:3000/c");
        assert_eq!(
            DEV_WS_URL,
            "ws://localhost:8789/api/ws/community-daemon"
        );
        assert_eq!(DEFAULT_DEV_PORT, 3000);

        assert_eq!(app_origin(true), "http://localhost:3000");
        assert_eq!(app_target(true), "http://localhost:3000/c");
        assert_eq!(
            daemon_endpoints(true),
            (
                "http://localhost:3000",
                "ws://localhost:8789/api/ws/community-daemon",
            )
        );

        for accepted in [
            "http://localhost:3000",
            "http://localhost:3000/c",
            "http://localhost:3000/sign-in",
            "http://LOCALHOST:3000/c",
        ] {
            let url = parse(accepted);
            assert!(
                is_dev_origin_url(&url, DEFAULT_DEV_PORT),
                "dev origin rejected {accepted}"
            );
            assert!(
                is_trusted_app_origin(&url, true),
                "dev trusted-origin rejected {accepted}"
            );
        }

        assert!(is_dev_origin_url(&parse("http://localhost:4123/c"), 4123));
        assert!(!is_dev_origin_url(&parse("http://localhost:3000/c"), 4123));

        for rejected in [
            "http://127.0.0.1:3000/c",
            "https://localhost:3000/c",
            "http://localhost:3001/c",
            "http://localhost/c",
            "http://user@localhost:3000/c",
            "http://user:pass@localhost:3000/c",
            "https://staging.alook.ai/c",
            "https://alook.ai.evil.example/c",
            "https://alook.ai/c",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            let url = parse(rejected);
            assert!(
                !is_dev_origin_url(&url, DEFAULT_DEV_PORT),
                "dev origin accepted {rejected}"
            );
            assert!(
                !is_trusted_app_origin(&url, true),
                "dev trusted-origin accepted {rejected}"
            );
        }
    }

    #[test]
    fn localhost_http_url_matches_local_loopback_prefixes_only() {
        assert!(is_localhost_http_url("http://127.0.0.1:8788"));
        assert!(is_localhost_http_url("http://127.0.0.1/releases"));
        assert!(is_localhost_http_url("http://localhost:8788"));
        assert!(is_localhost_http_url("http://localhost/releases"));

        for rejected in [
            "https://127.0.0.1:8788",
            "https://localhost:8788",
            "https://releases.alook.ai",
            "https://alook.ai",
            "https://staging.alook.ai",
            "http://localhost.evil.com",
            "http://127.0.0.1.evil.com/releases",
            "http://localhost@evil.com/releases",
            "http://user:pass@localhost:8788",
            "http://127.0.0.1:abc",
            "http://[::1]:8788",
            "",
        ] {
            assert!(
                !is_localhost_http_url(rejected),
                "localhost helper accepted {rejected}"
            );
        }
    }

    #[test]
    fn cfg_test_stripper_preserves_production_code_after_inline_test_modules() {
        let sample = r##"
#[cfg(any(desktop, test))]
fn prod_helper() { let _ = tauri::is_dev(); }
#[cfg(test)]
mod inline_tests {
    fn test_only() {
        let _ = "https://alook.ai";
        let _ = r#"{"brace": "}"}"#;
    }
}
#[cfg(all(test, desktop))]
mod desktop_tests {
    fn desktop_only() { let _ = "http://localhost:3000"; }
}
fn after() { let _ = tauri::is_dev(); }
"##;
        let stripped = strip_cfg_test_items(sample);
        assert_eq!(stripped.matches("tauri::is_dev()").count(), 2);
        assert!(!stripped.contains("https://alook.ai"));
        assert!(!stripped.contains("http://localhost:3000"));
    }

    #[test]
    fn app_origin_source_is_compile_time_locked_with_no_env_overrides() {
        let prod = strip_cfg_test_items(include_str!("app_origin.rs"));
        assert!(
            prod.contains("tauri::is_dev()"),
            "app_origin::is_dev_mode must delegate to tauri::is_dev()"
        );
        for forbidden in [
            "std::env::var",
            "env::var",
            "option_env!",
            "staging.alook.ai",
        ] {
            assert!(
                !prod.contains(forbidden),
                "app_origin.rs production code must not contain {forbidden}"
            );
        }
    }

    #[test]
    fn no_scattered_tauri_is_dev_or_app_origin_literals_exist_outside_app_origin() {
        let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs_files(&src_root, &mut files);
        assert!(
            files.len() > 20,
            "expected to scan full src-tauri/src tree, found only {}",
            files.len()
        );

        let forbidden_patterns = [
            "tauri::is_dev()",
            "https://alook.ai",
            "wss://alook.ai/api/ws/community-daemon",
            "http://localhost:3000",
            "ws://localhost:8789/api/ws/community-daemon",
        ];

        for file in files {
            let rel = file
                .strip_prefix(&src_root)
                .expect("file must be under src root")
                .to_string_lossy()
                .replace('\\', "/");
            if rel == "app_origin.rs" {
                continue;
            }
            let raw = fs::read_to_string(&file)
                .unwrap_or_else(|err| panic!("failed reading {rel}: {err}"));
            let prod = strip_cfg_test_items(&raw);
            for pattern in forbidden_patterns {
                assert!(
                    !prod.contains(pattern),
                    "production code in {rel} must use crate::app_origin instead of {pattern:?}"
                );
            }
        }
    }
}
