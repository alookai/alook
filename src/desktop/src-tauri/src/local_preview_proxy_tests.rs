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
                        "/mid-chunked-html" => {
                            let n = 3 * 1024 * 1024;
                            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                                Transfer-Encoding: chunked\r\n\r\n";
                            let (part, ch) = (vec![b'M'; n], format!("{n:x}\r\n"));
                            let _ = sock.write_all(head).await;
                            let _ = sock.write_all(b"c\r\n<html><body>\r\n").await;
                            for _ in 0..3 {
                                let _ = sock.write_all(ch.as_bytes()).await;
                                let _ = sock.write_all(&part).await;
                                let _ = sock.write_all(b"\r\n").await;
                            }
                            let _ = sock.write_all(b"e\r\n</body></html>\r\n0\r\n\r\n").await;
                        }
                        "/big-chunked-html" => {
                            let n = 11 * 1024 * 1024;
                            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                                Transfer-Encoding: chunked\r\n\r\n";
                            let (part, ch) = (vec![b'X'; n], format!("{n:x};ext=dropme\r\n"));
                            let _ = sock.write_all(head).await;
                            for _ in 0..3 {
                                let _ = sock.write_all(ch.as_bytes()).await;
                                let _ = sock.write_all(&part).await;
                                let _ = sock.write_all(b"\r\n").await;
                            }
                            let _ = sock.write_all(b"4\r\nEND!\r\n0\r\n\r\n").await;
                        }
                        "/big-cl-html" => {
                            let n = 11 * 1024 * 1024;
                            let total = n * 3 + 7;
                            let head = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                                Content-Length: {total}\r\n\r\n"
                            );
                            let part = vec![b'Y'; n];
                            let _ = sock.write_all(head.as_bytes()).await;
                            for _ in 0..3 {
                                let _ = sock.write_all(&part).await;
                            }
                            let _ = sock.write_all(b"END_CL!").await;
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
            (req("GET", "/", nav), "HTTP/1.1 200"),
            (req("GET", "/", &format!("{nav}Referer: https://alook.ai/c\r\n")), "HTTP/1.1 200"),
            (req("GET", "/", &format!("{nav}Referer: https://evil.example/page\r\n")), "HTTP/1.1 403"),
            (req("GET", "/", &format!("{nav}Referer: not-a-url\r\n")), "HTTP/1.1 403"),
            (
                req(
                    "GET",
                    &format!("/__alook_annotate_{}.js", session.bridge_token),
                    nav,
                ),
                "HTTP/1.1 403",
            ),
            (
                req(
                    "GET",
                    "/",
                    &format!("{nav}Sec-Fetch-Site: same-origin\r\n"),
                ),
                "HTTP/1.1 403",
            ),
            (
                req(
                    "GET",
                    "/",
                    &format!("{nav}Sec-Fetch-Dest: document\r\n"),
                ),
                "HTTP/1.1 403",
            ),
            (
                req(
                    "GET",
                    "/",
                    &format!("{nav}Sec-Fetch-Mode: cors\r\n"),
                ),
                "HTTP/1.1 403",
            ),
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
        let mid = send_raw(addr, &req("GET", "/mid-chunked-html", "")).await;
        let expected_tag = format!(
            r#"<script src="{}/__alook_annotate_{}.js" defer></script></body></html>"#,
            session.proxy_origin, session.bridge_token
        );
        assert!(mid.starts_with("HTTP/1.1 200 OK\r\n") && mid.len() > 9 * 1024 * 1024);
        assert!(mid.ends_with(&expected_tag));
        let big = send_raw(addr, &req("GET", "/big-chunked-html", "")).await;
        assert!(big.starts_with("HTTP/1.1 200 OK\r\n") && big.ends_with("END!\r\n0\r\n\r\n"));
        assert!(big.len() > 33 * 1024 * 1024 && !big.contains("ext=dropme"));
        let big_cl = send_raw(addr, &req("GET", "/big-cl-html", "")).await;
        let big_cl_len = 33 * 1024 * 1024 + 7;
        assert!(big_cl.starts_with("HTTP/1.1 200 OK\r\n") && big_cl.ends_with("END_CL!"));
        assert!(big_cl.to_ascii_lowercase().contains(&format!("content-length: {big_cl_len}\r\n")));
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
    async fn streaming_large_request_bodies_and_client_disconnect_contracts() {
        let up = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let up_port = up.local_addr().unwrap().port();
        let trailer_seen = Arc::new(AtomicBool::new(false));
        let slow_started = Arc::new(tokio::sync::Notify::new());
        let slow_closed = Arc::new(tokio::sync::Notify::new());
        let (t_flag, s_start, s_close) = (
            Arc::clone(&trailer_seen),
            Arc::clone(&slow_started),
            Arc::clone(&slow_closed),
        );
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = up.accept().await {
                let (t_flag, s_start, s_close) = (
                    Arc::clone(&t_flag),
                    Arc::clone(&s_start),
                    Arc::clone(&s_close),
                );
                tokio::spawn(async move {
                    let (head, initial) = read_head_raw(&mut sock).await;
                    let low = head.to_ascii_lowercase();
                    let path = head.lines().next().unwrap_or("").split(' ').nth(1).unwrap_or("/");
                    match path {
                        "/upload-cl" => {
                            let cl: usize = low
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse().ok())
                                .unwrap_or(0);
                            let mut total = initial.len();
                            let first = initial.first().copied();
                            let mut last = initial.last().copied();
                            let mut buf = vec![0u8; 64 * 1024];
                            while total < cl {
                                let n = sock.read(&mut buf).await.unwrap_or(0);
                                if n == 0 {
                                    break;
                                }
                                total += n;
                                last = Some(buf[n - 1]);
                            }
                            let f = first.unwrap_or(b'?') as char;
                            let l = last.unwrap_or(b'?') as char;
                            let body = format!("cl:{cl}:{total}:{f}:{l}");
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        }
                        "/upload-chunked" => {
                            assert!(low.contains("transfer-encoding: chunked"));
                            let mut pending = initial;
                            let mut total = 0usize;
                            let mut first = None;
                            let mut last = None;
                            let mut tmp = vec![0u8; 64 * 1024];
                            loop {
                                while !pending.windows(2).any(|w| w == b"\r\n") {
                                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                                    if n == 0 {
                                        return;
                                    }
                                    pending.extend_from_slice(&tmp[..n]);
                                }
                                let crlf = pending.windows(2).position(|w| w == b"\r\n").unwrap();
                                let line = String::from_utf8_lossy(&pending[..crlf]);
                                let sz = usize::from_str_radix(line.trim(), 16).unwrap();
                                pending.drain(..crlf + 2);
                                if sz == 0 {
                                    break;
                                }
                                let mut rem = sz;
                                while rem > 0 {
                                    if pending.is_empty() {
                                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                                        if n == 0 {
                                            return;
                                        }
                                        pending.extend_from_slice(&tmp[..n]);
                                    }
                                    let take = rem.min(pending.len());
                                    if first.is_none() {
                                        first = Some(pending[0]);
                                    }
                                    last = Some(pending[take - 1]);
                                    pending.drain(..take);
                                    total += take;
                                    rem -= take;
                                }
                                while pending.len() < 2 {
                                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                                    if n == 0 {
                                        return;
                                    }
                                    pending.extend_from_slice(&tmp[..n]);
                                }
                                pending.drain(..2);
                            }
                            let f = first.unwrap_or(b'?') as char;
                            let l = last.unwrap_or(b'?') as char;
                            let body = format!("chunked:{total}:{f}:{l}");
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        }
                        "/upload-trailer-smuggle" => {
                            let mut raw = initial;
                            let mut tmp = [0u8; 256];
                            while let Ok(n) = sock.read(&mut tmp).await {
                                if n == 0 {
                                    break;
                                }
                                raw.extend_from_slice(&tmp[..n]);
                            }
                            let text = String::from_utf8_lossy(&raw).to_ascii_lowercase();
                            if text.contains("transfer-encoding") || text.contains("0\r\n") {
                                t_flag.store(true, Ordering::SeqCst);
                            }
                        }
                        "/slow-upstream" => {
                            s_start.notify_one();
                            let mut tmp = [0u8; 16];
                            let _ = sock.read(&mut tmp).await;
                            s_close.notify_one();
                        }
                        _ => {}
                    }
                });
            }
        });

        let state = LocalPreviewProxyState::new();
        let session = open_proxy(&state, &format!("http://localhost:{up_port}/")).await.unwrap();
        let p = Url::parse(&session.proxy_url).unwrap().port().unwrap();
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, p));
        let total = 17 * 1024 * 1024 + 37;
        let chunk = vec![b'M'; 256 * 1024];

        let mut cl_sock = TcpStream::connect(addr).await.unwrap();
        let cl_head = format!(
            "POST /upload-cl HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\
            Origin: http://127.0.0.1:{p}\r\nContent-Length: {total}\r\n\r\n"
        );
        cl_sock.write_all(cl_head.as_bytes()).await.unwrap();
        cl_sock.write_all(b"A").await.unwrap();
        let mut rem = total - 2;
        while rem > 0 {
            let take = rem.min(chunk.len());
            cl_sock.write_all(&chunk[..take]).await.unwrap();
            rem -= take;
        }
        cl_sock.write_all(b"Z").await.unwrap();
        cl_sock.flush().await.unwrap();
        let mut cl_resp = Vec::new();
        cl_sock.read_to_end(&mut cl_resp).await.unwrap();
        let cl_text = String::from_utf8_lossy(&cl_resp);
        assert!(cl_text.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(cl_text.ends_with(&format!("cl:{total}:{total}:A:Z")));

        let mut ch_sock = TcpStream::connect(addr).await.unwrap();
        let ch_head = format!(
            "POST /upload-chunked HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\
            Origin: http://127.0.0.1:{p}\r\nTransfer-Encoding: chunked\r\n\r\n"
        );
        ch_sock.write_all(ch_head.as_bytes()).await.unwrap();
        ch_sock.write_all(b"1\r\nB\r\n").await.unwrap();
        let mut rem = total - 2;
        while rem > 0 {
            let take = rem.min(chunk.len());
            let hdr = format!("{take:x}\r\n");
            ch_sock.write_all(hdr.as_bytes()).await.unwrap();
            ch_sock.write_all(&chunk[..take]).await.unwrap();
            ch_sock.write_all(b"\r\n").await.unwrap();
            rem -= take;
        }
        ch_sock.write_all(b"1\r\nY\r\n0\r\n\r\n").await.unwrap();
        ch_sock.flush().await.unwrap();
        let mut ch_resp = Vec::new();
        ch_sock.read_to_end(&mut ch_resp).await.unwrap();
        let ch_text = String::from_utf8_lossy(&ch_resp);
        assert!(ch_text.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(ch_text.ends_with(&format!("chunked:{total}:B:Y")));

        let smuggle = format!(
            "POST /upload-trailer-smuggle HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\
            Origin: http://127.0.0.1:{p}\r\nTransfer-Encoding: chunked\r\n\r\n\
            2\r\nhi\r\n0\r\nTransfer-Encoding: chunked\r\n\r\n"
        );
        let smuggle_resp = send_raw(addr, &smuggle).await;
        assert!(smuggle_resp.starts_with("HTTP/1.1 400"));
        assert!(!trailer_seen.load(Ordering::SeqCst));

        let mut slow_client = TcpStream::connect(addr).await.unwrap();
        let slow_req = format!("GET /slow-upstream HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\r\n");
        slow_client.write_all(slow_req.as_bytes()).await.unwrap();
        slow_client.flush().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), slow_started.notified()).await.unwrap();
        drop(slow_client);
        tokio::time::timeout(Duration::from_secs(2), slow_closed.notified()).await.unwrap();
        state.close_all_sessions();
    }

    #[tokio::test]
    async fn preflight_unbounded_sessions_and_command_registration_contracts() {
        let state = LocalPreviewProxyState::new();
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let dead = closed.local_addr().unwrap().port();
        drop(closed);
        assert!(open_proxy(&state, &format!("http://127.0.0.1:{dead}")).await.is_err());
        let live = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://127.0.0.1:{}", live.local_addr().unwrap().port());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = live.accept().await {
                tokio::spawn(async move {
                    let _ = read_head_raw(&mut sock).await;
                    let body = "<html><body>panel-ok</body></html>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\
                        Content-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        let mut sessions = Vec::new();
        for _ in 0..6 {
            sessions.push(open_proxy(&state, &url).await.unwrap());
        }
        assert!(open_proxy(&state, &sessions[0].proxy_url).await.unwrap_err().contains("proxy port"));
        for s in &sessions {
            let p = Url::parse(&s.proxy_url).unwrap().port().unwrap();
            let req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\n\r\n");
            let resp = send_raw(SocketAddr::from((Ipv4Addr::LOCALHOST, p)), &req).await;
            assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
            assert!(resp.contains(&s.bridge_token));
        }
        state.close_session(&sessions[0].session_id);
        let kept = &sessions[5];
        let kept_port = Url::parse(&kept.proxy_url).unwrap().port().unwrap();
        let kept_req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{kept_port}\r\n\r\n");
        let kept_resp = send_raw(SocketAddr::from((Ipv4Addr::LOCALHOST, kept_port)), &kept_req).await;
        assert!(kept_resp.starts_with("HTTP/1.1 200 OK\r\n") && kept_resp.contains(&kept.bridge_token));
        state.close_all_sessions();
        assert!(!state.is_active_proxy_url(&Url::parse(&kept.proxy_url).unwrap()));
        for i in 0..MAX_ACTIVE_SESSIONS {
            state.insert_test_port(&format!("cap-{i}"), 40_000 + i as u16);
        }
        assert!(open_proxy(&state, &url)
            .await
            .unwrap_err()
            .contains("Too many local preview panels open"));
        state.close_all_sessions();
        for cmd in ["local_preview_open", "local_preview_close"] {
            assert!(include_str!("../permissions/desktop-commands.toml").contains(&format!("\"{cmd}\"")));
            assert!(include_str!("../build.rs").contains(&format!("\"{cmd}\"")));
        }
        let src = include_str!("local_preview_proxy.rs");
        assert!(src.matches("crate::native_command_guard::guard(&window)?;").count() >= 2);
    }
}
