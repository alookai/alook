use serde::Serialize;
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::{
    net::TcpListener,
    sync::{watch, Semaphore},
};
use url::{Host, Url};

#[path = "local_preview_http.rs"]
mod http;

const MAX_ACTIVE_SESSIONS: usize = 32;
const MAX_CONCURRENT_CONNS: usize = 256;
const ANNOTATE_PATH_PREFIX: &str = "/__alook_annotate_";
const ANNOTATE_SCRIPT_START_MARKER: &str = "// @alook-annotate-script-start";
const ANNOTATE_SCRIPT_END_MARKER: &str = "// @alook-annotate-script-end";
const SHARED_ANNOTATE_SCRIPT_SOURCE: &str =
    include_str!("../../../shared/src/lib/html-preview-annotate-script.ts");

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPreviewSessionInfo {
    pub session_id: String,
    pub proxy_url: String,
    pub proxy_origin: String,
    pub target_url: String,
    pub bridge_token: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct ValidatedTarget {
    port: u16,
    upstream_host_header: String,
    upstream_origin: String,
    allow_ipv6_loopback: bool,
    suffix: String,
    canonical_url: String,
}
struct ProxyConfig {
    target: ValidatedTarget,
    proxy_origin: String,
    app_origin: String,
    bridge_token: String,
    annotate_js: Vec<u8>,
}
#[derive(Default)]
pub struct LocalPreviewProxyState {
    sessions: Mutex<HashMap<String, (u16, watch::Sender<bool>)>>,
}
pub fn close_all(app: &AppHandle) {
    if let Some(proxy) = app.try_state::<LocalPreviewProxyState>() { proxy.close_all_sessions(); }
}
pub fn is_active_url(app: &AppHandle, url: &Url) -> bool {
    app.try_state::<LocalPreviewProxyState>().is_some_and(|proxy| proxy.is_active_proxy_url(url))
}
fn check_capacity_and_port(
    sessions: &HashMap<String, (u16, watch::Sender<bool>)>,
    port: u16,
) -> Result<(), String> {
    if sessions.len() >= MAX_ACTIVE_SESSIONS {
        return Err(format!(
            "Too many local preview panels open (max {MAX_ACTIVE_SESSIONS})"
        ));
    }
    if sessions.values().any(|(p, _)| *p == port) {
        return Err("Cannot preview an active local preview proxy port".into());
    }
    Ok(())
}
impl LocalPreviewProxyState {
    pub fn new() -> Self { Self::default() }
    fn lock_sessions(&self) -> MutexGuard<'_, HashMap<String, (u16, watch::Sender<bool>)>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn is_active_proxy_url(&self, url: &Url) -> bool {
        matches!(url.host(), Some(Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST)
            && url.scheme() == "http" && url.username().is_empty() && url.password().is_none()
            && url.port_or_known_default().is_some_and(|p| self.lock_sessions().values().any(|(port, _)| *port == p))
    }
    pub fn close_all_sessions(&self) {
        for (_, (_, tx)) in self.lock_sessions().drain().collect::<Vec<_>>() { let _ = tx.send(true); }
    }
    fn close_session(&self, session_id: &str) {
        if let Some((_, tx)) = self.lock_sessions().remove(session_id) { let _ = tx.send(true); }
    }
    async fn open_session_with_script(
        &self, caller_url: &Url, target_url: &str, annotate_body: &str,
    ) -> Result<LocalPreviewSessionInfo, String> {
        let app_origin = caller_url.origin().ascii_serialization();
        if (!app_origin.starts_with("http://") && !app_origin.starts_with("https://"))
            || app_origin.bytes().any(|b| b <= b' ' || b == b';')
        { return Err("Unsupported caller application origin".into()); }
        let caller_port = (caller_url.scheme() == "http"
            && matches!(caller_url.host_str(), Some("localhost" | "127.0.0.1")))
            .then(|| caller_url.port_or_known_default()).flatten();
        let target = validate_target_url(target_url, caller_port)?;
        check_capacity_and_port(&self.lock_sessions(), target.port)?;
        http::connect_loopback(&target, Duration::from_secs(2)).await
            .map_err(|_| "Unable to reach local server".to_string())?;
        let (session_id, bridge_token) = (random_hex(16)?, random_hex(24)?);
        let annotate_js = build_annotate_bridge_js(&app_origin, &bridge_token, annotate_body)?.into_bytes();
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await.map_err(|e| format!("Failed to bind local preview proxy: {e}"))?;
        let proxy_port = listener.local_addr().map_err(|e| format!("Proxy addr error: {e}"))?.port();
        if proxy_port == target.port { return Err("Cannot preview an active local preview proxy port".into()); }
        let proxy_origin = format!("http://127.0.0.1:{proxy_port}");
        let proxy_url = format!("{proxy_origin}{}", target.suffix);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        {
            let mut guard = self.lock_sessions();
            check_capacity_and_port(&guard, target.port)?;
            guard.insert(session_id.clone(), (proxy_port, shutdown_tx));
        }
        let target_url_str = target.canonical_url.clone();
        let cfg = Arc::new(ProxyConfig {
            target,
            proxy_origin: proxy_origin.clone(),
            app_origin,
            bridge_token: bridge_token.clone(),
            annotate_js,
        });
        let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS));
        tokio::spawn(async move {
            loop {
                match tokio::select! {
                    _ = http::wait_shutdown(&mut shutdown_rx) => break,
                    acc = listener.accept() => acc,
                } {
                    Ok((stream, peer)) if peer.ip().is_loopback() => {
                        let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                            let _ = http::reject_overloaded(stream).await;
                            continue;
                        };
                        let (c, rx) = (Arc::clone(&cfg), shutdown_rx.clone());
                        tokio::spawn(async move {
                            let _permit = permit;
                            let _ = http::handle_connection(stream, c, rx).await;
                        });
                    }
                    Ok(_) => {}
                    Err(_) => {
                        tokio::select! {
                            _ = http::wait_shutdown(&mut shutdown_rx) => break,
                            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
                        }
                    }
                }
            }
        });
        Ok(LocalPreviewSessionInfo { session_id, proxy_url, proxy_origin, target_url: target_url_str, bridge_token })
    }
    #[cfg(test)]
    pub(crate) fn insert_test_port(&self, session_id: &str, proxy_port: u16) {
        self.lock_sessions().insert(session_id.into(), (proxy_port, watch::channel(false).0));
    }
}
impl Drop for LocalPreviewProxyState { fn drop(&mut self) { self.close_all_sessions(); } }

fn map_local_preview_error(message: impl Into<String>) -> crate::ipc_error::TauriCommandError {
    let msg = message.into();
    if msg == "untrusted_caller" {
        return crate::ipc_error::TauriCommandError::new("untrusted_caller", "Caller is not trusted");
    }
    if msg.starts_with("Too many local preview panels open") {
        return crate::ipc_error::TauriCommandError::new("local_preview_limit_reached", msg)
            .with_param("max", MAX_ACTIVE_SESSIONS);
    }
    let code = if msg.starts_with("Cannot preview ") {
        "local_preview_reserved_port"
    } else if msg == "Unable to reach local server" {
        "local_preview_unreachable"
    } else if msg.starts_with("Local preview ") || msg == "Invalid local preview URL" {
        "local_preview_invalid_url"
    } else {
        "local_preview_open_failed"
    };
    crate::ipc_error::TauriCommandError::new(code, msg)
}

#[tauri::command]
pub async fn local_preview_open(
    window: WebviewWindow, state: State<'_, LocalPreviewProxyState>, target_url: String,
) -> Result<LocalPreviewSessionInfo, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    let caller_url = window
        .url()
        .map_err(|_| map_local_preview_error("Unable to determine caller window URL"))?;
    let body = extract_annotate_script(SHARED_ANNOTATE_SCRIPT_SOURCE)
        .map_err(|e| map_local_preview_error(format!("Annotate script unavailable: {e}")))?;
    state
        .open_session_with_script(&caller_url, &target_url, body)
        .await
        .map_err(map_local_preview_error)
}
#[tauri::command]
pub async fn local_preview_close(
    window: WebviewWindow, state: State<'_, LocalPreviewProxyState>, session_id: String,
) -> Result<(), crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    state.close_session(&session_id);
    Ok(())
}
fn validate_target_url(raw: &str, caller_port: Option<u16>) -> Result<ValidatedTarget, String> {
    let trimmed = raw.trim();
    if trimmed.as_bytes().get(..7).is_none_or(|b| !b.eq_ignore_ascii_case(b"http://")) {
        return Err("Local preview URL must use http://".into());
    }
    let authority = &trimmed[7..][..trimmed[7..].find(['/', '?', '#']).unwrap_or(trimmed.len() - 7)];
    if authority.is_empty() || authority.contains(['@', '\\']) || authority.bytes().any(|b| b <= b' ' || b == 0x7f) {
        return Err("Local preview URL authority is invalid".into());
    }
    let (raw_host, raw_port) = authority.split_once(':').ok_or("Local preview URL must specify an explicit port")?;
    let port: u16 = (!raw_port.is_empty() && raw_port.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw_port.parse().ok()).flatten().filter(|&p| p > 0)
        .ok_or("Local preview URL port must be 1-65535")?;
    let host = raw_host.to_ascii_lowercase();
    let allow_ipv6_loopback = match host.as_str() {
        "localhost" => true, "127.0.0.1" => false,
        _ => return Err("Local preview host must strictly be localhost or 127.0.0.1".into()),
    };
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid local preview URL")?;
    if parsed.scheme() != "http" || !parsed.username().is_empty() || parsed.password().is_some()
        || parsed.host_str() != Some(host.as_str()) || parsed.port_or_known_default() != Some(port)
    { return Err("Local preview URL failed canonical validation".into()); }
    if caller_port == Some(port) { return Err("Cannot preview Alook's own or active proxy port".into()); }
    let q = parsed.query().map_or(String::new(), |q| format!("?{q}"));
    let f = parsed.fragment().map_or(String::new(), |f| format!("#{f}"));
    let suffix = format!("{}{q}{f}", parsed.path());
    let canonical_url = format!("http://{host}:{port}{suffix}");
    let upstream_origin = if port == 80 { format!("http://{host}") } else { format!("http://{host}:{port}") };
    Ok(ValidatedTarget {
        port, upstream_host_header: format!("{host}:{port}"), upstream_origin,
        allow_ipv6_loopback, suffix, canonical_url,
    })
}
fn random_hex(num_bytes: usize) -> Result<String, String> {
    let mut bytes = vec![0u8; num_bytes];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed to generate token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
pub(crate) fn extract_annotate_script(source: &str) -> Result<&str, &'static str> {
    let start = source.find(ANNOTATE_SCRIPT_START_MARKER).ok_or("missing start marker")?;
    let after = &source[start + ANNOTATE_SCRIPT_START_MARKER.len()..];
    let rest = &after[after.find('\n').map_or(after.len(), |i| i + 1)..];
    let body = rest[..rest.find(ANNOTATE_SCRIPT_END_MARKER).ok_or("missing end marker")?].trim();
    (!body.is_empty()).then_some(body).ok_or("empty script body")
}
fn build_annotate_bridge_js(app_origin: &str, bridge_token: &str, body: &str) -> Result<String, String> {
    let parent_origin = serde_json::to_string(app_origin).map_err(|e| format!("Serialize origin: {e}"))?;
    let token = serde_json::to_string(bridge_token).map_err(|e| format!("Serialize token: {e}"))?;
    Ok(format!(
        r#"(() => {{
  if (window.__alookAnnotateBridgeInstalled) return;
  window.__alookAnnotateBridgeInstalled = true;
  const PARENT_ORIGIN = {parent_origin}, BRIDGE_TOKEN = {token};
  const curPath = () => location.pathname + location.search + location.hash;
  let lastPath = curPath();
  function send(type, payload) {{
    if (!window.parent || window.parent === window) return;
    const extra = type === "alook-html-ready" || type === "alook-html-annotate-pick" ? {{ path: curPath() }} : null;
    try {{
      const msg = Object.assign({{ type, bridgeToken: BRIDGE_TOKEN }}, extra, payload || {{}});
      window.parent.postMessage(msg, PARENT_ORIGIN);
    }} catch (_) {{}}
  }}
  const emitNav = () => {{
    const p = curPath();
    if (p !== lastPath) {{ lastPath = p; send("alook-html-annotate-nav", {{ path: p }}); }}
  }};
  try {{
    for (const fn of ["pushState", "replaceState"]) {{
      const orig = history[fn];
      if (typeof orig === "function") history[fn] = function () {{
        const r = orig.apply(this, arguments); emitNav(); return r;
      }};
    }}
  }} catch (_) {{}}
  window.addEventListener("popstate", emitNav);
  window.addEventListener("hashchange", emitNav);
{body}
  window.addEventListener("message", (e) => {{
    if (e.source !== window.parent || e.origin !== PARENT_ORIGIN) return;
    const d = e.data;
    if (!d || typeof d !== "object" || d.bridgeToken !== BRIDGE_TOKEN) return;
    if (d.type === "alook-html-annotate-mode") setAnnotateMode(d.enabled === true);
    else if (d.type === "alook-html-annotate-pins") setAnnotatePins(d.ids, d.activeId);
  }});
  const emitReady = () => {{ lastPath = curPath(); send("alook-html-ready"); }};
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", emitReady, {{ once: true }});
  else emitReady();
}})();
"#
    ))
}

#[cfg(test)]
#[path = "local_preview_proxy_tests.rs"]
mod tests;
