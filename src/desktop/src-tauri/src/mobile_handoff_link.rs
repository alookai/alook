#![cfg_attr(not(mobile), allow(dead_code))]

use crate::app_origin::{app_origin, is_trusted_app_origin};
use crate::native_command_guard::caller_allowed_with_taint;
use std::fmt;
use url::Url;

pub const HANDOFF_TTL_MS: u64 = 60_000;
pub const MOBILE_HANDOFF_PATH: &str = "/sign-in/mobile";

const NATIVE_SCHEME: &str = "ai.alook";
const NATIVE_HOST: &str = "sign-in";
const NATIVE_PATH: &str = "/mobile";
const MAX_URL_BYTES: usize = 512;
const MIN_TOKEN_LEN: usize = 32;
const MAX_TOKEN_LEN: usize = 128;
const B64URL_32_BYTES_LEN: usize = 43;

pub fn is_valid_handoff_token(value: &str) -> bool {
    (MIN_TOKEN_LEN..=MAX_TOKEN_LEN).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_valid_b64url_32(value: &str) -> bool {
    value.len() == B64URL_32_BYTES_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub fn parse_handoff_url(url: &Url, is_dev: bool) -> Option<String> {
    if url.as_str().len() > MAX_URL_BYTES {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return None;
    }

    let is_universal_or_app_link =
        is_trusted_app_origin(url, is_dev) && url.path() == MOBILE_HANDOFF_PATH;
    let is_custom_scheme = url.scheme() == NATIVE_SCHEME
        && url.host_str() == Some(NATIVE_HOST)
        && url.port().is_none()
        && url.path() == NATIVE_PATH;

    if !is_universal_or_app_link && !is_custom_scheme {
        return None;
    }

    let fragment = url.fragment()?;
    let mut token: Option<&str> = None;
    let mut secret: Option<&str> = None;
    for part in fragment.split('&') {
        let (key, val) = part.split_once('=')?;
        match key {
            "t" if token.is_none() && is_valid_handoff_token(val) => token = Some(val),
            "s" if secret.is_none() && is_valid_b64url_32(val) => secret = Some(val),
            _ => return None,
        }
    }
    let token = token?;
    match secret {
        Some(s) => Some(format!("t={token}&s={s}")),
        None => Some(token.to_owned()),
    }
}

pub fn handoff_route_url(is_dev: bool) -> Url {
    Url::parse(&format!("{}{MOBILE_HANDOFF_PATH}", app_origin(is_dev)))
        .expect("mobile handoff route URL must parse")
}

pub fn should_navigate_to_handoff(current_url: &Url, is_dev: bool, main_tainted: bool) -> bool {
    caller_allowed_with_taint("main", current_url, is_dev, main_tainted)
        && current_url.path() != MOBILE_HANDOFF_PATH
}

struct PendingHandoff {
    token: String,
    expires_at: u64,
}

impl fmt::Debug for PendingHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingHandoff")
            .field("token", &"[redacted]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Default)]
pub struct MobileHandoffStore {
    pending: Option<PendingHandoff>,
}

impl fmt::Debug for MobileHandoffStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MobileHandoffStore")
            .field("pending", &self.pending)
            .finish()
    }
}

impl MobileHandoffStore {
    fn purge_expired(&mut self, now: u64) {
        if self
            .pending
            .as_ref()
            .is_some_and(|entry| entry.expires_at <= now)
        {
            self.pending = None;
        }
    }

    pub fn intake(&mut self, url: &Url, now: u64, is_dev: bool) -> bool {
        self.purge_expired(now);
        let Some(token) = parse_handoff_url(url, is_dev) else {
            return false;
        };
        self.pending = Some(PendingHandoff {
            token,
            expires_at: now.saturating_add(HANDOFF_TTL_MS),
        });
        true
    }

    pub fn has_pending(&mut self, now: u64) -> bool {
        self.purge_expired(now);
        self.pending.is_some()
    }

    pub fn take(&mut self, now: u64) -> Option<String> {
        self.purge_expired(now);
        self.pending.take().map(|entry| entry.token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_origin::{DEV_ORIGIN, PRODUCTION_ORIGIN};

    const NOW: u64 = 1_790_000_000_000;

    fn sample_token(ch: char) -> String {
        format!("qr_{}", ch.to_string().repeat(40))
    }

    #[test]
    fn accepts_exact_universal_app_link_and_custom_scheme_urls() {
        let token = sample_token('a');
        let universal = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={token}")).unwrap();
        assert_eq!(parse_handoff_url(&universal, false).as_deref(), Some(token.as_str()));
        assert_eq!(parse_handoff_url(&universal, true), None);

        let dev_link = Url::parse(&format!("{DEV_ORIGIN}/sign-in/mobile#t={token}")).unwrap();
        assert_eq!(parse_handoff_url(&dev_link, true).as_deref(), Some(token.as_str()));
        assert_eq!(parse_handoff_url(&dev_link, false), None);

        let custom = Url::parse(&format!("ai.alook://sign-in/mobile#t={token}")).unwrap();
        assert_eq!(parse_handoff_url(&custom, false).as_deref(), Some(token.as_str()));
        assert_eq!(parse_handoff_url(&custom, true).as_deref(), Some(token.as_str()));

        let secret = "s".repeat(43);
        let with_secret = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={token}&s={secret}")).unwrap();
        assert_eq!(
            parse_handoff_url(&with_secret, false).as_deref(),
            Some(format!("t={token}&s={secret}").as_str())
        );
        let with_pk = Url::parse(&format!(
            "ai.alook://sign-in/mobile#t={token}&s={secret}&pk={}",
            "p".repeat(43)
        )).unwrap();
        assert_eq!(parse_handoff_url(&with_pk, false), None);
        let dup_s = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={token}&s={secret}&s={secret}")).unwrap();
        assert_eq!(parse_handoff_url(&dup_s, false), None);
        let bad_s = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={token}&s=short")).unwrap();
        assert_eq!(parse_handoff_url(&bad_s, false), None);
    }

    #[test]
    fn rejects_invalid_hosts_paths_schemes_queries_and_tokens_without_touching_oauth() {
        let token = sample_token('b');
        let mut store = MobileHandoffStore::default();
        let rejected = [
            // OAuth callbacks must pass through untouched
            format!("https://auth.alook.ai/auth/native/return?attempt={token}&code={token}"),
            format!("ai.alook://auth/native/return?attempt={token}&code={token}"),
            // Wrong host / port / userinfo / scheme
            format!("https://evil.test/sign-in/mobile#t={token}"),
            format!("https://auth.alook.ai/sign-in/mobile#t={token}"),
            format!("https://alook.ai.evil.test/sign-in/mobile#t={token}"),
            format!("https://alook.ai:8443/sign-in/mobile#t={token}"),
            format!("https://user@alook.ai/sign-in/mobile#t={token}"),
            format!("http://alook.ai/sign-in/mobile#t={token}"),
            format!("alook://sign-in/mobile#t={token}"),
            format!("ai.alook.desktop://sign-in/mobile#t={token}"),
            // Wrong path or extra path segment
            format!("{PRODUCTION_ORIGIN}/sign-in#t={token}"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile/extra#t={token}"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile/#t={token}"),
            format!("ai.alook://sign-in/other#t={token}"),
            format!("ai.alook://other/mobile#t={token}"),
            format!("ai.alook://sign-in:443/mobile#t={token}"),
            // Query parameters forbidden (secret must stay in fragment)
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile?t={token}"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile?x=1#t={token}"),
            format!("ai.alook://sign-in/mobile?x=1#t={token}"),
            // Fragment format & token validation
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t="),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={}", "a".repeat(31)),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={}", "a".repeat(129)),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={token}&extra=1"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#x=1&t={token}"),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={}!", "a".repeat(40)),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={}%20", "a".repeat(40)),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={}", "a".repeat(600)),
        ];

        for raw in rejected {
            let url = Url::parse(&raw).unwrap();
            assert!(!store.intake(&url, NOW, false), "expected reject for {raw}");
            assert!(!store.has_pending(NOW));
        }
    }

    #[test]
    fn enforces_60s_expiry_single_use_consume_overwrite_and_redacted_debug() {
        let mut store = MobileHandoffStore::default();
        let first = sample_token('1');
        let second = sample_token('2');
        let first_url = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile#t={first}")).unwrap();
        let second_url = Url::parse(&format!("ai.alook://sign-in/mobile#t={second}")).unwrap();

        assert!(store.intake(&first_url, NOW, false));
        assert!(store.has_pending(NOW + HANDOFF_TTL_MS - 1));

        // Debug representation must never leak the secret token.
        let debug_repr = format!("{store:?}");
        assert!(!debug_repr.contains(&first));
        assert!(debug_repr.contains("[redacted]"));

        // Newer handoff overwrites pending token and refreshes the 60s window.
        assert!(store.intake(&second_url, NOW + 10_000, false));
        let debug_after = format!("{store:?}");
        assert!(!debug_after.contains(&second));
        assert!(debug_after.contains("[redacted]"));

        // Single-use consume returns token once, then clears slot.
        assert_eq!(store.take(NOW + 15_000).as_deref(), Some(second.as_str()));
        assert!(!store.has_pending(NOW + 15_000));
        assert_eq!(store.take(NOW + 15_000), None);

        // Exact 60s TTL expiry purges unconsumed token.
        assert!(store.intake(&first_url, NOW, false));
        assert!(!store.has_pending(NOW + HANDOFF_TTL_MS));
        assert_eq!(store.take(NOW + HANDOFF_TTL_MS), None);
    }

    #[test]
    fn handoff_route_and_navigation_guard_avoid_loops_bootstrap_and_tainted_windows() {
        assert_eq!(
            handoff_route_url(false).as_str(),
            format!("{PRODUCTION_ORIGIN}/sign-in/mobile")
        );
        assert_eq!(
            handoff_route_url(true).as_str(),
            format!("{DEV_ORIGIN}/sign-in/mobile")
        );

        let home = Url::parse(&format!("{PRODUCTION_ORIGIN}/c/me")).unwrap();
        let sign_in = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in")).unwrap();
        let handoff = Url::parse(&format!("{PRODUCTION_ORIGIN}/sign-in/mobile")).unwrap();
        let bootstrap = Url::parse("alook-recovery://localhost/bootstrap").unwrap();
        let preview = Url::parse(&format!("{PRODUCTION_ORIGIN}/c/preview/abc")).unwrap();
        let foreign = Url::parse("https://evil.test/sign-in").unwrap();

        assert!(should_navigate_to_handoff(&home, false, false));
        assert!(should_navigate_to_handoff(&sign_in, false, false));
        assert!(!should_navigate_to_handoff(&handoff, false, false));
        assert!(!should_navigate_to_handoff(&home, false, true));
        assert!(!should_navigate_to_handoff(&bootstrap, false, false));
        assert!(!should_navigate_to_handoff(&preview, false, false));
        assert!(!should_navigate_to_handoff(&foreign, false, false));
    }
}
