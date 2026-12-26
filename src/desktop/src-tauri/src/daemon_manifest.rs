#![allow(dead_code)]

use minisign_verify::{PublicKey, Signature, StreamVerifier};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use url::Url;

pub(crate) const DEFAULT_RELEASE_BASE_URL: &str = "https://releases.alook.ai";
pub(crate) const DAEMON_MINISIGN_PUBLIC_KEYS: &[&str] = &[
    "RWT8m33rlQbJLuXevzbPAf4wXnykOLORd9WOMEhyIQz6fVq7ebHx/a9W",
];

pub(crate) const MANIFEST_MAX_BYTES: usize = 256 * 1024;
pub(crate) const MINISIG_MAX_BYTES: usize = 4 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ManagedReleaseChannel {
    Stable,
    Prerelease,
}

impl ManagedReleaseChannel {
    pub(crate) fn manifest_filename(self) -> &'static str {
        match self {
            Self::Stable => "manifest.json",
            Self::Prerelease => "manifest-prerelease.json",
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Prerelease => "prerelease",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DaemonManifestArtifact {
    pub(crate) version: String,
    pub(crate) min_security_version: String,
    pub(crate) tag: String,
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) fallback_url: Option<String>,
    pub(crate) sig_url: String,
    #[serde(default)]
    pub(crate) fallback_sig_url: Option<String>,
    pub(crate) sha256: String,
    pub(crate) size_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeRuntimeTargetArtifact {
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) fallback_url: Option<String>,
    pub(crate) sha256: String,
    pub(crate) size_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeRuntimeManifest {
    pub(crate) version: String,
    pub(crate) targets: BTreeMap<String, NodeRuntimeTargetArtifact>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignedDaemonManifest {
    pub(crate) schema_version: u32,
    pub(crate) channel: ManagedReleaseChannel,
    pub(crate) published_at: String,
    pub(crate) daemon: DaemonManifestArtifact,
    #[serde(default)]
    pub(crate) node_runtime: Option<NodeRuntimeManifest>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VerifiedTrustedComment {
    pub(crate) timestamp: u64,
    pub(crate) file: String,
    pub(crate) version: String,
    pub(crate) min_security_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VerifiedDaemonManifest {
    pub(crate) manifest: SignedDaemonManifest,
    pub(crate) trusted: VerifiedTrustedComment,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ManagedSemver {
    pub(crate) major: u64,
    pub(crate) minor: u64,
    pub(crate) patch: u64,
    pub(crate) prerelease: Vec<String>,
}

impl ManagedSemver {
    pub(crate) fn meets_floor(&self, floor: (u64, u64, u64)) -> bool {
        let tuple = (self.major, self.minor, self.patch);
        tuple > floor || (tuple == floor && self.prerelease.is_empty())
    }
}

fn parse_semver_core(raw: &str, strict: bool) -> Option<ManagedSemver> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.lines().count() != 1 {
        return None;
    }
    let rest = if strict {
        if trimmed.contains('+') {
            return None;
        }
        trimmed
    } else {
        let stripped = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        stripped.split_once('+').map_or(stripped, |(lhs, _)| lhs)
    };
    let (core, pre_raw) = match rest.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p)),
        Some(_) => return None,
        None => (rest, None),
    };
    let mut parts = core.split('.');
    let parse_num = |seg: Option<&str>| -> Option<u64> {
        let seg = seg?;
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if strict && seg.len() > 1 && seg.starts_with('0') {
            return None;
        }
        seg.parse().ok()
    };
    let major = parse_num(parts.next())?;
    let minor = parse_num(parts.next())?;
    let patch = parse_num(parts.next())?;
    if parts.next().is_some() {
        return None;
    }
    let mut prerelease = Vec::new();
    if let Some(pre) = pre_raw {
        for ident in pre.split('.') {
            if ident.is_empty()
                || !ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            prerelease.push(ident.to_string());
        }
    }
    Some(ManagedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

pub(crate) fn parse_managed_semver(raw: &str) -> Option<ManagedSemver> {
    parse_semver_core(raw, true)
}

pub(crate) fn parse_loose_semver(raw: &str) -> Option<ManagedSemver> {
    parse_semver_core(raw, false)
}

pub(crate) fn compare_managed_semver(left: &str, right: &str) -> Result<std::cmp::Ordering, String> {
    let a = parse_managed_semver(left)
        .ok_or_else(|| format!("invalid managed semver: {left}"))?;
    let b = parse_managed_semver(right)
        .ok_or_else(|| format!("invalid managed semver: {right}"))?;
    let core_cmp = (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch));
    if core_cmp != std::cmp::Ordering::Equal {
        return Ok(core_cmp);
    }
    match (a.prerelease.is_empty(), b.prerelease.is_empty()) {
        (true, true) => Ok(std::cmp::Ordering::Equal),
        (true, false) => Ok(std::cmp::Ordering::Greater),
        (false, true) => Ok(std::cmp::Ordering::Less),
        (false, false) => {
            let max_len = a.prerelease.len().max(b.prerelease.len());
            for i in 0..max_len {
                match (a.prerelease.get(i), b.prerelease.get(i)) {
                    (None, Some(_)) => return Ok(std::cmp::Ordering::Less),
                    (Some(_), None) => return Ok(std::cmp::Ordering::Greater),
                    (Some(la), Some(rb)) => {
                        if la == rb {
                            continue;
                        }
                        let a_num = la.bytes().all(|ch| ch.is_ascii_digit());
                        let b_num = rb.bytes().all(|ch| ch.is_ascii_digit());
                        return Ok(match (a_num, b_num) {
                            (true, true) => {
                                let an: u64 = la.parse().unwrap_or(0);
                                let bn: u64 = rb.parse().unwrap_or(0);
                                an.cmp(&bn)
                            }
                            (true, false) => std::cmp::Ordering::Less,
                            (false, true) => std::cmp::Ordering::Greater,
                            (false, false) => la.cmp(rb),
                        });
                    }
                    (None, None) => break,
                }
            }
            Ok(std::cmp::Ordering::Equal)
        }
    }
}

pub(crate) fn managed_semver_gte(left: &str, right: &str) -> Result<bool, String> {
    Ok(compare_managed_semver(left, right)? != std::cmp::Ordering::Less)
}

pub(crate) fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn parse_trusted_comment(trusted_comment: &str) -> Result<VerifiedTrustedComment, String> {
    if trusted_comment.is_empty()
        || trusted_comment
            .bytes()
            .any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return Err("invalid characters in Minisign trusted comment".to_string());
    }
    let mut fields = HashMap::<&str, &str>::new();
    for part in trusted_comment.split('\t') {
        if part == "hashed" {
            continue;
        }
        let Some((key, val)) = part.split_once(':') else {
            return Err("malformed Minisign trusted comment field".to_string());
        };
        if key.is_empty() || val.is_empty() || fields.contains_key(key) {
            return Err(format!(
                "invalid or duplicate Minisign trusted comment field: {key}"
            ));
        }
        fields.insert(key, val);
    }

    let raw_ts = fields
        .get("timestamp")
        .ok_or_else(|| "Minisign trusted comment missing timestamp".to_string())?;
    if raw_ts.starts_with('0') || !raw_ts.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Minisign trusted comment has invalid timestamp".to_string());
    }
    let timestamp = raw_ts
        .parse::<u64>()
        .map_err(|_| "Minisign trusted comment timestamp overflow".to_string())?;
    if timestamp == 0 {
        return Err("Minisign trusted comment timestamp must be positive".to_string());
    }

    let file = fields
        .get("file")
        .ok_or_else(|| "Minisign trusted comment missing file".to_string())?
        .to_string();
    let version = fields
        .get("version")
        .ok_or_else(|| "Minisign trusted comment missing version".to_string())?
        .to_string();
    let min_security_version = fields.get("min_security_version").map(|v| (*v).to_string());

    Ok(VerifiedTrustedComment {
        timestamp,
        file,
        version,
        min_security_version,
    })
}

pub(crate) fn decode_strict_minisign_signature(sig_text: &str) -> Result<Signature, String> {
    if sig_text.len() > MINISIG_MAX_BYTES {
        return Err("Minisign signature exceeds maximum byte size".to_string());
    }
    let normalized = sig_text
        .strip_suffix("\r\n")
        .or_else(|| sig_text.strip_suffix('\n'))
        .unwrap_or(sig_text);
    let lines: Vec<&str> = normalized.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    if lines.len() != 4 {
        return Err(format!(
            "Minisign signature must contain exactly 4 lines (got {})",
            lines.len()
        ));
    }
    if !lines[0].starts_with("untrusted comment: ") {
        return Err("Minisign signature line 1 must start with 'untrusted comment: '".to_string());
    }
    if !lines[2].starts_with("trusted comment: ") {
        return Err("Minisign signature line 3 must start with 'trusted comment: '".to_string());
    }
    Signature::decode(normalized).map_err(|err| format!("invalid Minisign signature: {err}"))
}

pub(crate) fn parse_minisign_public_keys(raw_keys: &[&str]) -> Result<Vec<PublicKey>, String> {
    if raw_keys.is_empty() {
        return Err("at least one Minisign public key is required".to_string());
    }
    raw_keys
        .iter()
        .map(|raw| {
            let trimmed = raw.trim();
            if trimmed.contains('\n') {
                PublicKey::decode(trimmed)
            } else {
                PublicKey::from_base64(trimmed)
            }
            .map_err(|err| format!("invalid Minisign public key: {err}"))
        })
        .collect()
}

pub(crate) fn verify_minisign_bytes(
    data: &[u8],
    sig_text: &str,
    public_keys: &[&str],
    expected_file: Option<&str>,
    expected_version: Option<&str>,
    expected_min_security_version: Option<&str>,
) -> Result<VerifiedTrustedComment, String> {
    let signature = decode_strict_minisign_signature(sig_text)?;
    let parsed_keys = parse_minisign_public_keys(public_keys)?;
    let trusted = parse_trusted_comment(signature.trusted_comment())?;

    let mut verified = false;
    let mut last_error = String::from("Minisign signature verification failed");
    for key in &parsed_keys {
        // Strictly reject legacy non-prehashed `Ed` signatures (`allow_legacy = false`).
        match key.verify(data, &signature, false) {
            Ok(()) => {
                verified = true;
                break;
            }
            Err(err) => {
                last_error = format!("Minisign signature verification failed: {err}");
            }
        }
    }
    if !verified {
        return Err(last_error);
    }

    validate_trusted_bindings(
        &trusted,
        expected_file,
        expected_version,
        expected_min_security_version,
    )?;
    Ok(trusted)
}

pub(crate) fn validate_trusted_bindings(
    trusted: &VerifiedTrustedComment,
    expected_file: Option<&str>,
    expected_version: Option<&str>,
    expected_min_security_version: Option<&str>,
) -> Result<(), String> {
    if let Some(expected) = expected_file {
        if trusted.file != expected {
            return Err(format!(
                "Minisign trusted file mismatch: expected {expected}, got {}",
                trusted.file
            ));
        }
    }
    if let Some(expected) = expected_version {
        if trusted.version != expected {
            return Err(format!(
                "Minisign trusted version mismatch: expected {expected}, got {}",
                trusted.version
            ));
        }
    }
    if let Some(expected) = expected_min_security_version {
        if trusted.min_security_version.as_deref() != Some(expected) {
            return Err(format!(
                "Minisign trusted min_security_version mismatch: expected {expected}, got {:?}",
                trusted.min_security_version
            ));
        }
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct PreparedStreamVerifier {
    keys: Vec<PublicKey>,
    signature: Signature,
    trusted: VerifiedTrustedComment,
}

impl PreparedStreamVerifier {
    pub(crate) fn new(
        sig_text: &str,
        public_keys: &[&str],
        expected_file: Option<&str>,
        expected_version: Option<&str>,
    ) -> Result<Self, String> {
        let signature = decode_strict_minisign_signature(sig_text)?;
        let keys = parse_minisign_public_keys(public_keys)?;
        let trusted = parse_trusted_comment(signature.trusted_comment())?;
        validate_trusted_bindings(&trusted, expected_file, expected_version, None)?;
        // Confirm at least one configured key matches the key ID and supports prehashed streaming.
        let mut matched_key = false;
        let mut last_err = String::from("Minisign key ID mismatch");
        for key in &keys {
            match key.verify_stream(&signature) {
                Ok(_) => {
                    matched_key = true;
                    break;
                }
                Err(err) => {
                    last_err = format!("Minisign stream init failed: {err}");
                }
            }
        }
        if !matched_key {
            return Err(last_err);
        }
        Ok(Self {
            keys,
            signature,
            trusted,
        })
    }

    pub(crate) fn start_stream(&self) -> Result<StreamVerifier<'_>, String> {
        let mut last_err = String::from("Minisign stream init failed");
        for key in &self.keys {
            match key.verify_stream(&self.signature) {
                Ok(stream) => return Ok(stream),
                Err(err) => last_err = format!("Minisign stream init failed: {err}"),
            }
        }
        Err(last_err)
    }

    pub(crate) fn trusted(&self) -> &VerifiedTrustedComment {
        &self.trusted
    }
}

pub(crate) fn validate_allowed_release_url(
    raw_url: &str,
    allow_localhost_http: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(raw_url)
        .map_err(|err| format!("invalid release URL '{raw_url}': {err}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("release URL must not embed credentials".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "release URL missing host".to_string())?
        .to_ascii_lowercase();

    if allow_localhost_http
        && parsed.scheme() == "http"
        && matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]")
    {
        return Ok(parsed);
    }

    if parsed.scheme() != "https" {
        return Err(format!("release URL must use HTTPS: {raw_url}"));
    }
    let path = parsed.path();
    let allowed = match host.as_str() {
        "releases.alook.ai" => {
            path.starts_with("/daemon/") || path.starts_with("/node/v22.")
        }
        "github.com" => path.starts_with("/alookai/alook/releases/download/daemon-v"),
        "nodejs.org" => path.starts_with("/dist/v22."),
        _ => false,
    };
    if !allowed {
        return Err(format!("release URL is not on the allowlist: {raw_url}"));
    }
    Ok(parsed)
}

pub(crate) fn validate_allowed_redirect_url(
    raw_url: &str,
    allow_localhost_http: bool,
) -> Result<Url, String> {
    if let Ok(url) = validate_allowed_release_url(raw_url, allow_localhost_http) {
        return Ok(url);
    }
    let parsed = Url::parse(raw_url)
        .map_err(|err| format!("invalid redirect URL '{raw_url}': {err}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("redirect URL must not embed credentials".to_string());
    }
    if parsed.scheme() != "https" {
        return Err(format!("redirect URL must use HTTPS: {raw_url}"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "redirect URL missing host".to_string())?
        .to_ascii_lowercase();
    if matches!(
        host.as_str(),
        "release-assets.githubusercontent.com" | "objects.githubusercontent.com"
    ) {
        return Ok(parsed);
    }
    Err(format!("redirect host is not on the allowlist: {host}"))
}

pub(crate) fn verify_signed_daemon_manifest(
    manifest_bytes: &[u8],
    sig_text: &str,
    expected_channel: ManagedReleaseChannel,
    public_keys: &[&str],
    min_allowed_timestamp: Option<u64>,
    min_allowed_security_version: Option<&str>,
    allow_localhost_http: bool,
) -> Result<VerifiedDaemonManifest, String> {
    if manifest_bytes.len() > MANIFEST_MAX_BYTES {
        return Err("manifest payload exceeds maximum byte size".to_string());
    }
    let trusted = verify_minisign_bytes(
        manifest_bytes,
        sig_text,
        public_keys,
        Some(expected_channel.manifest_filename()),
        None,
        None,
    )?;

    let manifest: SignedDaemonManifest = serde_json::from_slice(manifest_bytes)
        .map_err(|err| format!("invalid manifest JSON: {err}"))?;
    if manifest.schema_version != 1 {
        return Err(format!(
            "unsupported manifest schemaVersion: {}",
            manifest.schema_version
        ));
    }
    if manifest.channel != expected_channel {
        return Err(format!(
            "manifest channel mismatch: expected {}, got {}",
            expected_channel.as_str(),
            manifest.channel.as_str()
        ));
    }
    if parse_managed_semver(&manifest.daemon.version).is_none() {
        return Err(format!(
            "invalid manifest daemon version: {}",
            manifest.daemon.version
        ));
    }
    if parse_managed_semver(&manifest.daemon.min_security_version).is_none() {
        return Err(format!(
            "invalid manifest minSecurityVersion: {}",
            manifest.daemon.min_security_version
        ));
    }
    if manifest.daemon.tag != format!("daemon-v{}", manifest.daemon.version) {
        return Err(format!("invalid manifest daemon tag: {}", manifest.daemon.tag));
    }
    if !is_valid_sha256_hex(&manifest.daemon.sha256) {
        return Err("invalid manifest daemon sha256".to_string());
    }
    if manifest.daemon.size_bytes == 0 {
        return Err("manifest daemon sizeBytes must be positive".to_string());
    }

    validate_allowed_release_url(&manifest.daemon.url, allow_localhost_http)?;
    validate_allowed_release_url(&manifest.daemon.sig_url, allow_localhost_http)?;
    if let Some(fallback) = manifest.daemon.fallback_url.as_deref() {
        validate_allowed_release_url(fallback, allow_localhost_http)?;
    }
    if let Some(fallback_sig) = manifest.daemon.fallback_sig_url.as_deref() {
        validate_allowed_release_url(fallback_sig, allow_localhost_http)?;
    }

    if let Some(node_rt) = manifest.node_runtime.as_ref() {
        if parse_managed_semver(&node_rt.version).is_none() || !node_rt.version.starts_with("22.") {
            return Err(format!(
                "invalid manifest Node 22 LTS version: {}",
                node_rt.version
            ));
        }
        for (target_key, target) in &node_rt.targets {
            if !is_valid_sha256_hex(&target.sha256) || target.size_bytes == 0 {
                return Err(format!("invalid manifest Node target metadata: {target_key}"));
            }
            validate_allowed_release_url(&target.url, allow_localhost_http)?;
            if let Some(fallback) = target.fallback_url.as_deref() {
                validate_allowed_release_url(fallback, allow_localhost_http)?;
            }
        }
    }

    validate_trusted_bindings(
        &trusted,
        Some(expected_channel.manifest_filename()),
        Some(&manifest.daemon.version),
        Some(&manifest.daemon.min_security_version),
    )?;

    if !managed_semver_gte(&manifest.daemon.version, &manifest.daemon.min_security_version)? {
        return Err("manifest daemon version is below its own minSecurityVersion".to_string());
    }
    if let Some(min_ts) = min_allowed_timestamp {
        if trusted.timestamp < min_ts {
            return Err(format!(
                "manifest timestamp downgrade rejected ({} < {min_ts})",
                trusted.timestamp
            ));
        }
    }
    if let Some(min_sec) = min_allowed_security_version {
        if !managed_semver_gte(&manifest.daemon.version, min_sec)? {
            return Err(format!(
                "manifest version {} violates security floor {min_sec}",
                manifest.daemon.version
            ));
        }
        if !managed_semver_gte(&manifest.daemon.min_security_version, min_sec)? {
            return Err(format!(
                "manifest minSecurityVersion {} violates security floor {min_sec}",
                manifest.daemon.min_security_version
            ));
        }
    }

    Ok(VerifiedDaemonManifest { manifest, trusted })
}

/// Select the Node 22 runtime target from a verified manifest.
/// On Windows ARM64, cleanly falls back to `win32-x64` when `win32-arm64` is absent
/// from the signed manifest (matching x64 Desktop under Prism/WoW64).
pub(crate) fn select_node_runtime_target<'a>(
    node_runtime: &'a NodeRuntimeManifest,
    os: &str,
    arch: &str,
    is_windows_arm64_host: bool,
) -> Result<(&'static str, &'a NodeRuntimeTargetArtifact), String> {
    let candidates: &[&'static str] = match (os, arch, is_windows_arm64_host) {
        ("macos", "aarch64", _) => &["darwin-arm64"],
        ("macos", "x86_64", _) => &["darwin-x64"],
        ("linux", "x86_64", _) => &["linux-x64"],
        ("linux", "aarch64", _) => &["linux-arm64"],
        ("windows", "aarch64", _) | ("windows", "x86_64", true) => {
            &["win32-arm64", "win32-x64"]
        }
        ("windows", "x86_64", false) => &["win32-x64"],
        _ => return Err(format!("unsupported managed Node platform: {os}/{arch}")),
    };

    for key in candidates {
        if let Some(artifact) = node_runtime.targets.get(*key) {
            return Ok((*key, artifact));
        }
    }
    Err(format!(
        "signed manifest does not include a Node runtime target for {os}/{arch} (tried {})",
        candidates.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const K1_PUB: &str = "RWQSEhISEhISEtBKsjJ0K7SrOhNovUYV5ObQIkq3GgFrr4UgozLJd4c3";
    const K2_PUB: &str = "RWQjIyMjIyMjI6CapfR6Z1mAL/lV+NwtKhSlyZ0jvpf4ZBJ/+Tg0VaTw";
    const SAMPLE_PAYLOAD: &[u8] = b"alook-managed-slot-test-payload";
    const MANIFEST_JSON: &str = r#"{"schemaVersion":1,"channel":"stable","publishedAt":"2026-12-23T00:00:00Z","daemon":{"version":"0.1.120","minSecurityVersion":"0.1.115","tag":"daemon-v0.1.120","url":"https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz","fallbackUrl":"https://github.com/alookai/alook/releases/download/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz","sigUrl":"https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz.minisig","fallbackSigUrl":"https://github.com/alookai/alook/releases/download/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz.minisig","sha256":"1ae91371137ef7a69ba5cf8643ec593a8ea58b4c4a91460a6e666281018607d6","sizeBytes":31},"nodeRuntime":{"version":"22.24.0","targets":{"darwin-arm64":{"url":"https://releases.alook.ai/node/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz","fallbackUrl":"https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sizeBytes":1024},"win32-x64":{"url":"https://releases.alook.ai/node/v22.24.0/node-v22.24.0-win-x64.zip","fallbackUrl":"https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","sizeBytes":2048}}}}"#;
    const MANIFEST_SIG_K1: &str = "untrusted comment: signature from test key\nRUQSEhISEhISEg1mBZzX1XDkRmD/9oTlMK/Pv+28wN898vQ6hsJbZLj9bFCWX/xWPaztzDRtbQwFZKgpqThy354CdEwefP4iAQs=\ntrusted comment: timestamp:1798000100\tfile:manifest.json\tversion:0.1.120\tmin_security_version:0.1.115\nrvVREmw/tOo8FG4o0XIspJgnaP7z5qc+Znb5h20CGlMD6tVtRbOMrw2ghkS+wnV4NvX20iYuj9JizV1C8i8VBQ==\n";
    const MANIFEST_SIG_K2_HASHED: &str = "untrusted comment: signature from test key\nRUQjIyMjIyMjI5kqVbMP/F3hC15cTOV4F811xqi280YSwSzsoxGWqrRT5I/EQ0mtK3xjb5z32olyp8nFHcWyPRs9aOZb2RU4KAM=\ntrusted comment: timestamp:1798000101\tfile:manifest.json\tversion:0.1.120\tmin_security_version:0.1.115\thashed\n3MnHUeFe7r9Q/oo9L2gl+/0l6GMSnr9cilrEqBQpabR3fNr0ZCSGGkfQc/pSVMuQfyERpSqXFNNDSAQkw4W6BQ==\n";
    const TARBALL_SIG_K1: &str = "untrusted comment: signature from test key\nRUQSEhISEhISEl5zb6ZB5spyrQUtfAZX/2SE560Z0JSV8nWvnSldWYz3ODen7IUG2NenBb3bb73294TDQBGHdeJDhfEsFBOMswY=\ntrusted comment: timestamp:1798000100\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120\nAn7trrV7dNMr5vKzuEuhbyJxtXLM3RC1dBIMgF9mSsSsvHAqIBz/RYpjUIgE8Gt7TeVF7Run1d8lIDv6Wj22BA==\n";
    const TARBALL_SIG_LEGACY_ED: &str = "untrusted comment: signature from test key\nRWQSEhISEhISElSaL7XV643H5GDT73I5eNf8ahuN4Vzsqa6yZS7Gb4pLcDZNgmrfn+Ml6/DFADwRyIt2y9G+J/VdshvlT66LIgg=\ntrusted comment: timestamp:1798000100\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120\nz9hJJR1SGWoMhsjAtyRncAhBviUV1zhjexIFzLPHM0LcysTJxGnejfaeQvPSnJ/Z6C5rgoQox8+aQPSS1we0BA==\n";

    #[test]
    fn decodes_embedded_production_raw_42_byte_public_key() {
        let keys = parse_minisign_public_keys(DAEMON_MINISIGN_PUBLIC_KEYS).unwrap();
        assert_eq!(keys.len(), 1);
    }

    #[test]
    fn verifies_prehashed_ed_and_key_rotation_and_rejects_legacy_or_extra_lines() {
        // Streaming + one-shot verification succeed for prehashed ED.
        let trusted = verify_minisign_bytes(
            SAMPLE_PAYLOAD,
            TARBALL_SIG_K1,
            &[K1_PUB, K2_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
            None,
        )
        .unwrap();
        assert_eq!(trusted.timestamp, 1798000100);

        let prepared = PreparedStreamVerifier::new(
            TARBALL_SIG_K1,
            &[K1_PUB, K2_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
        )
        .unwrap();
        let mut stream = prepared.start_stream().unwrap();
        stream.update(&SAMPLE_PAYLOAD[..10]);
        stream.update(&SAMPLE_PAYLOAD[10..]);
        stream.finalize().unwrap();

        // Legacy non-prehashed Ed is strictly rejected.
        let legacy_err = verify_minisign_bytes(
            SAMPLE_PAYLOAD,
            TARBALL_SIG_LEGACY_ED,
            &[K1_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
            None,
        )
        .unwrap_err();
        assert!(legacy_err.contains("Unexpected") || legacy_err.contains("verification failed"));
        assert!(PreparedStreamVerifier::new(
            TARBALL_SIG_LEGACY_ED,
            &[K1_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
        )
        .is_err());

        // Extra 5th trailing line is strictly rejected.
        let extra_line = format!("{TARBALL_SIG_K1}extra trailing line\n");
        let extra_err = decode_strict_minisign_signature(&extra_line).err().unwrap();
        assert!(extra_err.contains("exactly 4 lines"));

        // Tampered payload byte is rejected.
        let mut tampered = SAMPLE_PAYLOAD.to_vec();
        tampered[0] ^= 0xff;
        assert!(verify_minisign_bytes(
            &tampered,
            TARBALL_SIG_K1,
            &[K1_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
            None,
        )
        .is_err());

        // Filename / version mismatch rejected.
        assert!(verify_minisign_bytes(
            SAMPLE_PAYLOAD,
            TARBALL_SIG_K1,
            &[K1_PUB],
            Some("other.tar.gz"),
            Some("0.1.120"),
            None,
        )
        .is_err());
    }

    #[test]
    fn verifies_signed_manifest_rotation_hashed_flag_and_anti_downgrade_floors() {
        let verified = verify_signed_daemon_manifest(
            MANIFEST_JSON.as_bytes(),
            MANIFEST_SIG_K1,
            ManagedReleaseChannel::Stable,
            &[K1_PUB, K2_PUB],
            Some(1798000050),
            Some("0.1.114"),
            false,
        )
        .unwrap();
        assert_eq!(verified.manifest.daemon.version, "0.1.120");
        assert_eq!(verified.trusted.timestamp, 1798000100);

        // Key rotation (K2) + trailing literal `hashed` flag accepted.
        let rotated = verify_signed_daemon_manifest(
            MANIFEST_JSON.as_bytes(),
            MANIFEST_SIG_K2_HASHED,
            ManagedReleaseChannel::Stable,
            &[K1_PUB, K2_PUB],
            Some(1798000100),
            Some("0.1.115"),
            false,
        )
        .unwrap();
        assert_eq!(rotated.trusted.timestamp, 1798000101);

        // Timestamp downgrade rejected.
        let ts_err = verify_signed_daemon_manifest(
            MANIFEST_JSON.as_bytes(),
            MANIFEST_SIG_K1,
            ManagedReleaseChannel::Stable,
            &[K1_PUB],
            Some(1798000200),
            None,
            false,
        )
        .unwrap_err();
        assert!(ts_err.contains("timestamp downgrade"));

        // minSecurityVersion downgrade rejected.
        let sec_err = verify_signed_daemon_manifest(
            MANIFEST_JSON.as_bytes(),
            MANIFEST_SIG_K1,
            ManagedReleaseChannel::Stable,
            &[K1_PUB],
            None,
            Some("0.1.116"),
            false,
        )
        .unwrap_err();
        assert!(sec_err.contains("security floor"));

        // Windows ARM64 falls back cleanly to win32-x64 when win32-arm64 is absent.
        let node_rt = verified.manifest.node_runtime.as_ref().unwrap();
        let (target_key, artifact) =
            select_node_runtime_target(node_rt, "windows", "x86_64", true).unwrap();
        assert_eq!(target_key, "win32-x64");
        assert!(artifact.url.ends_with("node-v22.24.0-win-x64.zip"));
    }

    #[test]
    fn enforces_release_and_redirect_url_allowlists() {
        assert!(validate_allowed_release_url(
            "https://releases.alook.ai/daemon/manifest.json",
            false
        )
        .is_ok());
        assert!(validate_allowed_release_url(
            "https://github.com/alookai/alook/releases/download/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz",
            false
        )
        .is_ok());
        assert!(validate_allowed_release_url(
            "https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz",
            false
        )
        .is_ok());
        assert!(validate_allowed_redirect_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset/123",
            false
        )
        .is_ok());

        // Reject HTTP, embedded creds, untrusted hosts, and non-v22 Node paths.
        for bad in [
            "http://releases.alook.ai/daemon/manifest.json",
            "https://user:pass@releases.alook.ai/daemon/manifest.json",
            "https://evil.example.com/daemon/manifest.json",
            "https://nodejs.org/dist/v20.10.0/node-v20.10.0-darwin-arm64.tar.gz",
            "https://github.com/other/repo/releases/download/v1/a.tar.gz",
        ] {
            assert!(validate_allowed_release_url(bad, false).is_err(), "expected reject: {bad}");
        }
    }
}
