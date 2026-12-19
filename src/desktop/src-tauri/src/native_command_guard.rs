use std::sync::atomic::{AtomicBool, Ordering};
use tauri::WebviewWindow;

pub(crate) struct MainWindowTaint {
    tainted: AtomicBool,
}

impl MainWindowTaint {
    pub(crate) const fn new() -> Self {
        Self {
            tainted: AtomicBool::new(false),
        }
    }

    pub(crate) fn is_tainted(&self) -> bool {
        self.tainted.load(Ordering::SeqCst)
    }

    pub(crate) fn clear(&self) {
        self.tainted.store(false, Ordering::SeqCst);
    }

    pub(crate) fn observe_page_load(&self, url: &url::Url, development: bool) {
        if is_ignored_taint_url(url) {
            return;
        }
        if !caller_allowed("main", url, development) {
            self.tainted.store(true, Ordering::SeqCst);
        }
    }
}

static MAIN_WINDOW_TAINT: MainWindowTaint = MainWindowTaint::new();

fn is_ignored_taint_url(url: &url::Url) -> bool {
    url.as_str() == "about:blank"
        || crate::webview_recovery::is_bootstrap_url(url)
        || crate::webview_recovery::is_recovery_url(url)
}

pub(crate) fn observe_main_page_load(url: &url::Url, development: bool) {
    MAIN_WINDOW_TAINT.observe_page_load(url, development);
}

pub(crate) fn is_main_window_tainted() -> bool {
    MAIN_WINDOW_TAINT.is_tainted()
}

#[cfg(any(not(target_os = "android"), test))]
pub(crate) fn main_window_taint() -> &'static MainWindowTaint {
    &MAIN_WINDOW_TAINT
}

pub(crate) fn clear_main_window_taint() {
    MAIN_WINDOW_TAINT.clear();
}

fn matches_path_segment(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn collapse_slashes_and_lower(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        let c = ch.to_ascii_lowercase();
        if c == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(c);
            prev_slash = false;
        }
    }
    out
}

fn has_encoded_separator_or_dot(lower: &str) -> bool {
    lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%2e")
        || lower.contains("%3f")
        || lower.contains("%23")
        || lower.contains('\\')
        || lower.contains('?')
        || lower.contains('#')
}

fn is_denied_normalized_content_path(path: &str) -> bool {
    matches_path_segment(path, "/c/preview")
        || matches_path_segment(path, "/p")
        || matches_path_segment(path, "/api")
}

fn is_denied_normalized_navigation_path(path: &str) -> bool {
    matches_path_segment(path, "/c/preview") || matches_path_segment(path, "/p")
}

fn is_denied_normalized_redirect_path(path: &str) -> bool {
    is_denied_normalized_content_path(path) || matches_path_segment(path, "/auth/native")
}

pub(crate) const MAX_PERCENT_DECODE_PASSES: usize = 4;

pub(crate) fn has_control_char(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

fn has_denied_path(raw_path: &str, predicate: fn(&str) -> bool) -> bool {
    let mut current = raw_path.to_owned();
    for _ in 0..=MAX_PERCENT_DECODE_PASSES {
        let normalized = collapse_slashes_and_lower(&current);
        if has_encoded_separator_or_dot(&normalized)
            || has_control_char(&normalized)
            || normalized.contains("/..")
            || normalized.contains("/./")
            || normalized.ends_with("/.")
            || predicate(&normalized)
        {
            return true;
        }
        let Some(decoded) = percent_decode_strict(&current) else {
            return true;
        };
        if decoded == current {
            return false;
        }
        current = decoded;
    }
    true
}

pub(crate) fn is_denied_content_path(raw_path: &str) -> bool {
    has_denied_path(raw_path, is_denied_normalized_content_path)
}

pub(crate) fn is_denied_navigation_path(raw_path: &str) -> bool {
    has_denied_path(raw_path, is_denied_normalized_navigation_path)
}

pub(crate) fn is_denied_redirect_path(raw_path: &str) -> bool {
    has_denied_path(raw_path, is_denied_normalized_redirect_path)
}

pub fn caller_allowed(label: &str, url: &url::Url, development: bool) -> bool {
    let expected = if development {
        "http://localhost:3000"
    } else {
        "https://alook.ai"
    };
    label == "main"
        && url.origin().ascii_serialization() == expected
        && url.username().is_empty()
        && url.password().is_none()
        && !is_denied_content_path(url.path())
}

pub(crate) fn caller_allowed_with_taint(
    label: &str,
    url: &url::Url,
    development: bool,
    main_tainted: bool,
) -> bool {
    if label == "main" && main_tainted {
        return false;
    }
    caller_allowed(label, url, development)
}

pub fn guard(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "untrusted_caller")?;
    if caller_allowed_with_taint(
        window.label(),
        &url,
        tauri::is_dev(),
        is_main_window_tainted(),
    ) {
        Ok(())
    } else {
        Err("untrusted_caller")
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::{caller_allowed, is_denied_content_path, MAX_PERCENT_DECODE_PASSES};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PathVector {
        path: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct DecodeLimitBoundary {
        accepted_at_cap: Vec<PathVector>,
        rejected_above_cap: Vec<PathVector>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AdversarialUrlFixture {
        max_decode_passes: usize,
        preview_bypass_paths: Vec<String>,
        api_preview_bypass_paths: Vec<String>,
        public_share_bypass_paths: Vec<String>,
        malformed_percent_paths: Vec<String>,
        encoded_backslash_paths: Vec<String>,
        encoded_slash_open_redirect_paths: Vec<String>,
        decode_limit_boundary: DecodeLimitBoundary,
        valid_control_paths: Vec<PathVector>,
    }

    fn load_fixture() -> AdversarialUrlFixture {
        serde_json::from_str(include_str!(
            "../../../../scripts/ci/fixtures/adversarial-url-paths.json"
        ))
        .expect("adversarial-url-paths.json must be valid JSON")
    }

    #[test]
    fn proxy_origins_never_grant_command_access() {
        for development in [false, true] {
            for target in [
                "tauri://localhost/c",
                "http://tauri.localhost/c",
                "http://tauri.localhost:80/c",
                "http://localhost:3001/c",
                "http://127.0.0.1:3000/c",
                "http://user@localhost:3000/c",
                "http://user:password@localhost:3000/c",
                "https://alook.ai:8443/c",
                "https://page.alook.ai/a/art_1234567890",
                "https://art-1234567890.alook.page/slides/token/",
                "http://localhost:8795/a/art_1234567890",
                "alook-recovery://localhost/bootstrap",
                "http://alook-recovery.localhost/bootstrap",
            ] {
                let url = url::Url::parse(target).unwrap();
                assert!(
                    !caller_allowed("main", &url, development),
                    "accepted {target}"
                );
                assert!(!caller_allowed("other", &url, development));
            }
        }
    }

    #[test]
    fn accepts_only_the_main_window_and_exact_origin() {
        assert!(caller_allowed(
            "main",
            &url::Url::parse("https://alook.ai/c").unwrap(),
            false,
        ));
        assert!(caller_allowed(
            "main",
            &url::Url::parse("http://localhost:3000/c").unwrap(),
            true,
        ));
        assert!(!caller_allowed(
            "other",
            &url::Url::parse("https://alook.ai/c").unwrap(),
            false,
        ));
        assert!(!caller_allowed(
            "main",
            &url::Url::parse("https://alook.ai.evil.example/c").unwrap(),
            false,
        ));
        assert!(!caller_allowed(
            "main",
            &url::Url::parse("https://user@alook.ai/c").unwrap(),
            false,
        ));
    }

    #[test]
    fn rejects_preview_and_public_share_paths_on_main_origin() {
        let fixture = load_fixture();
        assert_eq!(fixture.max_decode_passes, MAX_PERCENT_DECODE_PASSES);

        let denied_on_both_origins = fixture
            .preview_bypass_paths
            .iter()
            .chain(fixture.api_preview_bypass_paths.iter())
            .chain(fixture.public_share_bypass_paths.iter());
        for path in denied_on_both_origins {
            for (development, origin) in [
                (false, "https://alook.ai"),
                (true, "http://localhost:3000"),
            ] {
                let target = format!("{origin}{path}");
                let url = url::Url::parse(&target).unwrap();
                assert!(
                    !caller_allowed("main", &url, development),
                    "accepted untrusted content path {target}"
                );
            }
        }

        let denied_malformed_or_encoded_escapes = fixture
            .malformed_percent_paths
            .iter()
            .chain(fixture.encoded_backslash_paths.iter())
            .chain(fixture.encoded_slash_open_redirect_paths.iter());
        for path in denied_malformed_or_encoded_escapes {
            let target = format!("https://alook.ai{path}");
            let url = url::Url::parse(&target).unwrap();
            assert!(
                !caller_allowed("main", &url, false),
                "accepted malformed or encoded escape path {target}"
            );
        }

        for entry in &fixture.decode_limit_boundary.accepted_at_cap {
            let target = format!("https://alook.ai{}", entry.path);
            let url = url::Url::parse(&target).unwrap();
            assert!(
                caller_allowed("main", &url, false),
                "rejected valid boundary path at cap {target}"
            );
        }

        for entry in &fixture.decode_limit_boundary.rejected_above_cap {
            let target = format!("https://alook.ai{}", entry.path);
            let url = url::Url::parse(&target).unwrap();
            assert!(
                !caller_allowed("main", &url, false),
                "accepted over-limit path above cap {target}"
            );
        }

        for entry in &fixture.valid_control_paths {
            let target = format!("https://alook.ai{}", entry.path);
            let url = url::Url::parse(&target).unwrap();
            assert!(
                caller_allowed("main", &url, false),
                "rejected valid control path {target}"
            );
        }

        for extra in [
            "https://alook.ai/c/./preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/foo/../preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/foo%3f/%2e%2e/preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/foo%23/%2e%2e/preview",
        ] {
            let url = url::Url::parse(extra).unwrap();
            assert!(!caller_allowed("main", &url, false), "accepted {extra}");
        }
        assert!(is_denied_content_path("/c/./preview/channels/c1"));
        assert!(is_denied_content_path("/c/."));
        assert!(is_denied_content_path("/c/foo%3f/%2e%2e/preview"));
        assert!(!is_denied_content_path("/c/me"));
        assert!(!is_denied_content_path("/bootstrap"));
    }

    #[test]
    fn sticky_main_window_taint_blocks_history_replace_state_after_preview_load() {
        let taint = super::MainWindowTaint::new();
        let app_url = url::Url::parse("https://alook.ai/c/channels/ch_1").unwrap();
        let preview_url =
            url::Url::parse("https://alook.ai/c/preview/channels/ch_1/attachments/att_1?preview=html")
                .unwrap();
        let bootstrap_url = url::Url::parse("http://alook-recovery.localhost/bootstrap").unwrap();
        let recovery_url = url::Url::parse("http://alook-recovery.localhost/network-error").unwrap();
        let blank_url = url::Url::parse("about:blank").unwrap();

        // Normal startup / recovery URLs and trusted app routes never taint the window.
        taint.observe_page_load(&blank_url, false);
        taint.observe_page_load(&bootstrap_url, false);
        taint.observe_page_load(&recovery_url, false);
        taint.observe_page_load(&app_url, false);
        assert!(!taint.is_tainted());
        assert!(super::caller_allowed_with_taint(
            "main",
            &app_url,
            false,
            taint.is_tainted()
        ));

        // Top-level navigation to a denied content path taints the window stickily.
        taint.observe_page_load(&preview_url, false);
        assert!(taint.is_tainted());
        assert!(!super::caller_allowed_with_taint(
            "main",
            &preview_url,
            false,
            taint.is_tainted()
        ));

        // Even if JS rewrites window.url() via history.replaceState to /c/channels/...,
        // or triggers another page load, the sticky taint MUST keep blocking IPC.
        assert!(!super::caller_allowed_with_taint(
            "main",
            &app_url,
            false,
            taint.is_tainted()
        ));
        taint.observe_page_load(&app_url, false);
        assert!(taint.is_tainted());
        assert!(!super::caller_allowed_with_taint(
            "main",
            &app_url,
            false,
            taint.is_tainted()
        ));

        // Only an explicit Rust-initiated shell reload clears the taint.
        taint.clear();
        assert!(!taint.is_tainted());
        assert!(super::caller_allowed_with_taint(
            "main",
            &app_url,
            false,
            taint.is_tainted()
        ));
    }

    #[test]
    fn sticky_main_window_taint_marks_public_share_api_and_foreign_origins() {
        for bad in [
            "https://alook.ai/p/share-token",
            "https://alook.ai/api/community/channels/c1/attachments/a1?preview=html",
            "https://art-abc123.alook.page/index.html",
            "https://alook.ai./c/channels/ch_1",
            "https://alook.ai../c/channels/ch_1",
            "https://evil.example/c/channels/ch_1",
        ] {
            let taint = super::MainWindowTaint::new();
            let bad_url = url::Url::parse(bad).unwrap();
            taint.observe_page_load(&bad_url, false);
            assert!(taint.is_tainted(), "expected taint for {bad}");
        }
    }
}
