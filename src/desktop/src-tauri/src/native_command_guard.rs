use tauri::WebviewWindow;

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
        || lower.contains('\\')
}

fn is_denied_normalized_path(path: &str) -> bool {
    matches_path_segment(path, "/c/preview")
        || matches_path_segment(path, "/p")
        || matches_path_segment(path, "/api")
}

fn normalized_untrusted_path_denied(raw_path: &str) -> bool {
    let mut current = raw_path.to_owned();
    for _ in 0..4 {
        let normalized = collapse_slashes_and_lower(&current);
        if has_encoded_separator_or_dot(&normalized)
            || normalized.contains("/..")
            || is_denied_normalized_path(&normalized)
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
        && !normalized_untrusted_path_denied(url.path())
}

pub fn guard(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "untrusted_caller")?;
    if caller_allowed(window.label(), &url, tauri::is_dev()) {
        Ok(())
    } else {
        Err("untrusted_caller")
    }
}

#[cfg(test)]
mod tests {
    use super::caller_allowed;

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
        for (development, target) in [
            (false, "https://alook.ai/c/preview"),
            (
                false,
                "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
            ),
            (
                false,
                "https://alook.ai/c/%70review/channels/c1/attachments/att_1?preview=html",
            ),
            (
                false,
                "https://alook.ai/c/%2570review/channels/c1/attachments/att_1?preview=html",
            ),
            (false, "https://alook.ai/c/me/..%2fpreview/channels/c1"),
            (false, "https://alook.ai/c/%2e%2e/c/preview"),
            (
                false,
                "https://alook.ai/c//preview/channels/c1/attachments/att_1?preview=html",
            ),
            (
                false,
                "https://alook.ai/c/%252fpreview/channels/c1/attachments/att_1?preview=html",
            ),
            (
                false,
                "https://alook.ai/c/Preview/channels/c1/attachments/att_1?preview=html",
            ),
            (
                false,
                "https://alook.ai/api/community/channels/c1/attachments/a1?preview=html",
            ),
            (
                false,
                "https://alook.ai/c/%252525252570review/channels/c1/attachments/att_1?preview=html",
            ),
            (false, "https://alook.ai/p"),
            (false, "https://alook.ai/p/share-token"),
            (false, "https://alook.ai/%70/share-token"),
            (
                true,
                "http://localhost:3000/c/preview/channels/c1/attachments/att_1?preview=html",
            ),
            (true, "http://localhost:3000/p/share-token"),
        ] {
            let url = url::Url::parse(target).unwrap();
            assert!(
                !caller_allowed("main", &url, development),
                "accepted untrusted content path {target}"
            );
        }
        assert!(caller_allowed(
            "main",
            &url::Url::parse("https://alook.ai/c/preview-not-segment").unwrap(),
            false,
        ));
    }
}
