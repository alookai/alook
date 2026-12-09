import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler"));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
const { checkZip } = await import(pathToFileURL(resolve(root, "src/daemon/src/vendor/open-artifact/zip.ts")).href);
const dir = await mkdtemp(join(tmpdir(), "alook-page-native-"));
const app = "http://pages.alook-native.localhost:49126";
const publicShareOrigin = "http://alook-share.localhost:49126";
const parent = "http://alook-native.localhost:49127";
const staticShareToken = "S".repeat(43);
const staticShareTokenHash = createHash("sha256").update(staticShareToken).digest("hex").slice(0, 24);
let staticShareEnabled = true;
let publicResolveCalls = 0;
let artifactId = "art_native1234567890";
const key = randomBytes(32).toString("base64url");
const tickets = new Map();
const sources = new Set(["entry-a", "entry-b"]);
let allowed = true;
let checks = 0;
let holdAccess = null;
const ticket = (source = "entry-b") => { const value = randomBytes(32).toString("base64url"); tickets.set(value, source); return value; };
const assets = resolve(root, "src/page-host/dist/assets");
const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8" };
const worker = resolve(root, "src/page-host/dist/site/worker.js");
let mf;
let server;
let proxy;
try {
  mf = new Miniflare(convertV4MiniflareOptions({
    name: "alook-page-native-test", host: "127.0.0.1", port: 49126,
    modulesRoot: dirname(worker),
    modules: [{ type: "ESModule", path: worker }, { type: "CompiledWasm", path: join(dirname(worker), "sheets.wasm") }],
    compatibilityDate: "2026-11-25", compatibilityFlags: ["nodejs_compat", "request_signal_passthrough"],
    bindings: {
      OA_APP_ORIGIN: app, OA_CONTENT_ORIGIN: "http://{id}.content.oa-native.localhost:49126", OA_SIGNING_KEYS: randomBytes(32).toString("base64url"),
      OA_OWNER_KEY: randomBytes(32).toString("base64url"), OA_SIGNUP: "owners-only", OA_PUBLIC_ACCESS: "false", OA_TYPES_PUBLISH: "off",
      ALOOK_WEB_ORIGIN: parent, ALOOK_PUBLIC_SHARE_ORIGIN: publicShareOrigin, ALOOK_EMBED_ORIGINS: JSON.stringify([parent, publicShareOrigin]), ALOOK_PAGE_SERVICE_KEY: key,
      ALOOK_AUTHZ_MAX_AGE_MS: "2000", ALOOK_ACCESS_WATCH_MS: "2000",
      OA_PLUGINS: JSON.stringify([{ use: "alook", config: { origin: parent, secret: { env: "ALOOK_PAGE_SERVICE_KEY" } } }]),
    },
    d1Databases: { DB: "page-native-fixture" },
    durableObjects: { ROOMS: { className: "ArtifactObject", useSQLite: true }, HUB: { className: "SiteHubObject", useSQLite: true } },
    serviceBindings: {
      ALOOK_WEB: async (request) => {
        assert.equal(request.headers.get("authorization"), `Bearer ${key}`);
        const body = await request.json();
        if (new URL(request.url).pathname.endsWith("/viewer-exchange")) {
          const sourceMessageId = tickets.get(body.ticket); tickets.delete(body.ticket);
          if (!allowed || !sources.has(sourceMessageId) || body.origin !== app) return Response.json({ error: "denied" }, { status: 404 });
          return Response.json({ subject: "native-reader", name: "Native reader", pageId: "native-page", artifactId });
        }
        if (new URL(request.url).pathname.endsWith("/public-resolve")) {
          publicResolveCalls++;
          if (staticShareEnabled && body.token === staticShareToken) {
            return Response.json({
              artifactId: "art_static1234567890",
              title: "Static Page",
              type: "page",
              publicTokenHash: staticShareTokenHash,
            });
          }
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (new URL(request.url).pathname.endsWith("/access")) {
          checks++;
          if (holdAccess) {
            const gate = holdAccess;
            holdAccess = null;
            gate.entered();
            await gate.release;
            return Response.json({ role: gate.role });
          }
          if (staticShareEnabled && body.subject === `public:${staticShareTokenHash}` && body.artifactId === "art_static1234567890") {
            return Response.json({ role: "viewer" });
          }
          if (allowed && sources.size > 0 && body.subject === "public:native-share-hash" && (body.artifactId === artifactId || body.artifactId === "art_docsnative123456" || body.artifactId === "art_native1234567890")) {
            return Response.json({ role: "viewer" });
          }
          if (allowed && sources.size > 0 && ["native-reader", "native-bot", "forwarding-bot"].includes(body.subject) && (body.artifactId === artifactId || body.artifactId === "art_static1234567890")) {
            return Response.json({ role: "editor" });
          }
          return Response.json({ role: null });
        }
        return new Response(null, { status: 404 });
      },
      ASSETS: async (request) => {
        const pathname = decodeURIComponent(new URL(request.url).pathname);
        const file = resolve(assets, `.${pathname}`);
        if (!file.startsWith(`${assets}/`)) return new Response(null, { status: 403 });
        const headers = { "content-type": types[extname(file)] ?? "application/octet-stream" };
        if (pathname.startsWith("/_open-artifact/editors/_shared/assets/")) {
          headers["access-control-allow-origin"] = "*";
          headers["cross-origin-resource-policy"] = "cross-origin";
        }
        try { return new Response(await readFile(file), { headers }); }
        catch { return new Response(null, { status: 404 }); }
      },
    },
  }));
  await mf.ready;
  const folder = join(dir, "native-page");
  await mkdir(folder);
  await writeFile(join(folder, ".artifact.json"), JSON.stringify({ type: "page", title: "Native Page", capabilities: { comments: {} } }));
  await writeFile(join(folder, "index.html"), '<!doctype html><html><head><title>Native Page</title></head><body><h1>Native Page</h1><p id="body">Real Worker and Durable Object storage.</p></body></html>');
  await mkdir(join(folder, "node_modules"));
  await writeFile(join(folder, "node_modules", "private.js"), "must not upload");
  await writeFile(join(folder, ".env"), "MUST_NOT_UPLOAD=1");
  const zipPath = join(dir, "native-page.zip");
  const coverPath = join(dir, "native-cover.png");
  await writeFile(coverPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=", "base64"));
  let uploadCount = 0;
  let registerCount = 0;
  let coverCount = 0;
  proxy = createServer(async (req, res) => {
    try {
      const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, ...(["GET", "HEAD"].includes(req.method) ? {} : { body: req, duplex: "half" }) });
      if (req.method === "GET" && req.url.startsWith("/api/community/pages?")) {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ total: registerCount, pages: [] }));
      } else if (req.method === "PUT" && req.url === "/api/community/pages/page_native/cover") {
        coverCount++;
        assert.equal(req.headers["content-type"], "image/png");
        assert.ok((await request.arrayBuffer()).byteLength > 0);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "page_native", etag: '"native-cover"' }));
      } else if (req.method === "DELETE" && req.url === "/api/community/pages/page_native") {
        const response = await mf.dispatchFetch(`${app}/alook/resources/${artifactId}`, { method: "DELETE", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot" } });
        res.statusCode = response.status; res.setHeader("content-type", "application/json"); res.end(await response.text());
      } else if (req.url.endsWith("/attachments")) {
        uploadCount++;
        const file = (await request.formData()).get("file");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const checked = checkZip(bytes, { noun: "Page", maxFiles: 2000, maxBytes: 32 * 1024 * 1024, maxFileBytes: 32 * 1024 * 1024 });
        const expectedFiles = uploadCount === 1
          ? [".artifact.json", "index.html"]
          : uploadCount === 2
            ? [".artifact.json"]
            : [".artifact.json", "index.html", "style.css"];
        assert.deepEqual(checked.files.map(file => file.path), expectedFiles);
        await writeFile(zipPath, bytes);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "archive-native", filename: "page.zip", contentType: "application/zip", size: bytes.length }));
      } else if (req.url === "/api/community/pages") {
        registerCount++;
        assert.deepEqual(await request.json(), { archiveAttachmentId: "archive-native" });
        const published = await mf.dispatchFetch(`${app}/alook/import/${artifactId}`, {
          method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot", "content-type": "application/zip" }, body: await readFile(zipPath),
        });
        assert.equal(published.status, 201, await published.clone().text());
        const value = await published.json();
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ kind: "alook_page", id: "page_native", type: value.type, title: value.title }));
      } else { res.statusCode = 404; res.end(); }
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
  await new Promise(done => proxy.listen(0, "127.0.0.1", done));
  const tokenFile = join(dir, "proxy-token"); await writeFile(tokenFile, "synthetic-proxy-token", { mode: 0o600 });
  const cliEnv = { ...process.env, ALOOK_PROXY_URL: `http://127.0.0.1:${proxy.address().port}`, ALOOK_PROXY_TOKEN_FILE: tokenFile, ALOOK_AGENT_ID: "native-bot" };
  const cli = (...args) => promisify(execFile)(process.execPath, [resolve(root, "src/daemon/dist/cli/index.js"), ...args], { env: cliEnv, cwd: dir });
  const invalid = await cli("page", "upload", "--dir", dir, "--cover", coverPath);
  assert.ok(JSON.parse(invalid.stdout).error);
  assert.equal(uploadCount, 0);
  const uploaded = await cli("page", "upload", "--dir", folder, "--cover", coverPath);
  assert.deepEqual(JSON.parse(uploaded.stdout), { success: { kind: "alook_page", id: "page_native", type: "page", title: "Native Page" } });
  assert.equal(uploadCount, 1); assert.equal(registerCount, 1); assert.equal(coverCount, 1);
  console.log("Built CLI directory validation, filtering, upload and actual pinned Worker/D1/DO import: PASS");
  const proof = ticket();
  const session = await mf.dispatchFetch(`${app}/alook/session`, {
    method: "POST", headers: { origin: app, "content-type": "application/json" }, body: JSON.stringify({ ticket: proof, artifactId }),
  });
  assert.equal(session.status, 200, await session.text());
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const shell = await mf.dispatchFetch(`${app}/a/${artifactId}`, { headers: { cookie } });
  assert.equal(shell.status, 200, await shell.clone().text());
  assert.equal(shell.headers.get("x-frame-options"), null);
  assert.ok(shell.headers.get("content-security-policy").includes(`frame-ancestors ${parent}`));
  const shellText = await shell.text();
  assert.match(shellText, /Native Page/);
  assert.ok(checks > 0);
  console.log("Real Worker cookie bootstrap, live permission check and Shell policy: PASS");
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/auth/sign-in"],
    ["POST", "/api/open-artifact.artifacts.ask"],
    ["GET", `/api/open-artifact.artifact?id=${artifactId}`],
    ["POST", "/api/open-artifact.artifacts.update"],
    ["POST", "/api/open-artifact.artifacts.delete"],
    ["POST", "/api/open-artifact.share"],
    ["GET", "/api/open-artifact.events"],
    ["GET", "/admin"],
    ["POST", "/mcp"],
  ]) {
    const blocked = await mf.dispatchFetch(`${app}${path}`, { method, headers: { cookie, origin: app } });
    assert.equal(blocked.status, 404, `Expected 404 for ${method} ${path}, got ${blocked.status}`);
  }
  assert.equal((await mf.dispatchFetch(`${app}/__open-artifact/health`)).status, 200);
  assert.equal((await mf.dispatchFetch(`${app}/api/open-artifact.artifacts.boot?id=${artifactId}`, { headers: { cookie } })).status, 200);
  console.log("App-origin allowlist blocks dead upstream routes and keeps Shell/boot/health alive: PASS");
  const bootMatch = /window\.__OPEN_ARTIFACT_BOOT__\s*=\s*(.*?);<\/script>/.exec(shellText);
  assert.ok(bootMatch, "real Shell boot must be present");
  const page = JSON.parse(bootMatch[1]);
  const inner = new URL(page.page);
  const frameSessionRes = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
  assert.equal(frameSessionRes.status, 200);
  const frameSession = await frameSessionRes.json();
  assert.equal(frameSession.comments?.available, false);
  assert.equal(frameSession.agent?.available, false);
  assert.equal(frameSession.grants?.includes("comments"), false);
  const positioned = await mf.dispatchFetch(new URL("api/frame/cap", inner), {
    method: "POST", headers: { origin: inner.origin, "content-type": "application/json" },
    body: JSON.stringify({ cap: "comments", method: "sendToAgent", shell: true, args: { text: "Fix the first heading", label: "First heading", anchor: "h1" } }),
  });
  const positionedBody = await positioned.json();
  assert.ok(positioned.status >= 400 || positionedBody.error, `Expected comments.sendToAgent to be rejected, got ${positioned.status}: ${JSON.stringify(positionedBody)}`);
  console.log("Page frame disables comments/agent grants and rejects comments.sendToAgent: PASS");
  const operate = async (body) => {
    const response = await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "forwarding-bot", "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const actions = await operate({ kind: "actions" });
  assert.ok(actions.actions.some(action => action.name === "info"));
  const original = await operate({ kind: "read", path: "index.html" });
  const content = Buffer.from("<!doctype html><title>Native Page</title><h1>Native Page</h1><p>Updated without reimport.</p>").toString("base64");
  const written = await operate({ kind: "write", writes: [{ path: "index.html", content, if_match: original.etag }] });
  assert.equal(written.results[0].conflict, undefined);
  const conflict = await operate({ kind: "write", writes: [{ path: "index.html", content: original.content, if_match: original.etag }] });
  assert.equal(conflict.results[0].conflict, true);
  const retry = await mf.dispatchFetch(`${app}/alook/import/${artifactId}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot", "content-type": "application/zip" }, body: await readFile(zipPath) });
  assert.equal(retry.status, 200);
  assert.equal((await operate({ kind: "read", path: "index.html" })).content, content);
  console.log("Native optimistic file write, stale conflict and non-overwriting publication retry: PASS");
  if (process.env.KEEP_NATIVE_PAGE_HOST !== "1") {
    const headersText = await readFile(join(assets, "_headers"), "utf8");
    assert.match(headersText, /\/_open-artifact\/editors\/_shared\/assets\/\*\r?\n\s+Cache-Control: public, max-age=31536000, immutable/);
    assert.match(headersText, /\/_open-artifact\/editors\/_shared\/assets\/chart-frame\.txt\r?\n\s+! Cache-Control\r?\n\s+Cache-Control: no-store/);
    assert.match(headersText, /\/_open-artifact\/editors\/_shared\/assets\/interactive-frame\.txt\r?\n\s+! Cache-Control\r?\n\s+Cache-Control: no-store/);
    console.log("Built static _headers sets immutable cache for hashed editor assets and no-store for unhashed frames: PASS");

    const shellBundleDir = join(assets, "_open-artifact/shell/assets");
    const sharedBundleDir = join(assets, "_open-artifact/editors/_shared/assets");
    const hasBundlePattern = async (dirPath, pattern) => {
      for (const file of (await readdir(dirPath)).filter(name => name.endsWith(".js"))) {
        if (pattern.test(await readFile(join(dirPath, file), "utf8"))) return true;
      }
      return false;
    };
    assert.ok(await hasBundlePattern(shellBundleDir, /cap_ack.*want:/), "Built Shell bundle must emit cap_ack for cap_want");
    assert.ok(await hasBundlePattern(sharedBundleDir, /cap_ack[\s\S]{0,120}want:/), "Built shared editor bundle must handle cap_ack want handshake");
    assert.equal(await hasBundlePattern(sharedBundleDir, /connectors\.json/), false, "Built shared editor bundle must not tell Alook users to edit connectors.json");
    assert.equal(await hasBundlePattern(sharedBundleDir, /owner[’']s computer/i), false, "Built shared editor bundle must not claim data comes from the owner's computer");
    assert.equal(await hasBundlePattern(sharedBundleDir, /来自.{0,20}电脑/), false, "Built shared editor bundle must not show Chinese owner-computer wording");
    assert.equal(await hasBundlePattern(sharedBundleDir, /Build from connectors/), false, "Built shared editor bundle must not expose Build from connectors");
    assert.equal(await hasBundlePattern(sharedBundleDir, /Sync from GitHub/), false, "Built shared editor bundle must not expose Sync from GitHub");
    assert.equal(await hasBundlePattern(sharedBundleDir, /from-code\.md/), false, "Built shared editor bundle must not reference from-code.md");
    assert.ok(await hasBundlePattern(sharedBundleDir, /dataset snapshot directly in Alook/), "Built shared editor bundle must use Alook dataset snapshot wording");

    const { cloudProvider } = await import(pathToFileURL(resolve(root, "src/page-host/.cache/upstream/packages/shell/src/shell/cloud-provider.ts")).href);
    const wrapped = cloudProvider({ get: (name) => ({ name }) }, { mayExport: () => true });
    assert.equal(wrapped.get("mcp"), null);
    assert.equal(wrapped.get("agent"), null);
    assert.equal(wrapped.get("comments"), null);
    assert.ok(wrapped.get("artifact"));
    assert.ok(wrapped.get("downloads"));
    console.log("Cloud provider disables mcp, agent, and comments across all built-in editors: PASS");

    const { createRuntime, createShellProvider } = await import(pathToFileURL(resolve(root, "src/page-host/.cache/upstream/packages/runtime/src/index.ts")).href);
    const { resetBroker, want: shellBrokerWant } = await import(pathToFileURL(resolve(root, "src/page-host/.cache/upstream/packages/shell/src/shell/broker.ts")).href);
    const savedWindow = globalThis.window;
    const savedLocation = globalThis.location;
    try {
      const shellOrigin = "http://shell.test";
      const pageOrigin = "http://art-cold.test";
      const pageBase = `${pageOrigin}/slides/tok/`;
      const runBrokerCase = async ({ mode, delayMs, wantTimeoutMs = 40, grantTimeoutMs = 500 }) => {
        const listeners = new Set();
        const fallbackCalls = [];
        const fallback = {
          get(name) {
            fallbackCalls.push(name);
            if (name === "user") return { me: async () => ({ id: "fb", name: "Fallback", role: "owner" }) };
            if (name === "artifact") return { id: "art_fallback" };
            return null;
          },
        };
        const emitToPage = (data) => {
          queueMicrotask(() => {
            for (const fn of listeners) fn({ source: shellWindow, origin: shellOrigin, data: structuredClone(data) });
          });
        };
        resetBroker(() => ({
          get(name) {
            if (name === "room") return { self: async () => "c1", presence: async () => {}, peers: async () => [], emit: async () => {}, onPeers: () => () => {}, onMessage: () => () => {} };
            if (name === "artifact") return new Promise(done => setTimeout(() => done({ id: "art_slow", title: async () => "Slow", list: async () => ({}), readText: async () => "", readBytes: async () => new Uint8Array(), publish: async () => ({}), onChange: () => () => {} }), delayMs));
            return null;
          },
        }));
        const shellWindow = {
          postMessage(message) {
            if (message.openArtifact !== "cap_want") return;
            if (mode === "patched") void shellBrokerWant(message, pageOrigin, emitToPage);
            else if (mode === "unpatched") {
              if (message.cap === "room") emitToPage({ openArtifact: "cap_grant", cap: "room", ok: true, gen: 0, config: {} });
              if (message.cap === "artifact") setTimeout(() => emitToPage({ openArtifact: "cap_grant", cap: "artifact", ok: true, gen: 0, config: { id: "art_unpatched" } }), delayMs);
            } else if (mode === "ack-only") {
              emitToPage({ openArtifact: "cap_ack", id: `want:${message.cap}` });
            }
          },
        };
        globalThis.window = { parent: shellWindow, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) };
        globalThis.location = { href: pageBase };
        const provider = createShellProvider({ origin: shellOrigin, target: shellWindow, fallback, wantTimeoutMs, grantTimeoutMs });
        return { runtime: createRuntime(provider), fallbackCalls, emitToPage };
      };

      const mixed = await runBrokerCase({ mode: "patched", delayMs: 120 });
      const [room, slowArtifact] = await Promise.all([mixed.runtime.use("room"), mixed.runtime.use("artifact")]);
      assert.ok(room && slowArtifact);
      assert.equal(slowArtifact.id, "art_slow");
      assert.deepEqual(mixed.fallbackCalls, []);

      const slowOnly = await runBrokerCase({ mode: "patched", delayMs: 120 });
      const soleArtifact = await slowOnly.runtime.use("artifact");
      assert.ok(soleArtifact);
      assert.equal(soleArtifact.id, "art_slow");
      assert.deepEqual(slowOnly.fallbackCalls, []);

      const unpatched = await runBrokerCase({ mode: "unpatched", delayMs: 120 });
      const [uRoom, uArtifact] = await Promise.all([unpatched.runtime.use("room"), unpatched.runtime.use("artifact")]);
      assert.ok(uRoom && uArtifact);
      assert.equal(uArtifact.id, "art_unpatched");
      assert.deepEqual(unpatched.fallbackCalls, []);

      const silent = await runBrokerCase({ mode: "silent", delayMs: 120 });
      const fbUser = await silent.runtime.use("user");
      assert.equal((await fbUser.me()).id, "fb");
      silent.emitToPage({ openArtifact: "cap_grant", cap: "artifact", ok: true, gen: 0, config: { id: "art_late" } });
      await new Promise(done => setTimeout(done, 10));
      const fbArtifact = await silent.runtime.use("artifact");
      assert.equal(fbArtifact.id, "art_fallback");
      assert.deepEqual(silent.fallbackCalls, ["user", "artifact"]);

      const hung = await runBrokerCase({ mode: "ack-only", delayMs: 0, wantTimeoutMs: 40, grantTimeoutMs: 120 });
      const hungStart = Date.now();
      const hungArtifact = await hung.runtime.use("artifact");
      assert.equal(hungArtifact, null);
      assert.ok(Date.now() - hungStart >= 100, "Confirmed broker must wait until grantTimeoutMs before timing out");
      assert.deepEqual(hung.fallbackCalls, []);
    } finally {
      resetBroker();
      globalThis.window = savedWindow;
      globalThis.location = savedLocation;
    }
    console.log("Patched cap_want cold-open handshake (mixed, slow-only, unpatched-shell, silent fallback latch, bounded ack timeout): PASS");

    const burstStartChecks = checks;
    const burst = await Promise.all(
      Array.from({ length: 6 }, () => mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } })),
    );
    for (const res of burst) assert.equal(res.status, 200);
    const burstDelta = checks - burstStartChecks;
    assert.ok(burstDelta <= 1, `Expected <= 1 authz check for 6 concurrent reads, got ${burstDelta}`);
    const warmChecks = checks;
    const cachedHit = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
    assert.equal(cachedHit.status, 200);
    assert.equal(checks, warmChecks, "Expected immediate follow-up read within 2s cache window to avoid extra /access check");

    // Worst-case HTTP revocation latency right after a cache hit must expire within the 2s short cache bound.
    allowed = false;
    const revokeStarted = Date.now();
    let revokedStatus = 200;
    while (Date.now() - revokeStarted < 4_500) {
      const probe = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
      revokedStatus = probe.status;
      if (revokedStatus === 403) break;
      await new Promise(done => setTimeout(done, 100));
    }
    const revokeElapsedMs = Date.now() - revokeStarted;
    assert.equal(revokedStatus, 403, `Expected 403 after short-cache expiry, got ${revokedStatus}`);
    assert.ok(revokeElapsedMs <= 3_500, `Expected post-cache-hit revocation <= 3500ms, got ${revokeElapsedMs}ms`);
    console.log(`Post-cache-hit revocation expired cleanly (${revokeElapsedMs}ms): PASS`);

    // Explicit /alook/invalidate/:artifactId must clear AccessCache and room memo immediately (used when disabling public sharing).
    allowed = false;
    const inv = await mf.dispatchFetch(`${app}/alook/invalidate/${artifactId}`, {
      method: "POST", headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(inv.status, 200);
    const immediateAfterInv = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
    assert.equal(immediateAfterInv.status, 403, `Expected immediate 403 after /alook/invalidate, got ${immediateAfterInv.status}`);
    allowed = true;
    console.log("POST /alook/invalidate/:artifactId immediately revokes cached access: PASS");

    // Denials are never negatively cached: re-granting access succeeds immediately, and a cold 6-request burst coalesces to 1 /access check.
    allowed = true;
    const coldBurstStartChecks = checks;
    const coldBurst = await Promise.all(
      Array.from({ length: 6 }, () => mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } })),
    );
    for (const res of coldBurst) assert.equal(res.status, 200);
    const coldBurstDelta = checks - coldBurstStartChecks;
    assert.equal(coldBurstDelta, 1, `Expected 6 cold concurrent reads to coalesce into 1 /access check, got ${coldBurstDelta}`);
    console.log(`Instant re-grant + cold concurrent burst coalescing (6 reads -> ${coldBurstDelta} /access check): PASS`);

    // Interleaving invalidation race: an in-flight allow response finishing AFTER invalidate() must never poison #pluginAnswers or memo.
    const bindingsForRace = await mf.getBindings();
    const roomStubForRace = bindingsForRace.ROOMS.get(bindingsForRace.ROOMS.idFromName(artifactId));
    await roomStubForRace.fetch(new Request(`http://room/refresh?id=${artifactId}`, { headers: { "x-open-artifact-room-call": "1" } }));
    let markEntered;
    const entered = new Promise(resolve => { markEntered = resolve; });
    let releaseStale;
    const release = new Promise(resolve => { releaseStale = resolve; });
    holdAccess = { entered: markEntered, release, role: "editor" };
    const staleRead = mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
    await entered;
    allowed = false;
    await roomStubForRace.fetch(new Request(`http://room/refresh?id=${artifactId}`, { headers: { "x-open-artifact-room-call": "1" } }));
    releaseStale();
    await staleRead;
    const checksAfterStale = checks;
    const postInvalidate = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
    assert.equal(postInvalidate.status, 403, `Expected 403 after invalidation race, got ${postInvalidate.status}`);
    assert.ok(checks > checksAfterStale, "Expected fresh /access check instead of stale #pluginAnswers hit");
    allowed = true;
    console.log("In-flight allow finishing after invalidate never poisons #pluginAnswers or room memo: PASS");

    const live = await mf.dispatchFetch(new URL("api/frame/events?c=nativeqa-client-0001", inner), { headers: { upgrade: "websocket", "sec-websocket-protocol": "baoyu-sse", origin: inner.origin } });
    assert.equal(live.status, 101);
    live.webSocket.accept();
    const bindings = await mf.getBindings();
    const connected = async () => (await (await bindings.ROOMS.get(bindings.ROOMS.idFromName(artifactId)).fetch(new Request(`http://room/connected?id=${artifactId}`, { headers: { "x-open-artifact-room-call": "1" } }))).json()).length;
    assert.equal(await connected(), 1);
    allowed = false;
    const until = Date.now() + 12_000;
    while (Date.now() < until && await connected() !== 0) await new Promise(done => setTimeout(done, 100));
    assert.equal(await connected(), 0);
    const refused = await mf.dispatchFetch(new URL("api/frame/session", inner), { headers: { origin: inner.origin } });
    assert.equal(refused.status, 403);
    live.webSocket.close();
    console.log("Native open WebSocket closed after source-access revocation; next read refused: PASS");
  }
  if (process.env.KEEP_NATIVE_PAGE_HOST !== "1") {
    allowed = true; artifactId = "art_docsnative123456"; sources.add("docs-entry");
    const docsFolder = join(dir, "docs"); await mkdir(docsFolder);
    await writeFile(join(docsFolder, ".artifact.json"), JSON.stringify({ type: "docs", title: "Native Docs" }));
    const uploadedDocs = JSON.parse((await cli("page", "upload", "--dir", docsFolder, "--cover", coverPath)).stdout);
    assert.equal(uploadedDocs.success?.type, "docs", JSON.stringify(uploadedDocs));
    const docsSession = await mf.dispatchFetch(`${app}/alook/session`, { method: "POST", headers: { origin: app, "content-type": "application/json" }, body: JSON.stringify({ ticket: ticket("docs-entry"), artifactId }) });
    assert.equal(docsSession.status, 200);
    const docsCookie = docsSession.headers.get("set-cookie").split(";")[0];
    const siteBurstStartChecks = checks;
    const siteBurst = await Promise.all(
      Array.from({ length: 4 }, () => mf.dispatchFetch(`${app}/a/${artifactId}`, { headers: { cookie: docsCookie } })),
    );
    for (const res of siteBurst) assert.equal(res.status, 200);
    const siteBurstDelta = checks - siteBurstStartChecks;
    assert.equal(siteBurstDelta, 1, `Expected 4 cold concurrent Site Shell opens to coalesce into 1 /access check, got ${siteBurstDelta}`);
    console.log(`Real Site Worker + registry concurrent burst coalescing (4 Shell opens -> ${siteBurstDelta} /access check): PASS`);
    const docsShell = siteBurst[0];
    const docsBoot = JSON.parse(/window\.__OPEN_ARTIFACT_BOOT__\s*=\s*(.*?);<\/script>/.exec(await docsShell.text())[1]);
    const docsInner = new URL(docsBoot.page);
    const docsDocument = await mf.dispatchFetch(docsInner);
    assert.equal(docsDocument.status, 200, await docsDocument.clone().text());
    const docsRequest = await mf.dispatchFetch(new URL("_api/agent/send", docsInner), { method: "POST", headers: { origin: app, "content-type": "application/json" }, body: JSON.stringify({ request: { text: "Revise this real document" }, deliver: "send" }) });
    assert.equal(docsRequest.status, 403, await docsRequest.clone().text());
    const docsArtifactDetailRes = await mf.dispatchFetch(`${app}/api/open-artifact.artifact?id=${artifactId}`, { headers: { cookie: docsCookie } });
    assert.equal(docsArtifactDetailRes.status, 404);
    const docsAgentStatusRes = await mf.dispatchFetch(new URL("_api/session", docsInner), { headers: { origin: app } });
    assert.equal(docsAgentStatusRes.status, 200);
    const docsAgentStatus = await docsAgentStatusRes.json();
    assert.equal(docsAgentStatus.agent?.available, false);
    const docsActionsRes = await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "forwarding-bot", "content-type": "application/json" }, body: JSON.stringify({ kind: "actions" }),
    });
    assert.equal(docsActionsRes.status, 200);
    const docsActionsBody = await docsActionsRes.json();
    const docsActionNames = docsActionsBody.actions.map(a => a.name);
    for (const removed of ["upload", "snapshot", "asking", "context", "duplicate", "import"]) {
      assert.equal(docsActionNames.includes(removed), false, `Docs actions must omit ${removed}`);
    }
    assert.ok(docsActionNames.includes("check") && docsActionNames.includes("read") && docsActionNames.includes("export"));
    const docsExportAction = docsActionsBody.actions.find(a => a.name === "export");
    assert.deepEqual(docsExportAction.schema.properties.format.enum, ["markdown", "docx", "html"]);
    assert.equal("out" in docsExportAction.schema.properties, false);
    const blockedPdfExport = await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "forwarding-bot", "content-type": "application/json" }, body: JSON.stringify({ kind: "action", name: "export", args: { format: "pdf" } }),
    });
    assert.equal(blockedPdfExport.status, 400);
    console.log("Real Docs type-server blocks agent wake, reports agent unavailable, and filters cloud actions: PASS");
    const docsChecksBefore = checks;
    const directPayload = Buffer.from(JSON.stringify({
      v: 1,
      artifactId,
      subject: "native-reader",
      name: "Native reader",
      role: "editor",
      origin: app,
      nonce: randomBytes(18).toString("base64url"),
      exp: Date.now() + 60_000,
    }), "utf8").toString("base64url");
    const directAssertion = `${directPayload}.${createHmac("sha256", key).update(directPayload).digest("base64url")}`;
    const directRes = await mf.dispatchFetch(`${app}/alook/open/${artifactId}`, {
      method: "POST",
      headers: { origin: parent, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ assertion: directAssertion }).toString(),
    });
    assert.equal(directRes.status, 200, await directRes.clone().text());
    assert.ok(directRes.headers.get("set-cookie")?.includes("oa_session="));
    const directHtml = await directRes.text();
    assert.ok(directHtml.includes("embedHosts"), "Direct Shell HTML must inline embedHosts");
    assert.ok(directHtml.includes("history.replaceState"), "Direct Shell HTML must normalize pathname");
    assert.equal(checks, docsChecksBefore, "1-hop POST /alook/open must skip redundant /access callbacks");
    const preflightRes = await mf.dispatchFetch(new URL("_api/doc/session", docsInner), {
      method: "OPTIONS",
      headers: { origin: app },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get("access-control-max-age"), "86400");
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), app);
    const docsHtmlRes = await mf.dispatchFetch(docsInner);
    assert.equal(docsHtmlRes.status, 200);
    const docsHtml = await docsHtmlRes.text();
    assert.ok(docsHtml.includes(`${app}/_open-artifact/editors/_shared/assets/`), "Hosted editor HTML must use shared appOrigin asset base");
    const editorPreloadMatch = /window\.__OA_PRELOAD__\s*=\s*(.*?);\(function\(\)/.exec(docsHtml);
    assert.ok(editorPreloadMatch, "Hosted editor HTML must inline window.__OA_PRELOAD__ with cloud policy and session");
    const editorPreload = JSON.parse(editorPreloadMatch[1]);
    assert.equal(editorPreload.cloud, true);
    assert.equal(editorPreload.skipPresence, false, "Authenticated editor must keep collaboration presence enabled");
    assert.equal(editorPreload.docSession, undefined, "Authenticated editor must not inline read-only docSession");

    const directMintRes = await mf.dispatchFetch(`${app}/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "public:native-share-hash", name: "Guest", role: "viewer" }),
    });
    assert.equal(directMintRes.status, 200, await directMintRes.clone().text());
    const directMinted = await directMintRes.json();
    assert.ok(new URL(directMinted.directUrl).pathname.endsWith("/index.html"), `Expected direct editor URL pathname ending with /index.html, got ${directMinted.directUrl}`);
    assert.equal(new URL(directMinted.directUrl).origin, directMinted.contentOrigin);
    const publicInnerRes = await mf.dispatchFetch(directMinted.directUrl);
    assert.equal(publicInnerRes.status, 200, await publicInnerRes.clone().text());
    assert.equal(publicInnerRes.headers.get("x-alook-cache"), "MISS");
    assert.equal(publicInnerRes.headers.get("x-alook-public"), null, "Internal x-alook-public header must be stripped");
    assert.ok(publicInnerRes.headers.get("content-security-policy")?.includes(parent), "Direct content HTML must allow embedding by Alook origin");
    const publicInnerHtml = await publicInnerRes.text();
    assert.equal(publicInnerHtml.includes(`${app}/_open-artifact/editors/_shared/assets/`), false, "Public read-only docs must serve shared editor assets same-origin without extra page.alook.ai TLS hop");
    assert.ok(publicInnerHtml.includes("/_open-artifact/editors/_shared/assets/"), "Public read-only docs must reference relative shared editor assets");
    const publicInnerHit = await mf.dispatchFetch(directMinted.directUrl);
    assert.equal(publicInnerHit.status, 200);
    assert.equal(publicInnerHit.headers.get("x-alook-cache"), "HIT", "Second public docs fetch must hit Cloudflare Edge Cache");
    await publicInnerHit.body?.cancel();
    const sharedAssetMatch = /\/_open-artifact\/editors\/_shared\/assets\/[^"']+/.exec(publicInnerHtml);
    assert.ok(sharedAssetMatch, "Expected shared editor asset URL in public docs HTML");
    const sameOriginSharedAsset = await mf.dispatchFetch(new URL(sharedAssetMatch[0], directMinted.contentOrigin));
    assert.equal(sameOriginSharedAsset.status, 200, "Shared editor asset must be served same-origin from content host");
    await sameOriginSharedAsset.body?.cancel();
    const preloadMatch = /window\.__OA_PRELOAD__\s*=\s*(.*?);\(function\(\)/.exec(publicInnerHtml);
    assert.ok(preloadMatch, "Public read-only docs HTML must inline window.__OA_PRELOAD__");
    const preloadData = JSON.parse(preloadMatch[1]);
    assert.equal(preloadData.cloud, true);
    assert.equal(preloadData.skipPresence, true);
    assert.equal(preloadData.viewer?.role, "viewer");
    assert.equal(preloadData.docSession?.sess, null);
    assert.equal(preloadData.docSession?.writable, false);
    assert.ok(preloadData.docRead?.tab && preloadData.docRead?.data?.doc, "Public read-only docs preload must inline first tab docRead");
    {
      const { createLocalProvider } = await import(pathToFileURL(resolve(root, "src/page-host/.cache/upstream/packages/runtime/src/index.ts")).href);
      const savedWin = globalThis.window;
      const savedLoc = globalThis.location;
      const savedFetch = globalThis.fetch;
      let fetchCalls = 0;
      try {
        globalThis.location = { href: directMinted.directUrl, origin: directMinted.contentOrigin };
        globalThis.fetch = async () => { fetchCalls++; throw new Error("unexpected fetch during preloaded boot"); };
        globalThis.window = { __OA_PRELOAD__: { ...preloadData, mayExport: false } };
        const local = createLocalProvider({ base: directMinted.directUrl });
        assert.equal(await local.get("room"), null);
        assert.equal(await local.get("comments"), null);
        assert.equal(await local.get("agent"), null);
        assert.equal(await local.get("mcp"), null);
        assert.equal(await local.get("assets"), null);
        const dl = await local.get("downloads");
        assert.equal(dl?.browser, true);
        await assert.rejects(() => dl.check(), /download or export/);
        const preloadedUser = await local.get("user");
        assert.equal((await preloadedUser.me()).role, "viewer");
        const preloadedDoc = await local.get("doc");
        assert.deepEqual(await preloadedDoc.session(), preloadData.docSession);
        assert.deepEqual(await preloadedDoc.read(preloadData.docRead.tab), preloadData.docRead.data);
        assert.equal(fetchCalls, 0, "Direct zero-Shell public docs boot must perform 0 HTTP fetches before render");
      } finally {
        globalThis.fetch = savedFetch;
        if (savedWin === undefined) delete globalThis.window; else globalThis.window = savedWin;
        if (savedLoc === undefined) delete globalThis.location; else globalThis.location = savedLoc;
      }
    }
    artifactId = "art_native1234567890";
    const pageDirectRes = await mf.dispatchFetch(`${app}/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "public:native-share-hash", name: "Guest", role: "viewer" }),
    });
    assert.equal(pageDirectRes.status, 200, await pageDirectRes.clone().text());
    const pageDirectMinted = await pageDirectRes.json();
    assert.equal(pageDirectMinted.staticDirect, false, "Capability-bearing type:page must retain Frame Shell broker");
    const pageInnerRes = await mf.dispatchFetch(pageDirectMinted.directUrl);
    assert.equal(pageInnerRes.status, 200);
    assert.ok(pageInnerRes.headers.get("content-security-policy")?.includes(`frame-ancestors ${app} ${parent}`), "Direct type:page shell.html must set frame-ancestors for Alook");
    const pageInnerHtml = await pageInnerRes.text();
    assert.equal(pageInnerHtml.includes("comments.js"), false, "type:page shell.html must strip dead comments.js");
    assert.equal(pageInnerHtml.includes("comments.css"), false, "type:page shell.html must strip dead comments.css");
    assert.ok(pageInnerHtml.includes("window.__FRAME_SESSION="), "type:page shell.html must inline FrameSession");
    assert.match(pageInnerHtml, /\/_open-artifact\/frame\/[0-9a-f]+\/shell\.js/);
    const pageFrameSession = JSON.parse(/window\.__FRAME_SESSION=(.*?);<\/script>/.exec(pageInnerHtml)[1]);
    assert.ok(pageFrameSession.contentOrigin, "type:page FrameSession must include opaque contentOrigin");
    const opaquePageRes = await mf.dispatchFetch(`${pageFrameSession.contentOrigin}/_f/${pageFrameSession.ver}/`, {
      headers: { referer: `${new URL(pageDirectMinted.directUrl).origin}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    });
    assert.equal(opaquePageRes.status, 200, await opaquePageRes.clone().text());
    assert.equal(
      opaquePageRes.headers.get("content-security-policy")?.includes("frame-ancestors") ?? false,
      false,
      "type:page opaque sandbox frame must not inject frame-ancestors that blocks its parent art-xxx shell",
    );

    // Static zero-capability type:page: zero middle Frame Shell hop + immutable versioned assets + public edge cache + private bypass + alook.page apex + immediate revoke/edit invalidation
    artifactId = "art_static1234567890";
    const staticFolder = join(dir, "static-page");
    await mkdir(staticFolder);
    await writeFile(join(staticFolder, ".artifact.json"), JSON.stringify({ type: "page", title: "Static Page", capabilities: {} }));
    await writeFile(join(staticFolder, "style.css"), "body { color: rgb(17, 24, 39); }\n");
    await writeFile(join(staticFolder, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><title>Static Page</title><link rel="stylesheet" href="./style.css"></head><body><h1>Static Page</h1><p id="static-body">Zero-hop static sandbox v1.</p></body></html>');
    const uploadedStatic = JSON.parse((await cli("page", "upload", "--dir", staticFolder, "--cover", coverPath)).stdout);
    assert.equal(uploadedStatic.success?.type, "page", JSON.stringify(uploadedStatic));

    const staticPublicShellMiss = await mf.dispatchFetch(`${publicShareOrigin}/${staticShareToken}`);
    assert.equal(staticPublicShellMiss.status, 200, await staticPublicShellMiss.clone().text());
    assert.equal(staticPublicShellMiss.headers.get("x-alook-cache"), "MISS");
    assert.equal(publicResolveCalls, 1);
    const staticShellHtml = await staticPublicShellMiss.text();
    const staticDirectSrcMatch = /id="alook-public-frame"[^>]*src="([^"]+)"/.exec(staticShellHtml);
    assert.ok(staticDirectSrcMatch, "alook.page shell must embed direct sandbox iframe src");
    const staticPublicDirectUrl = staticDirectSrcMatch[1];
    assert.match(staticPublicDirectUrl, /art-static1234567890--[a-z2-7]{24}\.content\.oa-native\.localhost:49126\/_f\/[^/]+\/$/);
    assert.equal(staticPublicDirectUrl.includes("/page/"), false, "Static type:page must skip /page/<token>/ shell hop");

    const staticPublicShellHit = await mf.dispatchFetch(`${publicShareOrigin}/${staticShareToken}`);
    assert.equal(staticPublicShellHit.status, 200);
    assert.equal(staticPublicShellHit.headers.get("x-alook-cache"), "HIT", "Second alook.page/<token> fetch must hit Edge Cache");
    assert.equal(publicResolveCalls, 1, "Edge-cached alook.page/<token> must make 0 /public-resolve calls");
    await staticPublicShellHit.body?.cancel();

    const staticContentMiss = await mf.dispatchFetch(staticPublicDirectUrl, {
      headers: { referer: `${publicShareOrigin}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    });
    assert.equal(staticContentMiss.status, 200, await staticContentMiss.clone().text());
    assert.equal(staticContentMiss.headers.get("x-alook-cache"), "MISS");
    assert.equal(staticContentMiss.headers.get("x-alook-direct-static"), null);
    assert.equal(staticContentMiss.headers.get("x-alook-public"), null);
    assert.ok(staticContentMiss.headers.get("content-security-policy")?.includes(`frame-ancestors ${parent} ${publicShareOrigin}`));
    const staticContentHtml = await staticContentMiss.text();
    assert.ok(staticContentHtml.includes("Zero-hop static sandbox v1."));
    assert.equal(staticContentHtml.includes("runtime.js"), false, "Static direct page must omit unused frame runtime.js");
    assert.equal(staticContentHtml.includes("__FRAME_PREAMBLE"), false);

    const staticContentHit = await mf.dispatchFetch(staticPublicDirectUrl, {
      headers: { referer: `${publicShareOrigin}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    });
    assert.equal(staticContentHit.status, 200);
    assert.equal(staticContentHit.headers.get("x-alook-cache"), "HIT", "Second public static page fetch must hit Edge Cache");
    await staticContentHit.body?.cancel();

    const evilFrame = await mf.dispatchFetch(staticPublicDirectUrl, {
      headers: { referer: "https://evil.example/", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    assert.equal(evilFrame.status, 403, "Edge-cached static page must still block untrusted referer framing");
    await evilFrame.body?.cancel();

    const staticCssRes = await mf.dispatchFetch(new URL("style.css", staticPublicDirectUrl));
    assert.equal(staticCssRes.status, 200);
    assert.equal(staticCssRes.headers.get("cache-control"), "private, max-age=31536000, immutable");
    await staticCssRes.body?.cancel();

    const privateStaticMint = await mf.dispatchFetch(`${app}/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "native-reader", name: "Native reader", role: "editor" }),
    });
    assert.equal(privateStaticMint.status, 200, await privateStaticMint.clone().text());
    const privateStaticData = await privateStaticMint.json();
    assert.equal(privateStaticData.staticDirect, true);
    assert.ok(privateStaticData.contentVersion);
    const privateStaticFirst = await mf.dispatchFetch(privateStaticData.directUrl, {
      headers: { referer: `${parent}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    assert.equal(privateStaticFirst.status, 200, await privateStaticFirst.clone().text());
    assert.equal(privateStaticFirst.headers.get("x-alook-cache"), "BYPASS", "Private page must NEVER enter public Edge Cache");
    await privateStaticFirst.body?.cancel();
    const privateStaticSecond = await mf.dispatchFetch(privateStaticData.directUrl, {
      headers: { referer: `${parent}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    assert.equal(privateStaticSecond.status, 200);
    assert.equal(privateStaticSecond.headers.get("x-alook-cache"), "BYPASS", "Second private page fetch must remain BYPASS");
    await privateStaticSecond.body?.cancel();
    const privateCssRes = await mf.dispatchFetch(new URL("style.css", privateStaticData.directUrl));
    assert.equal(privateCssRes.status, 200);
    assert.equal(privateCssRes.headers.get("cache-control"), "private, max-age=31536000, immutable");
    await privateCssRes.body?.cancel();

    console.log("Real Worker zero-hop static type:page, Edge Cache HIT/private BYPASS, immutable /_f/<ver>/*, alook.page apex, and same-origin public docs assets: PASS");

    if (process.env.ALOOK_SKIP_BROWSER_SMOKE !== "1") {
      const fallbackArtifactId = "art_native1234567890";
      const fallbackPayload = Buffer.from(JSON.stringify({
        v: 1,
        artifactId: fallbackArtifactId,
        subject: "public:native-share-hash",
        name: "Guest",
        role: "viewer",
        origin: app,
        nonce: randomBytes(18).toString("base64url"),
        exp: Date.now() + 60_000,
      }), "utf8").toString("base64url");
      const fallbackAssertion = `${fallbackPayload}.${createHmac("sha256", key).update(fallbackPayload).digest("base64url")}`;
      const smokePayload = JSON.stringify({
        app,
        parentPort: 49127,
        docsDirectUrl: directMinted.directUrl,
        docsContentOrigin: directMinted.contentOrigin,
        pageDirectUrl: pageDirectMinted.directUrl,
        pageContentOrigin: pageDirectMinted.contentOrigin,
        pageArtifactId: fallbackArtifactId,
        staticPublicShareUrl: `${publicShareOrigin}/${staticShareToken}`,
        privateStaticDirectUrl: privateStaticData.directUrl,
        fallbackOpenAction: `${app}/alook/open/${fallbackArtifactId}`,
        fallbackOpenAssertion: fallbackAssertion,
        fallbackEmbedUrl: `${app}/alook/open/${fallbackArtifactId}`,
      });
      const smoke = await promisify(execFile)(
        "pnpm",
        ["--filter", "@alook/web", "exec", "tsx", resolve(root, "src/page-host/test-runtime/browser-smoke.ts")],
        { cwd: root, env: { ...process.env, ALOOK_PAGE_BROWSER_SMOKE: smokePayload } },
      );
      if (smoke.stdout) process.stdout.write(smoke.stdout);
      if (smoke.stderr) process.stderr.write(smoke.stderr);
    }

    // Edit invalidation: updating index.html bumps <ver>, purges public cache immediately, and redirects stale private /_f/<oldVer>/ to live /_f/<newVer>/
    const readStatic = await (await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot", "content-type": "application/json" },
      body: JSON.stringify({ kind: "read", path: "index.html" }),
    })).json();
    const editStaticRes = await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot", "content-type": "application/json" },
      body: JSON.stringify({
        kind: "write",
        writes: [{
          path: "index.html",
          if_match: readStatic.etag,
          content: Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>Static Page</title><link rel="stylesheet" href="./style.css"></head><body><h1>Static Page</h1><p id="static-body">Zero-hop static sandbox v2.</p></body></html>').toString("base64"),
        }],
      }),
    });
    assert.equal(editStaticRes.status, 200, await editStaticRes.clone().text());
    const stalePrivateRedirect = await mf.dispatchFetch(privateStaticData.directUrl, {
      redirect: "manual",
      headers: { referer: `${parent}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    });
    assert.equal(stalePrivateRedirect.status, 302, "Stale prefetched private /_f/<oldVer>/ must redirect to live /_f/<newVer>/");
    const updatedShell = await mf.dispatchFetch(`${publicShareOrigin}/${staticShareToken}`);
    assert.equal(updatedShell.status, 200);
    assert.equal(updatedShell.headers.get("x-alook-cache"), "MISS", "Edit must synchronously purge alook.page Edge Cache");
    const updatedSrc = /id="alook-public-frame"[^>]*src="([^"]+)"/.exec(await updatedShell.text())[1];
    assert.notEqual(updatedSrc, staticPublicDirectUrl, "Edit must mint a brand-new /_f/<newVer>/ URL");
    const updatedContent = await mf.dispatchFetch(updatedSrc, {
      headers: { referer: `${publicShareOrigin}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    });
    assert.equal(updatedContent.status, 200);
    assert.ok((await updatedContent.text()).includes("Zero-hop static sandbox v2."));

    // Immediate share-off revocation: /alook/invalidate synchronously purges alook.page + public content cache (0ms wait, not waiting 30s TTL)
    staticShareEnabled = false;
    const invStatic = await mf.dispatchFetch(`${app}/alook/invalidate/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(invStatic.status, 200);
    const revokedShell = await mf.dispatchFetch(`${publicShareOrigin}/${staticShareToken}`);
    assert.equal(revokedShell.status, 404, "Revoked alook.page/<token> must return 404 immediately");
    const revokedContent = await mf.dispatchFetch(updatedSrc, {
      headers: { referer: `${publicShareOrigin}/`, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    });
    assert.equal(revokedContent.status, 403, "Revoked public static directUrl must return 403 immediately without waiting 30s TTL");
    console.log("Edit version bump + stale private redirect + immediate share-off Edge Cache purge: PASS");
  }
  if (process.env.KEEP_NATIVE_PAGE_HOST !== "1") {
    artifactId = "art_native1234567890"; allowed = true;
    const stream = await mf.dispatchFetch(new URL("api/frame/events?c=delete-client-0001", inner), { headers: { upgrade: "websocket", "sec-websocket-protocol": "baoyu-sse", origin: inner.origin } });
    assert.equal(stream.status, 101); stream.webSocket.accept();
    const closed = new Promise(done => stream.webSocket.addEventListener("close", done, { once: true }));
    const remove = (subject) => mf.dispatchFetch(`${app}/alook/resources/${artifactId}`, { method: "DELETE", headers: { authorization: `Bearer ${key}`, "x-alook-subject": subject } });
    assert.equal((await remove("forwarding-bot")).status, 404);
    const listed = JSON.parse((await cli("page", "list", "--limit", "100")).stdout);
    assert.equal(listed.success?.total, 3);
    assert.deepEqual(JSON.parse((await cli("page", "delete", "--id", "page_native")).stdout), { success: { deleted: true } });
    let timer; try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Deleted Page connection stayed open")), 2000); })]); } finally { clearTimeout(timer); }
    assert.equal((await remove("native-bot")).status, 200);
    const afterDelete = await mf.dispatchFetch(`${app}/alook/operate/${artifactId}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "native-bot", "content-type": "application/json" }, body: JSON.stringify({ kind: "manifest" }) });
    assert.equal(afterDelete.status, 404);
    const bindings = await mf.getBindings();
    const files = await bindings.ROOMS.get(bindings.ROOMS.idFromName(artifactId)).fetch(new Request(`http://room/manifest?id=${artifactId}`, { headers: { "x-open-artifact-room-call": "1" } }));
    assert.equal(files.status, 404);
    assert.equal((await files.json()).code, "not_found");
    console.log("Creator-only idempotent deletion destroys native files/catalog and closes active connections: PASS");
  }
  server = createServer(async (req, res) => {
    if (req.url === "/revoke") { allowed = false; res.end("revoked"); return; }
    if (req.url === "/stats") {
      const bindings = await mf.getBindings();
      const response = await bindings.ROOMS.get(bindings.ROOMS.idFromName(artifactId)).fetch(new Request(`http://room/connected?id=${artifactId}`, { headers: { "x-open-artifact-room-call": "1" } }));
      const connected = await response.json();
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ checks, allowed, connected: connected.length })); return;
    }
    const src = `${app}/alook/open/${artifactId}#ticket=${ticket()}`;
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Alook Page native integration</title><body><button onclick="fetch('/revoke')">Revoke fixture access</button><output id="state">Starting</output><iframe id="page" src="${src}" style="display:block;width:100%;height:850px;border:0"></iframe><script>const frame=document.getElementById('page'); addEventListener('message', e=>{if(e.origin!==${JSON.stringify(app)}||e.source!==frame.contentWindow||typeof e.data?.openArtifact!=='string')return; if(e.data?.openArtifact==='shell_hello'){frame.contentWindow.postMessage({openArtifact:'host_hello',protocol:1,caps:{toolbar:true,switcher:true},theme:{scheme:'light'}},e.origin)};document.getElementById('state').textContent=JSON.stringify(e.data)});</script>`);
  });
  await new Promise((done) => server.listen(49127, "127.0.0.1", done));
  console.log(`Native fixture ready at ${parent} (synthetic Alook authorization; no production data)`);
  if (process.env.KEEP_NATIVE_PAGE_HOST === "1") await new Promise((done) => { process.once("SIGINT", done); process.once("SIGTERM", done); });
} finally {
  if (proxy) await new Promise(done => proxy.close(done));
  if (server) await new Promise((done) => server.close(done));
  await mf?.dispose();
  await rm(dir, { recursive: true, force: true });
}
