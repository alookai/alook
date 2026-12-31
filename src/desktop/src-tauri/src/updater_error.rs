use std::error::Error as StdError;
use std::io::ErrorKind;
use tauri_plugin_updater::Error as UpdaterError;

pub(crate) const UPDATER_BUILD_FAILED: &str = "updater_build_failed";
pub(crate) const UPDATER_CHECK_FAILED: &str = "updater_check_failed";
pub(crate) const UPDATER_AUTO_BUILD_FAILED: &str = "updater_auto_build_failed";
pub(crate) const UPDATER_AUTO_CHECK_FAILED: &str = "updater_auto_check_failed";
pub(crate) const UPDATER_DOWNLOAD_FAILED: &str = "updater_download_failed";
pub(crate) const UPDATER_INSTALL_FAILED: &str = "updater_install_failed";

fn classify_http_status(code: u16) -> &'static str {
    match code {
        429 => "http_429",
        500..=599 => "http_5xx",
        400..=499 => "http_4xx",
        _ => "network",
    }
}

fn extract_http_status_from_network_message(msg: &str) -> Option<u16> {
    let lower = msg.to_ascii_lowercase();
    for (idx, _) in lower.match_indices("status") {
        if lower[..idx].ends_with(|c: char| c.is_ascii_alphanumeric()) {
            continue;
        }
        let rest = &lower[idx + "status".len()..];
        if !rest.starts_with(|c: char| c.is_ascii_whitespace() || c == ':') {
            continue;
        }
        let trimmed = rest.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == ':');
        let digit_len = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digit_len != 3 {
            continue;
        }
        let after = &trimmed[digit_len..];
        if after
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        {
            continue;
        }
        if let Ok(code) = trimmed[..digit_len].parse::<u16>() {
            if (100..=599).contains(&code) {
                return Some(code);
            }
        }
    }
    None
}

fn classify_error_source_chain(mut cur: Option<&(dyn StdError + 'static)>) -> Option<&'static str> {
    for _ in 0..8 {
        let Some(node) = cur else { break };
        if node.is::<rustls::Error>() {
            return Some("tls");
        }
        let lower = node.to_string().to_ascii_lowercase();
        if lower.contains("dns") {
            return Some("dns");
        }
        if lower.contains("tls")
            || lower.contains("ssl")
            || lower.contains("certificate")
            || lower.contains("handshake")
        {
            return Some("tls");
        }
        cur = node.source();
    }
    None
}

fn classify_reqwest_error(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        return "timeout";
    }
    if let Some(status) = err.status() {
        return classify_http_status(status.as_u16());
    }
    if err.is_decode() {
        return "invalid_json";
    }
    if err.is_dns() {
        return "dns";
    }
    if let Some(kind) = classify_error_source_chain(err.source()) {
        return kind;
    }
    if err.is_connect() {
        return "connect";
    }
    "network"
}

fn is_os_disk_full(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(err.raw_os_error(), Some(28))
    }
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(39 | 112))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = err;
        false
    }
}

fn classify_io_error(err: &std::io::Error) -> &'static str {
    match err.kind() {
        ErrorKind::PermissionDenied => "io_perm",
        ErrorKind::NotFound => "io_not_found",
        ErrorKind::StorageFull => "disk_full",
        ErrorKind::TimedOut => "timeout",
        _ if is_os_disk_full(err) => "disk_full",
        _ => "io",
    }
}

pub(crate) fn classify_updater_error(err: &UpdaterError) -> &'static str {
    match err {
        UpdaterError::Reqwest(req) => classify_reqwest_error(req),
        UpdaterError::Network(msg) => extract_http_status_from_network_message(msg)
            .map(classify_http_status)
            .unwrap_or("network"),
        UpdaterError::ReleaseNotFound => "release_not_found",
        UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_) => "target_not_found",
        UpdaterError::Serialization(_) => "invalid_json",
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => "signature",
        #[cfg(target_os = "windows")]
        UpdaterError::Extract(_) => "extract",
        UpdaterError::InvalidUpdaterFormat | UpdaterError::BinaryNotFoundInArchive => {
            "invalid_format"
        }
        UpdaterError::Io(io_err) => classify_io_error(io_err),
        UpdaterError::TempDirNotOnSameMountPoint => "temp_dir_mount",
        UpdaterError::TempDirNotFound => "temp_dir",
        UpdaterError::PreviousAppNotRestored(_) => "restore_failed",
        UpdaterError::AuthenticationFailed => "auth_failed",
        UpdaterError::DebInstallFailed | UpdaterError::PackageInstallFailed => "pkg_install",
        UpdaterError::EmptyEndpoints
        | UpdaterError::UnsupportedArch
        | UpdaterError::UnsupportedOs
        | UpdaterError::FailedToDetermineExtractPath
        | UpdaterError::UrlParse(_)
        | UpdaterError::InsecureTransportProtocol
        | UpdaterError::Semver(_)
        | UpdaterError::Http(_)
        | UpdaterError::InvalidHeaderValue(_)
        | UpdaterError::InvalidHeaderName(_)
        | UpdaterError::FormatDate
        | UpdaterError::Tauri(_) => "config",
        _ => "unknown",
    }
}

pub(crate) fn format_updater_error_code(stage: &'static str, err: &UpdaterError) -> String {
    format!("{stage}.{}", classify_updater_error(err))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt;
    use std::path::PathBuf;

    const ALL_STAGES: &[&str] = &[
        UPDATER_BUILD_FAILED,
        UPDATER_CHECK_FAILED,
        UPDATER_AUTO_BUILD_FAILED,
        UPDATER_AUTO_CHECK_FAILED,
        UPDATER_DOWNLOAD_FAILED,
        UPDATER_INSTALL_FAILED,
    ];

    const ALL_REASONS: &[&str] = &[
        "timeout",
        "dns",
        "tls",
        "connect",
        "http_429",
        "http_5xx",
        "http_4xx",
        "network",
        "release_not_found",
        "target_not_found",
        "invalid_json",
        "signature",
        "extract",
        "invalid_format",
        "io_perm",
        "io_not_found",
        "disk_full",
        "io",
        "temp_dir_mount",
        "temp_dir",
        "restore_failed",
        "auth_failed",
        "pkg_install",
        "config",
        "unknown",
    ];

    fn is_valid_analytics_and_client_error_slug(slug: &str) -> bool {
        if slug.is_empty() || slug.len() > 48 {
            return false;
        }
        let bytes = slug.as_bytes();
        if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
            return false;
        }
        bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-'))
    }

    #[derive(Debug)]
    struct DummyErr(&'static str, Option<Box<dyn StdError + 'static>>);
    impl fmt::Display for DummyErr {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }
    impl StdError for DummyErr {
        fn source(&self) -> Option<&(dyn StdError + 'static)> {
            self.1.as_deref()
        }
    }

    #[test]
    fn every_stage_x_reason_combination_is_bounded_0_pii_valid_slug() {
        for &stage in ALL_STAGES {
            for &reason in ALL_REASONS {
                let code = format!("{stage}.{reason}");
                assert!(
                    is_valid_analytics_and_client_error_slug(&code),
                    "invalid slug: {code} (len={})",
                    code.len()
                );
                assert_eq!(
                    crate::native_telemetry::sanitize_analytics_slug(&code),
                    code,
                    "native_telemetry altered slug: {code}"
                );
            }
        }
    }

    #[test]
    fn classifies_updater_variants_with_zero_pii_leakage() {
        let pii_url = "https://alice:secret_tok@private.example.com/Users/alice/update.json";
        let cases: Vec<(UpdaterError, &str)> = vec![
            (UpdaterError::ReleaseNotFound, "release_not_found"),
            (UpdaterError::TargetNotFound(pii_url.into()), "target_not_found"),
            (UpdaterError::TargetsNotFound(vec![pii_url.into()]), "target_not_found"),
            (
                UpdaterError::Network(format!(
                    "Download request failed with status: 429 Too Many Requests ({pii_url})"
                )),
                "http_429",
            ),
            (
                UpdaterError::Network(
                    "https://status.example.com/release failed with status: 503 Service Unavailable"
                        .into(),
                ),
                "http_5xx",
            ),
            (
                UpdaterError::Network("download failed status: 500ms elapsed".into()),
                "network",
            ),
            (
                UpdaterError::Network("status 429".into()),
                "http_429",
            ),
            (
                UpdaterError::Network("https://status404.example.com/update.json failed".into()),
                "network",
            ),
            (
                UpdaterError::Network("https://mystatus: 503.example.com/".into()),
                "network",
            ),
            (
                UpdaterError::Network("Download request failed with status: 404 Not Found".into()),
                "http_4xx",
            ),
            (
                UpdaterError::Network(format!("connection dropped for {pii_url}")),
                "network",
            ),
            (
                UpdaterError::Serialization(serde_json::from_str::<serde_json::Value>("{").unwrap_err()),
                "invalid_json",
            ),
            (UpdaterError::SignatureUtf8(pii_url.into()), "signature"),
            (UpdaterError::MissingSignedVersion, "signature"),
            (
                UpdaterError::SignedVersionMismatch {
                    signed: "1.0.0".into(),
                    announced: "2.0.0".into(),
                },
                "signature",
            ),
            (UpdaterError::InvalidUpdaterFormat, "invalid_format"),
            (UpdaterError::BinaryNotFoundInArchive, "invalid_format"),
            (
                UpdaterError::Io(std::io::Error::new(ErrorKind::PermissionDenied, pii_url)),
                "io_perm",
            ),
            (
                UpdaterError::Io(std::io::Error::new(ErrorKind::NotFound, pii_url)),
                "io_not_found",
            ),
            (
                UpdaterError::Io(std::io::Error::new(ErrorKind::StorageFull, pii_url)),
                "disk_full",
            ),
            #[cfg(unix)]
            (
                UpdaterError::Io(std::io::Error::from_raw_os_error(28)),
                "disk_full",
            ),
            #[cfg(unix)]
            (
                UpdaterError::Io(std::io::Error::from_raw_os_error(112)),
                "io",
            ),
            #[cfg(windows)]
            (
                UpdaterError::Io(std::io::Error::from_raw_os_error(112)),
                "disk_full",
            ),
            #[cfg(windows)]
            (
                UpdaterError::Io(std::io::Error::from_raw_os_error(39)),
                "disk_full",
            ),
            #[cfg(windows)]
            (
                UpdaterError::Io(std::io::Error::from_raw_os_error(28)),
                "io",
            ),
            (
                UpdaterError::Io(std::io::Error::new(ErrorKind::TimedOut, pii_url)),
                "timeout",
            ),
            (
                UpdaterError::Io(std::io::Error::other(pii_url)),
                "io",
            ),
            (UpdaterError::TempDirNotOnSameMountPoint, "temp_dir_mount"),
            (UpdaterError::TempDirNotFound, "temp_dir"),
            (
                UpdaterError::PreviousAppNotRestored(PathBuf::from("/Users/alice/Alook.app")),
                "restore_failed",
            ),
            (UpdaterError::AuthenticationFailed, "auth_failed"),
            (UpdaterError::DebInstallFailed, "pkg_install"),
            (UpdaterError::PackageInstallFailed, "pkg_install"),
            (UpdaterError::EmptyEndpoints, "config"),
            (UpdaterError::UnsupportedArch, "config"),
            (UpdaterError::UnsupportedOs, "config"),
            (UpdaterError::FailedToDetermineExtractPath, "config"),
            (UpdaterError::InsecureTransportProtocol, "config"),
            (UpdaterError::FormatDate, "config"),
        ];

        for (err, expected) in cases {
            assert_eq!(classify_updater_error(&err), expected);
            let code = format_updater_error_code(UPDATER_AUTO_CHECK_FAILED, &err);
            assert_eq!(code, format!("updater_auto_check_failed.{expected}"));
            assert!(is_valid_analytics_and_client_error_slug(&code));
            assert!(!code.contains("alice"));
            assert!(!code.contains("secret"));
            assert!(!code.contains("example"));
        }
    }

    #[test]
    fn classifies_dns_and_tls_from_source_chain_without_url_false_positives() {
        let dns = DummyErr(
            "error sending request for url (https://alice@secret.internal/)",
            Some(Box::new(DummyErr(
                "dns error: failed to lookup address information: nodename nor servname provided",
                None,
            ))),
        );
        assert_eq!(classify_error_source_chain(dns.source()), Some("dns"));

        // Typed rustls::Error alert (Display is "received fatal alert: ProtocolVersion",
        // containing none of "tls"/"ssl"/"certificate"/"handshake").
        let rustls_wrapped = DummyErr(
            "client error (Connect)",
            Some(Box::new(rustls::Error::AlertReceived(
                rustls::AlertDescription::ProtocolVersion,
            ))),
        );
        assert_eq!(classify_error_source_chain(rustls_wrapped.source()), Some("tls"));

        // Outer error embeds URL containing "ddns"/"ssl"/"tls", inner error is plain connect refused:
        // walking from err.source() skips outer URL and avoids false-positive dns/tls classification.
        let url_false_positive = DummyErr(
            "error sending request for url (https://ddns.ssl.tls.example.com/update.json)",
            Some(Box::new(DummyErr("connection refused", None))),
        );
        assert_eq!(classify_error_source_chain(url_false_positive.source()), None);
    }

    #[tokio::test]
    async fn classifies_real_reqwest_http_status_timeout_and_connect_errors() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn serve_once(path: &'static str, response: &'static str, delay_ms: u64) -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf).await;
                    if delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    }
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                }
            });
            format!("http://{addr}{path}")
        }

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_millis(120))
            .build()
            .unwrap();

        for (resp, expected) in [
            ("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n", "http_429"),
            ("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n", "http_5xx"),
            ("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", "http_4xx"),
        ] {
            let url = serve_once("/manifest.json", resp, 0).await;
            let err = client.get(&url).send().await.unwrap().error_for_status().unwrap_err();
            assert_eq!(classify_updater_error(&UpdaterError::Reqwest(err)), expected);
        }

        // Timeout
        let slow_url =
            serve_once("/manifest.json", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}", 500)
                .await;
        let timeout_err = client.get(&slow_url).send().await.unwrap_err();
        assert_eq!(classify_updater_error(&UpdaterError::Reqwest(timeout_err)), "timeout");

        // Invalid JSON decode on URL containing ddns/ssl/tls tokens must stay "invalid_json"
        let bad_json_url = serve_once(
            "/ddns/ssl/tls/certificate/manifest.json",
            "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nnot",
            0,
        )
        .await;
        let decode_err = client
            .get(&bad_json_url)
            .send()
            .await
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap_err();
        assert_eq!(classify_updater_error(&UpdaterError::Reqwest(decode_err)), "invalid_json");

        // Connect refused on closed local port with ddns/ssl/tls URL tokens must stay "connect"
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let connect_err = client
            .get(format!("http://{closed_addr}/ddns/ssl/tls/manifest.json"))
            .send()
            .await
            .unwrap_err();
        assert_eq!(classify_updater_error(&UpdaterError::Reqwest(connect_err)), "connect");
    }
}
