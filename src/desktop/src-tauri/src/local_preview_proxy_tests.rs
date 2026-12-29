#[cfg(test)]
mod suite {
    use super::super::http::{inject_annotate_script_tag, rewrite_csp_header, rewrite_location_header};
    use super::super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn read_head_raw(s: &mut TcpStream) -> (String, Vec<u8>) {
        let (mut buf, mut tmp) = (Vec::new(), [0u8; 2048]);
        while let Ok(n) = s.read(&mut tmp).await {
            if n == 0 { break; }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                return (String::from_utf8_lossy(&buf[..i]).into(), buf[i + 4..].to_vec());
            }
        }
        (String::from_utf8_lossy(&buf).into(), Vec::new())
    }
    async fn send_raw(addr: SocketAddr, req: &str) -> String {
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(req.as_bytes()).await.unwrap();
        s.flush().await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).into()
    }
    async fn open_proxy(state: &LocalPreviewProxyState, target: &str) -> Result<LocalPreviewSessionInfo, String> {
        let body = extract_annotate_script(SHARED_ANNOTATE_SCRIPT_SOURCE).unwrap();
        state.open_session_with_script(&Url::parse("https://alook.ai/c").unwrap(), target, body).await
    }

    #[test]
    fn url_validation_annotate_script_csp_html_and_location_contracts() {
        let ok = validate_target_url("http://localhost:5173/app?a=1#top", Some(3000)).unwrap();
        assert_eq!((ok.port, ok.allow_ipv6_loopback, ok.canonical_url.as_str(), ok.upstream_origin.as_str()),
            (5173, true, "http://localhost:5173/app?a=1#top", "http://localhost:5173"));
        let ok80 = validate_target_url("http://localhost:80/test", None).unwrap();
        assert_eq!((ok80.port, ok80.canonical_url.as_str(), ok80.upstream_origin.as_str()),
            (80, "http://localhost:80/test", "http://localhost"));
        assert!(!validate_target_url("http://127.0.0.1:8080/", None).unwrap().allow_ipv6_loopback);
        for bad in [
            "", "\u{4f60}\u{597d}\u{4e16}\u{754c}", "https://localhost:5173", "javascript:alert(1)",
            "file:///etc/passwd", "http://localhost", "http://127.0.0.1", "http://localhost:0",
            "http://localhost:65536", "http://localhost:abc", "http://user:pass@localhost:5173",
            "http://0.0.0.0:5173", "http://[::1]:5173", "http://127.1:5173", "http://127.0.0.2:5173",
            "http://foo.localhost:5173", "http://169.254.169.254:80/", "http://localhost:3000/c",
        ] { assert!(validate_target_url(bad, Some(3000)).is_err(), "accepted {bad}"); }
        let real = extract_annotate_script(SHARED_ANNOTATE_SCRIPT_SOURCE).unwrap();
        let js = build_annotate_bridge_js("https://alook.ai", "tok123", real).unwrap();
        assert!(real.contains("function setAnnotateMode") && !real.contains("export const")
            && js.contains(r#"document.addEventListener("DOMContentLoaded", emitReady"#)
            && !js.contains(r#"addEventListener("load", emitReady"#));
        for tok in ["location.pathname + location.search + location.hash",
            "alook-html-annotate-nav", "pushState", "replaceState", "popstate", "hashchange"]
        { assert!(js.contains(tok), "missing {tok}"); }
        for bad in ["let x = 1;", "// @alook-annotate-script-start\nlet x=1;",
            "// @alook-annotate-script-start\n \n// @alook-annotate-script-end"]
        { assert!(extract_annotate_script(bad).is_err()); }
        let (proxy, tag) = ("http://127.0.0.1:49999",
            r#"<script src="http://127.0.0.1:49999/__alook_annotate_tok123.js" defer></script>"#);
        let inj = |b: &[u8]| String::from_utf8(inject_annotate_script_tag(b, proxy, "tok123")).unwrap();
        assert!(inj(b"<html><head><base href=\"https://evil.example/\">\
            <script>var s='</head></body>';</script></head><body>hi</body></html>")
            .ends_with(&format!("{tag}</body></html>")));
        assert_eq!(inj(b"<html><body>hi</body></html><!-- template </body> -->"),
            format!("<html><body>hi{tag}</body></html><!-- template </body> -->"));
        assert!(inj(b"<html><HEAD></HEAD></html>").contains("</script></HEAD>"));
        assert!(inj(b"<div>x</div>").ends_with("</script>"));
        assert_eq!(rewrite_csp_header("frame-ancestors 'none'"), None);
        let strict = rewrite_csp_header("default-src 'none'; script-src-elem 'strict-dynamic' 'nonce-abc', \
            frame-ancestors 'self'; style-src 'self' 'nonce-abc123'").unwrap();
        assert!(!strict.contains("frame-ancestors") && !strict.contains("'strict-dynamic'")
            && !strict.contains("'nonce-abc123'") && strict.contains("script-src-elem 'nonce-abc' 'self'")
            && strict.contains("style-src 'self' 'unsafe-inline'"));
        let dup_def = rewrite_csp_header("default-src 'none'; default-src 'self'").unwrap();
        assert!(dup_def.contains("script-src 'self'") && dup_def.contains("style-src 'unsafe-inline'")
            && dup_def.matches("default-src").count() == 1);
        let def_hash = rewrite_csp_header("default-src 'self' 'sha256-xyz'").unwrap();
        assert!(def_hash.contains("style-src 'self' 'unsafe-inline'")
            && !def_hash.split("style-src").nth(1).unwrap_or("").contains("'sha256-xyz'"));
        assert_eq!(rewrite_csp_header("style-src-attr 'none'"), Some("style-src-attr 'unsafe-inline'".into()));
        let se = rewrite_csp_header("default-src 'self'; style-src-elem 'self'").unwrap();
        assert!(se.contains("style-src-elem 'self' 'unsafe-inline'"));
        assert!(se.contains("style-src-attr 'self' 'unsafe-inline'"));
        let utf8 = "https://example.com/\u{4e2d}\u{6587}\u{8def}\u{5f84}";
        for [url, exp] in [
            [utf8, utf8], ["http://localhost:5173/a", &format!("{proxy}/a")],
            ["http://[::1]:5173/a", &format!("{proxy}/a")], ["//localhost:5173/dash", &format!("{proxy}/dash")],
            ["//[::1]:5173/dash", &format!("{proxy}/dash")], ["//localhost:51730/x", "//localhost:51730/x"],
            ["http://localhost:51730/x", "http://localhost:51730/x"],
        ] { assert_eq!(rewrite_location_header(url, 5173, true, proxy), exp); }
        assert_eq!(rewrite_location_header("http://[::1]:5173/a", 5173, false, proxy), "http://[::1]:5173/a");
        assert_eq!(rewrite_location_header("//localhost/home", 80, true, proxy), format!("{proxy}/home"));
    }

    #[test]
    fn rewrite_csp_header_never_emits_duplicate_csp3_directives() {
        assert_eq!(rewrite_csp_header("frame-ancestors 'none'; frame-ancestors 'self'"), None);
        for raw in [
            "default-src 'none'; default-src 'self'",
            "DEFAULT-SRC 'none'; default-src 'self'; SCRIPT-SRC 'none'; script-src 'self'",
            "default-src 'none'; script-src 'none'; script-src 'self'; \
                script-src-elem 'strict-dynamic' 'nonce-a'; script-src-elem 'self'",
            "default-src 'none'; style-src 'none'; style-src 'self'; \
                style-src-elem 'nonce-x'; style-src-elem 'self'; \
                style-src-attr 'sha256-y'; style-src-attr 'self'",
            "default-src 'none'; style-src-elem 'self'",
            "default-src 'none'; style-src-attr 'self'",
            "default-src 'none'; script-src-elem 'self'",
            "default-src 'none'; default-src 'self'; frame-ancestors 'none'; \
                script-src-elem 'strict-dynamic' 'nonce-abc', \
                frame-ancestors 'self'; style-src 'self' 'nonce-1' 'sha256-xyz'; style-src 'none'",
        ] {
            let rewritten = rewrite_csp_header(raw).expect("expected rewritten CSP");
            for policy in rewritten.split(',') {
                let mut seen = std::collections::HashSet::new();
                for dir in policy.split(';').map(str::trim).filter(|d| !d.is_empty()) {
                    let name = dir.split_ascii_whitespace().next().unwrap().to_ascii_lowercase();
                    assert_ne!(name, "frame-ancestors", "leaked frame-ancestors in {rewritten:?}");
                    assert!(
                        seen.insert(name.clone()),
                        "duplicate CSP3 directive {name:?} in {rewritten:?} (input: {raw:?})",
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn proxy_http_ws_sse_smuggling_and_shutdown_contracts() {
        let (smuggled, up) = (Arc::new(AtomicBool::new(false)), TcpListener::bind(("127.0.0.1", 0)).await.unwrap());
        let (flag, up_port) = (Arc::clone(&smuggled), up.local_addr().unwrap().port());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = up.accept().await {
                let flag = Arc::clone(&flag);
                tokio::spawn(async move {
                    let (head, trailing) = read_head_raw(&mut sock).await;
                    let low = head.to_ascii_lowercase();
                    match head.lines().next().unwrap_or("").split(' ').nth(1).unwrap_or("/") {
                        "/big-chunked-html" => {
                            let (n, h) = (3 * 1024 * 1024, b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                                Transfer-Encoding: chunked\r\n\r\n");
                            let (part, ch) = (vec![b'X'; n], format!("{n:x};ext=dropme\r\n"));
                            let _ = sock.write_all(h).await;
                            for _ in 0..3 {
                                let _ = sock.write_all(ch.as_bytes()).await;
                                let _ = sock.write_all(&part).await;
                                let _ = sock.write_all(b"\r\n").await;
                            }
                            let _ = sock.write_all(b"4\r\nEND!\r\n0\r\n\r\n").await;
                        }
                        "/max-chunk" => { let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                            Transfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\n").await; }
                        "/chunked-json" => {
                            assert!(low.contains("\r\norigin: "));
                            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                                Connection: transfer-encoding\r\nTransfer-Encoding: chunked\r\n\r\n\
                                9\r\n{\"a\":123}\r\n0\r\n\r\n").await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        "/redirect" => { let _ = sock.write_all(format!("HTTP/1.1 302 Found\r\n\
                            Location: //localhost:{up_port}/app\r\nContent-Length: 0\r\n\r\n").as_bytes()).await; }
                        "/ws-deny" => {
                            if !trailing.is_empty() { flag.store(true, Ordering::SeqCst); }
                            let _ = sock.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\
                                Content-Length: 11\r\n\r\nws-rejected").await;
                            let ex = tokio::time::timeout(Duration::from_millis(80), sock.read(&mut [0u8; 32])).await;
                            if matches!(ex, Ok(Ok(n)) if n > 0) { flag.store(true, Ordering::SeqCst); }
                        }
                        "/no-content" => {
                            let _ = sock.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 9\r\n\r\n").await;
                        }
                        "/not-modified" => {
                            let _ = sock.write_all(b"HTTP/1.1 304 Not Modified\r\nContent-Length: 42\r\n\r\n").await;
                        }
                        "/ws-bad-101" => { let _ = sock.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n").await; }
                        "/sse" => {
                            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\n\
                                Content-Type: text/event-stream\r\n\r\ndata: hi\n\n").await;
                            tokio::time::sleep(Duration::from_secs(30)).await;
                        }
                        _ if low.contains("\r\nupgrade: websocket") => {
                            let _ = sock.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\
                                Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n").await;
                            let mut buf = [0u8; 64];
                            if let Ok(n) = sock.read(&mut buf).await { let _ = sock.write_all(&buf[..n]).await; }
                        }
                        _ => {
                            let b = "<html><head><title>App</title></head><body>Hi</body></html>";
                            let r = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                                X-Frame-Options: SAMEORIGIN\r\nContent-Length: {}\r\n\r\n{b}", b.len());
                            let _ = sock.write_all(r.as_bytes()).await;
                        }
                    }
                });
            }
        });

        let state = LocalPreviewProxyState::new();
        let session = open_proxy(&state, &format!("http://localhost:{up_port}/")).await.unwrap();
        let p = Url::parse(&session.proxy_url).unwrap().port().unwrap();
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, p));
        let req = |m: &str, path: &str, x: &str| format!("{m} {path} HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n{x}\r\n");
        let (orig, ws) = (format!("Origin: http://127.0.0.1:{p}\r\n"), "Upgrade: websocket\r\nConnection: Upgrade\r\n");
        let te = format!("{orig}Transfer-Encoding: chunked\r\n");
        let nav = "Sec-Fetch-Site: cross-site\r\nSec-Fetch-Dest: iframe\r\nSec-Fetch-Mode: navigate\r\n";
        for (raw, status) in [
            ("GET / HTTP/1.1\r\n\r\n".into(), "HTTP/1.1 400"),
            ("GET / HTTP/1.1\r\nHost: evil.com\r\n\r\n".into(), "HTTP/1.1 403"),
            (req("GET", "/", "Origin: https://evil.com\r\n"), "HTTP/1.1 403"),
            (req("GET", "/", "Sec-Fetch-Site: same-site\r\n"), "HTTP/1.1 403"),
            (req("GET", "/", "Sec-Fetch-Site: none\r\nSec-Fetch-Dest: document\r\n"), "HTTP/1.1 403"),
            (req("POST", "/", ""), "HTTP/1.1 403"),
            (req("POST", "/", "Sec-Fetch-Site: cross-site\r\n"), "HTTP/1.1 403"),
            (req("POST", "/", &format!("{orig}Content-Length: 16777217\r\n")), "HTTP/1.1 413"),
            (req("GET", "/", nav), "HTTP/1.1 200"),
            (req("GET", "/", "Referer: https://example.com/\u{4e2d}\u{6587}\u{8def}\u{5f84}\r\n"), "HTTP/1.1 200"),
            (req("GET", "/hmr", &format!("{orig}Upgrade: h2c, websocket\r\nConnection: Upgrade\r\n")), "HTTP/1.1 400"),
            (req("POST", "/hmr", &format!("{orig}{ws}")), "HTTP/1.1 400"),
            (req("GET", "/hmr", ws), "HTTP/1.1 403"),
            (req("GET", "/hmr", &format!("{orig}Sec-Fetch-Site: cross-site\r\n{ws}")), "HTTP/1.1 403"),
            (req("GET", "/", "Expect: 100-continue\r\n"), "HTTP/1.1 417"),
            (format!("GET / HTTP/1.1\r\nHost : 127.0.0.1:{p}\r\n\r\n"), "HTTP/1.1 400"),
            (req("GET", "/", "X-Bad: a\nb\r\n"), "HTTP/1.1 400"),
            (req("GET", "/", "Content-Length: 4\r\nTransfer-Encoding: chunked\r\n"), "HTTP/1.1 400"),
            (req("GET", "/", "Transfer-Encoding: gzip\r\n"), "HTTP/1.1 400"),
            (format!("{}0;ext\rbad\r\n\r\n", req("POST", "/", &te)), "HTTP/1.1 400"),
            (format!("{}0\r\nTransfer-Encoding: chunked\r\n\r\n", req("POST", "/", &te)), "HTTP/1.1 400"),
            (format!("{}0\r\nbad header\r\n\r\n", req("POST", "/", &te)), "HTTP/1.1 400"),
            (req("GET", "/__alook_annotate_wrong.js", ""), "HTTP/1.1 404"),
        ] {
            let got = send_raw(addr, &raw).await;
            assert!(got.starts_with(status), "failed for {raw:?}: got {:?}", got.lines().next());
        }
        assert!(tokio::time::timeout(Duration::from_secs(1), send_raw(addr, &req("GET", "/max-chunk", "")))
            .await.unwrap().starts_with("HTTP/1.1 502"));
        let html = send_raw(addr, &req("GET", "/", "Accept: text/html\r\n")).await;
        assert!(html.contains(&format!(r#"<script src="{}/__alook_annotate_{}.js" defer></script></body>"#,
            session.proxy_origin, session.bridge_token)));
        let te_ex = format!("{orig}Connection: origin, transfer-encoding\r\nTransfer-Encoding: chunked\r\n");
        let fast = tokio::time::timeout(Duration::from_secs(1),
            send_raw(addr, &format!("{}2\r\nhi\r\n0\r\n\r\n", req("POST", "/chunked-json", &te_ex)))).await.unwrap();
        assert!(fast.to_ascii_lowercase().contains("transfer-encoding: chunked\r\n") && fast.contains("{\"a\":123}"));
        let big = send_raw(addr, &req("GET", "/big-chunked-html", "")).await;
        assert!(big.starts_with("HTTP/1.1 200 OK\r\n") && big.ends_with("END!\r\n0\r\n\r\n")
            && big.len() > 9 * 1024 * 1024 && !big.contains("ext=dropme"));
        assert!(send_raw(addr, &req("GET", "/redirect", "")).await.to_ascii_lowercase()
            .contains(&format!("location: {}/app\r\n", session.proxy_origin)));
        for (p2, st) in [("/no-content", "HTTP/1.1 204"), ("/not-modified", "HTTP/1.1 304")] {
            let r = send_raw(addr, &req("GET", p2, "")).await;
            assert!(r.starts_with(st) && !r.to_ascii_lowercase().contains("content-length:"));
        }
        let js = send_raw(addr, &req("GET", &format!("/__alook_annotate_{}.js", session.bridge_token), "")).await;
        assert!(js.starts_with("HTTP/1.1 200 OK\r\n")
            && js.to_ascii_lowercase().contains("cross-origin-resource-policy: same-origin"));

        let ok_hdr = format!("{orig}Sec-Fetch-Site: same-origin\r\n{ws}\
            Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n");
        let piped = format!("{}GET /smuggled HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\r\n", req("GET", "/ws-deny", &ok_hdr));
        let denied = send_raw(addr, &piped).await;
        assert!(denied.starts_with("HTTP/1.1 403") && denied.contains("ws-rejected")
            && denied.to_ascii_lowercase().contains("connection: close\r\n"));
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(!smuggled.load(Ordering::SeqCst));
        assert!(send_raw(addr, &req("GET", "/ws-bad-101", &ok_hdr)).await.starts_with("HTTP/1.1 502"));
        let http_101 = send_raw(addr, &req("GET", "/ws-bad-101", "")).await;
        assert!(http_101.starts_with("HTTP/1.1 502") && http_101.contains("Unexpected 101 response"));
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(req("GET", "/hmr", &ok_hdr).as_bytes()).await.unwrap();
        assert!(read_head_raw(&mut client).await.0.starts_with("HTTP/1.1 101"));
        client.write_all(b"ping-hmr").await.unwrap();
        let mut echoed = [0u8; 8];
        client.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"ping-hmr");
        let mut sse = TcpStream::connect(addr).await.unwrap();
        sse.write_all(req("GET", "/sse", "").as_bytes()).await.unwrap();
        assert!(sse.read(&mut [0u8; 32]).await.unwrap() > 0);
        state.close_session(&session.session_id);
        tokio::time::timeout(Duration::from_millis(500), sse.read_to_end(&mut Vec::new())).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn preflight_cap_and_command_registration_contracts() {
        let state = LocalPreviewProxyState::new();
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let dead = closed.local_addr().unwrap().port();
        drop(closed);
        assert!(open_proxy(&state, &format!("http://127.0.0.1:{dead}")).await.is_err());
        let live = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://127.0.0.1:{}", live.local_addr().unwrap().port());
        tokio::spawn(async move { while live.accept().await.is_ok() {} });
        let mut ids = Vec::new();
        for _ in 0..MAX_ACTIVE_SESSIONS { ids.push(open_proxy(&state, &url).await.unwrap().session_id); }
        assert!(open_proxy(&state, &url).await.unwrap_err().contains("max 4"));
        state.close_session(&ids[0]);
        assert!(open_proxy(&state, &url).await.is_ok());
        state.close_all_sessions();
        for cmd in ["local_preview_open", "local_preview_close"] {
            assert!(include_str!("../permissions/desktop-commands.toml").contains(&format!("\"{cmd}\"")));
            assert!(include_str!("../build.rs").contains(&format!("\"{cmd}\"")));
        }
        let src = include_str!("local_preview_proxy.rs");
        assert!(src.matches("crate::native_command_guard::guard(&window)?;").count() >= 2);
    }
}
