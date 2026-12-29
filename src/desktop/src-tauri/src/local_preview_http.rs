use super::{ProxyConfig, ValidatedTarget, ANNOTATE_PATH_PREFIX};
use bytes::Bytes;
use http::header::{self, HeaderMap, HeaderName, HeaderValue};
use http::{Method, Request, Response, StatusCode, Version};
use http_body_util::BodyExt;
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::collections::{HashSet, VecDeque};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::{convert::Infallible, future::Future, io, pin::Pin, task::{Context, Poll}, time::Duration};
use subtle::ConstantTimeEq;
use tokio::{net::TcpStream, sync::watch, task::JoinHandle, time::{timeout, Sleep}};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTML_INJECT_BYTES: usize = 8 * 1024 * 1024;
const MAX_REQ_BODY_BYTES: usize = 16 * 1024 * 1024;
const IO_HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const IO_BODY_TIMEOUT: Duration = Duration::from_secs(30);
const BR: StatusCode = StatusCode::BAD_REQUEST;
const FB: StatusCode = StatusCode::FORBIDDEN;
const BG: StatusCode = StatusCode::BAD_GATEWAY;
type HttpErr = (StatusCode, &'static str);

struct ProxyBody {
    prefix: VecDeque<Bytes>,
    rest: Option<Incoming>,
    idle: Option<Duration>,
    sleep: Option<Pin<Box<Sleep>>>,
}
fn full_body(b: Bytes) -> ProxyBody {
    ProxyBody { prefix: (!b.is_empty()).then_some(b).into_iter().collect(), rest: None, idle: None, sleep: None }
}
impl Body for ProxyBody {
    type Data = Bytes;
    type Error = io::Error;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        if let Some(c) = self.prefix.pop_front() { return Poll::Ready(Some(Ok(Frame::data(c)))); }
        let Some(rest) = self.rest.as_mut() else { return Poll::Ready(None); };
        match Pin::new(rest).poll_frame(cx) {
            Poll::Ready(res) => { self.sleep = None; Poll::Ready(res.map(|r| r.map_err(io::Error::other))) }
            Poll::Pending => {
                if let Some(d) = self.idle {
                    if self.sleep.get_or_insert_with(|| Box::pin(tokio::time::sleep(d))).as_mut().poll(cx).is_ready() {
                        return Poll::Ready(Some(Err(io::Error::new(io::ErrorKind::TimedOut, "idle"))));
                    }
                }
                Poll::Pending
            }
        }
    }
    fn is_end_stream(&self) -> bool { self.prefix.is_empty() && self.rest.as_ref().is_none_or(Body::is_end_stream) }
    fn size_hint(&self) -> SizeHint {
        if self.rest.is_none() { SizeHint::with_exact(self.prefix.iter().map(Bytes::len).sum::<usize>() as u64) }
        else { SizeHint::default() }
    }
}
pub(super) async fn wait_shutdown(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow_and_update() && rx.changed().await.is_ok() {}
}
fn hdr_tokens(h: &HeaderMap, name: HeaderName) -> impl Iterator<Item = &str> {
    h.get_all(name).iter().filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(',').map(str::trim)).filter(|t| !t.is_empty())
}
fn hdr_has(h: &HeaderMap, name: HeaderName, tok: &str) -> bool {
    hdr_tokens(h, name).any(|t| t.eq_ignore_ascii_case(tok))
}
fn hdr_eq(v: &HeaderValue, exp: &str) -> bool { v.to_str().is_ok_and(|s| s.eq_ignore_ascii_case(exp)) }
fn parse_cl(h: &HeaderMap) -> Option<u64> {
    h.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse().ok())
}
fn text_resp(status: StatusCode, msg: &'static str) -> Response<ProxyBody> {
    let mut r = Response::new(full_body(Bytes::from_static(msg.as_bytes())));
    *r.status_mut() = status;
    for (k, v) in [(header::CONTENT_TYPE, "text/plain; charset=utf-8"),
        (header::CACHE_CONTROL, "no-store"), (header::CONNECTION, "close")]
    { r.headers_mut().insert(k, HeaderValue::from_static(v)); }
    r
}
fn is_hop(name: &str, conn: &[String]) -> bool {
    matches!(name, "connection" | "upgrade" | "keep-alive" | "proxy-connection"
        | "proxy-authenticate" | "proxy-authorization" | "te" | "trailer")
        || (!matches!(name, "origin" | "referer") && conn.iter().any(|t| t == name))
}
fn validate_request(req: &Request<Incoming>, cfg: &ProxyConfig) -> Result<bool, HttpErr> {
    let (h, m) = (req.headers(), req.method());
    if !matches!(req.version(), Version::HTTP_11 | Version::HTTP_10)
        || req.uri().scheme().is_some() || req.uri().authority().is_some() || !req.uri().path().starts_with('/')
    { return Err((BR, "Unsupported request line")); }
    if h.contains_key(header::EXPECT) { return Err((StatusCode::EXPECTATION_FAILED, "Expect not supported")); }
    if h.contains_key(header::TRANSFER_ENCODING) && h.contains_key(header::CONTENT_LENGTH) {
        return Err((BR, "Conflicting framing headers"));
    }
    let cl = parse_cl(h);
    if cl.is_some_and(|n| n > MAX_REQ_BODY_BYTES as u64) { return Err((StatusCode::PAYLOAD_TOO_LARGE, "Too large")); }
    let upg: Vec<&str> = hdr_tokens(h, header::UPGRADE).collect();
    let ws = !upg.is_empty() && hdr_has(h, header::CONNECTION, "upgrade");
    if ws && (!upg.iter().all(|t| t.eq_ignore_ascii_case("websocket"))
        || *m != Method::GET || h.contains_key(header::TRANSFER_ENCODING) || cl.is_some_and(|n| n > 0))
    { return Err((BR, "Invalid WebSocket upgrade")); }
    let hosts: Vec<_> = h.get_all(header::HOST).iter().collect();
    if hosts.len() != 1 { return Err((BR, "Missing or duplicate Host header")); }
    if !hdr_eq(hosts[0], &cfg.proxy_origin[7..]) { return Err((FB, "Host mismatch")); }
    let origins: Vec<_> = h.get_all(header::ORIGIN).iter().collect();
    let sites: Vec<_> = h.get_all("sec-fetch-site").iter().collect();
    let (origin_eq, sites_same) = (
        origins.len() == 1 && hdr_eq(origins[0], &cfg.proxy_origin),
        sites.iter().all(|s| hdr_eq(s, "same-origin")),
    );
    if ws {
        return if !origin_eq { Err((FB, "WS origin rejected")) }
            else if !sites_same { Err((FB, "WS fetch site rejected")) } else { Ok(true) };
    }
    if origins.iter().any(|o| !hdr_eq(o, &cfg.proxy_origin)) { return Err((FB, "Cross-origin")); }
    if !matches!(*m, Method::GET | Method::HEAD | Method::OPTIONS) && !origin_eq && (sites.is_empty() || !sites_same) {
        return Err((FB, "Unsafe method"));
    }
    let nav = matches!(*m, Method::GET | Method::HEAD)
        && h.get_all("sec-fetch-dest").iter().any(|d| hdr_eq(d, "iframe"))
        && h.get_all("sec-fetch-mode").iter().any(|v| hdr_eq(v, "navigate"));
    if !sites_same && !nav { return Err((FB, "Cross-site rejected")); }
    Ok(false)
}
fn rewrite_origin_prefix(value: &str, from: &str, to: &str) -> Option<String> {
    value.as_bytes().get(..from.len()).is_some_and(|b| b.eq_ignore_ascii_case(from.as_bytes()))
        .then(|| &value[from.len()..]).filter(|r| r.is_empty() || r.starts_with(['/', '?', '#']))
        .map(|r| format!("{to}{r}"))
}
pub(super) fn rewrite_location_header(value: &str, port: u16, ipv6: bool, proxy_origin: &str) -> String {
    let mut hosts = vec![format!("localhost:{port}"), format!("127.0.0.1:{port}")];
    if ipv6 { hosts.push(format!("[::1]:{port}")); }
    if port == 80 { hosts.extend(["localhost".into(), "127.0.0.1".into()]); if ipv6 { hosts.push("[::1]".into()); } }
    hosts.iter().flat_map(|h| [format!("http://{h}"), format!("//{h}")])
        .find_map(|p| rewrite_origin_prefix(value, &p, proxy_origin)).unwrap_or_else(|| value.into())
}
fn is_csp_nh(tok: &str) -> bool {
    let l = tok.to_ascii_lowercase();
    l.ends_with('\'') && ["'nonce-", "'sha256-", "'sha384-", "'sha512-"].iter().any(|p| l.starts_with(p))
}
fn ensure_csp(name: &str, toks: &[&str], is_script: bool) -> String {
    let req = if is_script { "'self'" } else { "'unsafe-inline'" };
    let mut kept: Vec<&str> = toks.iter().copied().filter(|t| !t.eq_ignore_ascii_case("'none'")
        && !(is_script && t.eq_ignore_ascii_case("'strict-dynamic'")) && !(!is_script && is_csp_nh(t))).collect();
    if !kept.iter().any(|t| t.eq_ignore_ascii_case(req) || (is_script && *t == "*")) { kept.push(req); }
    format!("{name} {}", kept.join(" "))
}
pub(super) fn rewrite_csp_header(value: &str) -> Option<String> {
    let has = |d: &[&str], x: &str| d.iter().any(|t| t.eq_ignore_ascii_case(x));
    let ps: Vec<String> = value.split(',').filter_map(|policy| {
        let (mut kept, mut seen, mut s, mut se, mut sa, mut def) =
            (Vec::new(), HashSet::new(), false, false, false, None);
        for dir in policy.trim().split(';').map(str::trim).filter(|d| !d.is_empty()) {
            let mut parts = dir.split_ascii_whitespace();
            let name = parts.next().unwrap_or("");
            let low = name.to_ascii_lowercase();
            if low.is_empty() || low == "frame-ancestors" || !seen.insert(low.clone()) { continue; }
            let toks: Vec<&str> = parts.collect();
            match low.as_str() {
                "script-src" | "script-src-elem" => { s = true; kept.push(ensure_csp(name, &toks, true)); }
                "style-src" | "style-src-elem" | "style-src-attr" => {
                    (se, sa) = (se || low != "style-src-attr", sa || low != "style-src-elem");
                    kept.push(ensure_csp(name, &toks, false));
                }
                _ => { if low == "default-src" && def.is_none() { def = Some(toks); } kept.push(dir.into()); }
            }
        }
        if let Some(d) = def {
            if !s && !((has(&d, "'self'") || d.contains(&"*")) && !has(&d, "'strict-dynamic'")) {
                kept.push(ensure_csp("script-src", &d, true));
            }
            if !(has(&d, "'unsafe-inline'") && !d.iter().any(|t| is_csp_nh(t))) {
                if let Some(dir) = match (se, sa) {
                    (false, false) => Some("style-src"), (false, true) => Some("style-src-elem"),
                    (true, false) => Some("style-src-attr"), (true, true) => None,
                } { kept.push(ensure_csp(dir, &d, false)); }
            }
        }
        (!kept.is_empty()).then(|| kept.join("; "))
    }).collect();
    (!ps.is_empty()).then(|| ps.join(", "))
}
fn find_last_tag(html: &[u8], tag: &[u8]) -> Option<usize> {
    let (mut i, mut last) = (0, None);
    while i < html.len() {
        if html[i..].starts_with(b"<!--") {
            let Some(end) = html[i + 4..].windows(3).position(|w| w == b"-->") else { break };
            i += end + 7;
        } else if html[i..].len() >= tag.len() && html[i..i + tag.len()].eq_ignore_ascii_case(tag) {
            (last, i) = (Some(i), i + tag.len());
        } else { i += 1; }
    }
    last
}
pub(super) fn inject_annotate_script_tag(html: &[u8], proxy_origin: &str, bridge_token: &str) -> Vec<u8> {
    let tag = format!(r#"<script src="{proxy_origin}{ANNOTATE_PATH_PREFIX}{bridge_token}.js" defer></script>"#);
    let at = find_last_tag(html, b"</body>").or_else(|| find_last_tag(html, b"</head>")).unwrap_or(html.len());
    [&html[..at], tag.as_bytes(), &html[at..]].concat()
}
fn rewrite_hdr(v: &HeaderValue, f: impl FnOnce(&str) -> Option<String>) -> HeaderValue {
    std::str::from_utf8(v.as_bytes()).ok().and_then(f)
        .and_then(|s| HeaderValue::from_bytes(s.as_bytes()).ok()).unwrap_or_else(|| v.clone())
}
pub(super) async fn connect_loopback(target: &ValidatedTarget, dur: Duration) -> io::Result<TcpStream> {
    let mut addrs = vec![SocketAddr::from((Ipv4Addr::LOCALHOST, target.port))];
    if target.allow_ipv6_loopback { addrs.push(SocketAddr::from((Ipv6Addr::LOCALHOST, target.port))); }
    for addr in addrs {
        debug_assert!(addr.ip().is_loopback());
        if let Ok(Ok(s)) = timeout(dur, TcpStream::connect(addr)).await { return Ok(s); }
    }
    Err(io::Error::other("unreachable"))
}
fn serve_annotate_script(method: &Method, path: &str, cfg: &ProxyConfig) -> Response<ProxyBody> {
    let exp = format!("{ANNOTATE_PATH_PREFIX}{}.js", cfg.bridge_token);
    if path.len() != exp.len() || !bool::from(path.as_bytes().ct_eq(exp.as_bytes())) {
        return text_resp(StatusCode::NOT_FOUND, "Not Found");
    }
    if !matches!(*method, Method::GET | Method::HEAD) {
        return text_resp(StatusCode::METHOD_NOT_ALLOWED, "Disallowed");
    }
    let bytes = if *method == Method::GET { Bytes::from(cfg.annotate_js.clone()) } else { Bytes::new() };
    let mut r = Response::new(full_body(bytes));
    for (k, v) in [
        (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CONNECTION, "close"),
        (HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
    ] { r.headers_mut().insert(k, HeaderValue::from_static(v)); }
    if *method == Method::HEAD {
        if let Ok(cl) = HeaderValue::from_str(&cfg.annotate_js.len().to_string()) {
            r.headers_mut().insert(header::CONTENT_LENGTH, cl);
        }
    }
    r
}
async fn collect_req_body(mut body: Incoming) -> Result<Bytes, HttpErr> {
    if body.is_end_stream() { return Ok(Bytes::new()); }
    let mut out = Vec::new();
    while let Some(frame) = timeout(IO_BODY_TIMEOUT, body.frame()).await.map_err(|_| (BG, "Body timeout"))? {
        let f = frame.map_err(|_| (BR, "Invalid request body"))?;
        if let Some(d) = f.data_ref() {
            if out.len().saturating_add(d.len()) > MAX_REQ_BODY_BYTES {
                return Err((StatusCode::PAYLOAD_TOO_LARGE, "Too large"));
            }
            out.extend_from_slice(d);
        } else if f.trailers_ref().is_some_and(|t| t.keys()
            .any(|k| matches!(k.as_str(), "content-length" | "transfer-encoding" | "host" | "connection")))
        { return Err((BR, "Forbidden trailer")); }
    }
    Ok(Bytes::from(out))
}
fn build_upstream_req(
    method: &Method, pq: &str, h: &HeaderMap, body: Bytes, is_ws: bool, cfg: &ProxyConfig,
) -> Result<Request<ProxyBody>, HttpErr> {
    let force_id = !is_ws && (h.get(header::ACCEPT).is_none() || h.get_all(header::ACCEPT).iter()
        .filter_map(|v| v.to_str().ok()).any(|v| v.to_ascii_lowercase().contains("text/html") || v.contains("*/*")));
    let conn: Vec<String> = hdr_tokens(h, header::CONNECTION).map(str::to_ascii_lowercase).collect();
    let mut req = Request::builder().method(method.clone()).uri(pq).body(full_body(body)).map_err(|_| (BR, "Bad req"))?;
    let dst = req.headers_mut();
    dst.insert(header::HOST, HeaderValue::from_str(&cfg.target.upstream_host_header).map_err(|_| (BR, "Bad host"))?);
    for (k, v) in h {
        let low = k.as_str();
        if matches!(low, "host" | "content-length" | "transfer-encoding")
            || is_hop(low, &conn) || (force_id && low == "accept-encoding") { continue; }
        let val = if matches!(low, "origin" | "referer") {
            rewrite_hdr(v, |s| rewrite_origin_prefix(s, &cfg.proxy_origin, &cfg.target.upstream_origin))
        } else { v.clone() };
        dst.append(k.clone(), val);
    }
    if force_id { dst.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity")); }
    if is_ws { dst.insert(header::UPGRADE, HeaderValue::from_static("websocket")); }
    dst.insert(header::CONNECTION, HeaderValue::from_static(if is_ws { "Upgrade" } else { "close" }));
    Ok(req)
}
async fn proxy_http_response(
    method: &Method, up: Response<Incoming>, cfg: &ProxyConfig,
) -> Result<Response<ProxyBody>, HttpErr> {
    let (status, uh, up_cl) = (up.status(), up.headers(), parse_cl(up.headers()));
    let media = uh.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        .unwrap_or("").split(';').next().unwrap_or("").trim();
    let (is_html, is_sse) = (media.eq_ignore_ascii_case("text/html"), media.eq_ignore_ascii_case("text/event-stream"));
    let is_comp = uh.get_all(header::CONTENT_ENCODING).iter()
        .any(|v| { let e = v.to_str().unwrap_or("").trim(); !e.is_empty() && !e.eq_ignore_ascii_case("identity") });
    let conn: Vec<String> = hdr_tokens(uh, header::CONNECTION).map(str::to_ascii_lowercase).collect();
    let mut headers = HeaderMap::with_capacity(uh.len() + 2);
    for (k, v) in uh {
        let low = k.as_str();
        if matches!(low, "x-frame-options" | "content-length" | "transfer-encoding") || is_hop(low, &conn) { continue; }
        match low {
            "content-security-policy" => if let Some(u) = v.to_str().ok().and_then(rewrite_csp_header)
                .and_then(|s| HeaderValue::from_str(&s).ok()) { headers.append(k.clone(), u); },
            "location" => {
                let (port, ipv6, po) = (cfg.target.port, cfg.target.allow_ipv6_loopback, &cfg.proxy_origin);
                headers.append(k.clone(), rewrite_hdr(v, |s| Some(rewrite_location_header(s, port, ipv6, po))));
            }
            _ => { headers.append(k.clone(), v.clone()); }
        }
    }
    if let Ok(fa) = HeaderValue::from_str(&format!("frame-ancestors {}", cfg.app_origin)) {
        headers.append(header::CONTENT_SECURITY_POLICY, fa);
    }
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    let has_body = *method != Method::HEAD && !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED);
    let mut up_body = up.into_body();
    let body = if has_body && is_html && !is_comp && up_cl.is_none_or(|n| n <= MAX_HTML_INJECT_BYTES as u64) {
        let (mut buf, mut ov) = (Vec::new(), None);
        while let Some(f) = timeout(IO_BODY_TIMEOUT, up_body.frame()).await.map_err(|_| (BG, "HTML timeout"))? {
            if let Some(d) = f.map_err(|_| (BG, "HTML read failed"))?.data_ref() {
                if buf.len().saturating_add(d.len()) > MAX_HTML_INJECT_BYTES { ov = Some(d.clone()); break; }
                buf.extend_from_slice(d);
            }
        }
        if let Some(d) = ov {
            let prefix = (!buf.is_empty()).then(|| Bytes::from(buf)).into_iter().chain([d]).collect();
            ProxyBody { prefix, rest: Some(up_body), idle: Some(IO_BODY_TIMEOUT), sleep: None }
        } else { full_body(Bytes::from(inject_annotate_script_tag(&buf, &cfg.proxy_origin, &cfg.bridge_token))) }
    } else {
        if !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED) {
            if let Some(cl) = up_cl.and_then(|n| HeaderValue::from_str(&n.to_string()).ok()) {
                headers.insert(header::CONTENT_LENGTH, cl);
            }
        }
        let idle = (!is_sse).then_some(IO_BODY_TIMEOUT);
        if !has_body { full_body(Bytes::new()) }
        else { ProxyBody { prefix: VecDeque::new(), rest: Some(up_body), idle, sleep: None } }
    };
    let mut r = Response::new(body);
    (*r.status_mut(), *r.headers_mut()) = (status, headers);
    Ok(r)
}
async fn handle_request(
    mut req: Request<Incoming>, cfg: Arc<ProxyConfig>, shutdown_rx: watch::Receiver<bool>,
    ws_slot: Arc<Mutex<Option<JoinHandle<()>>>>,
) -> Result<Response<ProxyBody>, HttpErr> {
    let wants_ws = validate_request(&req, &cfg)?;
    if req.uri().path().starts_with(ANNOTATE_PATH_PREFIX) {
        return Ok(serve_annotate_script(req.method(), req.uri().path(), &cfg));
    }
    let cl_upg = wants_ws.then(|| hyper::upgrade::on(&mut req));
    let (parts, incoming) = req.into_parts();
    let pq = parts.uri.path_and_query().map_or("/", |p| p.as_str());
    let body = if wants_ws { Bytes::new() } else { collect_req_body(incoming).await? };
    let up_req = build_upstream_req(&parts.method, pq, &parts.headers, body, wants_ws, &cfg)?;
    fn bg<E>(_: E) -> HttpErr { (BG, "Upstream HTTP error") }
    let up = connect_loopback(&cfg.target, Duration::from_secs(5)).await.map_err(bg)?;
    let (mut sender, conn) = timeout(
        IO_HEADER_TIMEOUT, hyper::client::conn::http1::Builder::new().handshake(TokioIo::new(up)),
    ).await.map_err(bg)?.map_err(bg)?;
    let mut rx = shutdown_rx.clone();
    tokio::spawn(async move { tokio::select! { _ = wait_shutdown(&mut rx) => {} _ = conn.with_upgrades() => {} } });
    let mut up_resp = timeout(IO_HEADER_TIMEOUT, sender.send_request(up_req)).await.map_err(bg)?.map_err(bg)?;
    if up_resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        let ws_ok = wants_ws && hdr_has(up_resp.headers(), header::UPGRADE, "websocket")
            && hdr_has(up_resp.headers(), header::CONNECTION, "upgrade");
        let Some(cl_upg) = cl_upg.filter(|_| ws_ok) else {
            return Err((BG, if wants_ws { "Invalid WebSocket upgrade response" } else { "Unexpected 101 response" }));
        };
        let up_upg = hyper::upgrade::on(&mut up_resp);
        let mut resp = Response::new(full_body(Bytes::new()));
        (*resp.status_mut(), *resp.headers_mut()) = (StatusCode::SWITCHING_PROTOCOLS, up_resp.headers().clone());
        let h = tokio::spawn(async move {
            if let (Ok(cl), Ok(up)) = tokio::join!(cl_upg, up_upg) {
                let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(cl), &mut TokioIo::new(up)).await;
            }
        });
        *ws_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(h);
        return Ok(resp);
    }
    proxy_http_response(&parts.method, up_resp, &cfg).await
}
pub(super) async fn handle_connection(
    client: TcpStream, cfg: Arc<ProxyConfig>, mut shutdown_rx: watch::Receiver<bool>,
) -> io::Result<()> {
    let ws_slot: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::new(Mutex::new(None));
    let (cfg_s, rx_s, slot_s) = (Arc::clone(&cfg), shutdown_rx.clone(), Arc::clone(&ws_slot));
    let svc = service_fn(move |req| {
        let (c, r, s) = (Arc::clone(&cfg_s), rx_s.clone(), Arc::clone(&slot_s));
        async move { Ok::<_, Infallible>(handle_request(req, c, r, s).await.unwrap_or_else(|(e, m)| text_resp(e, m))) }
    });
    let conn = hyper::server::conn::http1::Builder::new().keep_alive(false).timer(TokioTimer::new())
        .header_read_timeout(IO_HEADER_TIMEOUT).max_buf_size(MAX_HEADER_BYTES)
        .serve_connection(TokioIo::new(client), svc).with_upgrades();
    tokio::select! {
        _ = wait_shutdown(&mut shutdown_rx) => {
            if let Some(h) = ws_slot.lock().unwrap_or_else(|e| e.into_inner()).take() { h.abort(); }
        }
        _ = conn => {
            let handle = ws_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(mut h) = handle {
                tokio::select! { _ = wait_shutdown(&mut shutdown_rx) => h.abort(), _ = &mut h => {} }
            }
        }
    }
    Ok(())
}
