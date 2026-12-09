import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler"));
const webRequire = createRequire(resolve(root, "src/web/package.json"));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
const { chromium } = webRequire("@playwright/test");
const { writeArchive } = await import(pathToFileURL(resolve(root, "src/daemon/src/vendor/open-artifact/zip.ts")).href);

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const PROFILES = [
  { name: "Local (0ms)", edgeRttMs: 0, originDoMs: 0, usWestWebMs: 0, viewerTokenBeforeMs: 0, viewerTokenAfterColdMs: 0 },
  // Honest cold viewer-token keeps us-west-1 + ws-do checkRateLimit RTT; only deducts
  // parallel body-parse, D1 read-replica, isolate-cached ensureUser, and non-blocking room.warm.
  { name: "Overseas Edge (40ms RTT)", edgeRttMs: 40, originDoMs: 120, usWestWebMs: 180, viewerTokenBeforeMs: 280, viewerTokenAfterColdMs: 220 },
  { name: "China Proxy (150ms RTT)", edgeRttMs: 150, originDoMs: 200, usWestWebMs: 260, viewerTokenBeforeMs: 630, viewerTokenAfterColdMs: 520 },
];

const dir = await mkdtemp(join(tmpdir(), "alook-page-bench-"));
const assetsDir = resolve(root, "src/page-host/dist/assets");
const worker = resolve(root, "src/page-host/dist/site/worker.js");
const mimeTypes = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8" };

const mfPort = 49226;
const proxyPort = 49227;
const appOrigin = `http://pages.alook-bench.localhost:${proxyPort}`;
const shareOrigin = `http://alook-share.oa-bench.localhost:${proxyPort}`;
const webOrigin = `http://alook-web.alook-bench.localhost:${proxyPort}`;
const key = randomBytes(32).toString("base64url");
const staticToken = "B".repeat(43);
const staticTokenHash = createHash("sha256").update(staticToken).digest("hex").slice(0, 24);
const capToken = "C".repeat(43);
const capTokenHash = createHash("sha256").update(capToken).digest("hex").slice(0, 24);
const docsToken = "D".repeat(43);
const docsTokenHash = createHash("sha256").update(docsToken).digest("hex").slice(0, 24);

let activeProfile = PROFILES[0];
let mf;
let proxyServer;
let browser;

async function zipFolder(folder) {
  const outZip = `${folder}.zip`;
  await writeArchive(folder, outZip);
  return readFile(outZip);
}

try {
  mf = new Miniflare(convertV4MiniflareOptions({
    name: "alook-page-bench",
    host: "127.0.0.1",
    port: mfPort,
    modulesRoot: dirname(worker),
    modules: [{ type: "ESModule", path: worker }, { type: "CompiledWasm", path: join(dirname(worker), "sheets.wasm") }],
    compatibilityDate: "2026-11-25",
    compatibilityFlags: ["nodejs_compat", "request_signal_passthrough"],
    bindings: {
      OA_APP_ORIGIN: appOrigin,
      OA_CONTENT_ORIGIN: `http://{id}.content.oa-bench.localhost:${proxyPort}`,
      OA_SIGNING_KEYS: randomBytes(32).toString("base64url"),
      OA_OWNER_KEY: randomBytes(32).toString("base64url"),
      OA_SIGNUP: "owners-only",
      OA_PUBLIC_ACCESS: "false",
      OA_TYPES_PUBLISH: "off",
      ALOOK_WEB_ORIGIN: webOrigin,
      ALOOK_PUBLIC_SHARE_ORIGIN: shareOrigin,
      ALOOK_EMBED_ORIGINS: JSON.stringify([webOrigin, shareOrigin]),
      ALOOK_PAGE_SERVICE_KEY: key,
      OA_PLUGINS: JSON.stringify([{ use: "alook", config: { origin: webOrigin, secret: { env: "ALOOK_PAGE_SERVICE_KEY" } } }]),
    },
    d1Databases: { DB: "page-bench-db" },
    durableObjects: { ROOMS: { className: "ArtifactObject", useSQLite: true }, HUB: { className: "SiteHubObject", useSQLite: true } },
    serviceBindings: {
      ALOOK_WEB: async (request) => {
        const body = await request.json();
        const pathname = new URL(request.url).pathname;
        if (pathname.endsWith("/public-resolve")) {
          if (body.token === staticToken) return Response.json({ artifactId: "art_benchstatic1234", title: "Bench Static Page", type: "page", publicTokenHash: staticTokenHash });
          if (body.token === capToken) return Response.json({ artifactId: "art_benchcap1234567", title: "Bench Shell Page", type: "page", publicTokenHash: capTokenHash });
          if (body.token === docsToken) return Response.json({ artifactId: "art_benchdocs123456", title: "Bench Docs", type: "docs", publicTokenHash: docsTokenHash });
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (pathname.endsWith("/access")) {
          if (body.subject === "bench-user") return Response.json({ role: "editor" });
          if (body.subject.startsWith("public:")) return Response.json({ role: "viewer" });
          return Response.json({ role: null });
        }
        return new Response(null, { status: 404 });
      },
      ASSETS: async (request) => {
        const pathname = decodeURIComponent(new URL(request.url).pathname);
        const file = resolve(assetsDir, `.${pathname}`);
        if (!file.startsWith(`${assetsDir}/`)) return new Response(null, { status: 403 });
        const headers = { "content-type": mimeTypes[extname(file)] ?? "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" };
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

  const htmlBody = '<!doctype html><html><head><meta charset="utf-8"><title>Bench Static Page</title><link rel="stylesheet" href="./style.css"></head><body><main><h1>Bench Page</h1><p id="ready">Loaded cleanly.</p></main></body></html>';
  const cssBody = "body { font-family: system-ui, sans-serif; color: #111827; margin: 24px; }\n";

  // 1) Static zero-capability type:page (PR AFTER path)
  const staticDir = join(dir, "static");
  await mkdir(staticDir);
  await writeFile(join(staticDir, ".artifact.json"), JSON.stringify({ type: "page", title: "Bench Static Page", capabilities: {} }));
  await writeFile(join(staticDir, "index.html"), htmlBody);
  await writeFile(join(staticDir, "style.css"), cssBody);
  const impStatic = await mf.dispatchFetch(`${appOrigin}/alook/import/art_benchstatic1234`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "bench-user", "content-type": "application/zip" }, body: await zipFolder(staticDir, [".artifact.json", "index.html", "style.css"]),
  });
  assert.equal(impStatic.status, 201, await impStatic.text());

  // 2) Legacy 2-hop type:page (same HTML/CSS, declares comments capability so it exercises v0.1.87 Frame Shell + nested --<opaque> path!)
  const capDir = join(dir, "cap");
  await mkdir(capDir);
  await writeFile(join(capDir, ".artifact.json"), JSON.stringify({ type: "page", title: "Bench Shell Page", capabilities: { comments: {} } }));
  await writeFile(join(capDir, "index.html"), htmlBody);
  await writeFile(join(capDir, "style.css"), cssBody);
  const impCap = await mf.dispatchFetch(`${appOrigin}/alook/import/art_benchcap1234567`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "bench-user", "content-type": "application/zip" }, body: await zipFolder(capDir, [".artifact.json", "index.html", "style.css"]),
  });
  assert.equal(impCap.status, 201, await impCap.text());

  // 3) Built-in docs page
  const docsDir = join(dir, "docs");
  await mkdir(docsDir);
  await writeFile(join(docsDir, ".artifact.json"), JSON.stringify({ type: "docs", title: "Bench Docs" }));
  const impDocs = await mf.dispatchFetch(`${appOrigin}/alook/import/art_benchdocs123456`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "x-alook-subject": "bench-user", "content-type": "application/zip" }, body: await zipFolder(docsDir, [".artifact.json"]),
  });
  assert.equal(impDocs.status, 201, await impDocs.text());

  const mintUrl = async (artId, subject, role) => {
    const r = await mf.dispatchFetch(`${appOrigin}/alook/direct-open/${artId}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ subject, name: "Bench", role }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  let beforePublicCap = await mintUrl("art_benchcap1234567", `public:${capTokenHash}`, "viewer");
  let beforePublicDocs = await mintUrl("art_benchdocs123456", `public:${docsTokenHash}`, "viewer");
  let beforeInternalCap = await mintUrl("art_benchcap1234567", "bench-user", "editor");
  let afterInternalStatic = await mintUrl("art_benchstatic1234", "bench-user", "editor");

  let doMissCount = 0;

  proxyServer = createServer(async (req, res) => {
    try {
      const host = req.headers.host || `alook-web.alook-bench.localhost:${proxyPort}`;
      const fullUrl = new URL(req.url || "/", `http://${host}`);

      // Simulated v0.1.87 alook-web (US-West pinned) outer pages and in-app pages
      if (host.startsWith("alook-web.alook-bench.localhost")) {
        if (fullUrl.pathname === "/before-public-page") {
          await sleep(activeProfile.usWestWebMs);
          doMissCount++;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.setHeader("referrer-policy", "strict-origin");
          res.end(`<!doctype html><html><body><iframe id="f" src="${beforePublicCap.directUrl}" style="width:100%;height:100vh;border:0"></iframe></body></html>`);
          return;
        }
        if (fullUrl.pathname === "/before-public-docs") {
          await sleep(activeProfile.usWestWebMs);
          doMissCount++;
          const beforeDocsUrl = new URL(beforePublicDocs.directUrl);
          beforeDocsUrl.searchParams.set("__bench_before", "1");
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.setHeader("referrer-policy", "strict-origin");
          res.end(`<!doctype html><html><body><iframe id="f" src="${beforeDocsUrl.href}" style="width:100%;height:100vh;border:0"></iframe></body></html>`);
          return;
        }
        if (fullUrl.pathname === "/api/before-viewer-token") {
          await sleep(activeProfile.viewerTokenBeforeMs);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(beforeInternalCap));
          return;
        }
        if (fullUrl.pathname === "/api/after-viewer-token") {
          await sleep(activeProfile.viewerTokenAfterColdMs);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(afterInternalStatic));
          return;
        }
        if (fullUrl.pathname === "/internal-before") {
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.setHeader("referrer-policy", "strict-origin");
          res.end(`<!doctype html><html><body><button id="open">Open</button><div id="mount"></div><script>
            document.getElementById('open').addEventListener('click', async () => {
              const d = await (await fetch('/api/before-viewer-token')).json();
              const f = document.createElement('iframe'); f.id = 'f'; f.src = d.directUrl; f.style = 'width:100%;height:100vh;border:0';
              document.getElementById('mount').appendChild(f);
            });
          </script></body></html>`);
          return;
        }
        if (fullUrl.pathname === "/internal-after-hover") {
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(`<!doctype html><html><body><button id="open">Open</button><div id="mount"></div><script>
            let prefetched = null;
            let inFlight = null;
            const loadToken = () => {
              if (prefetched) return Promise.resolve(prefetched);
              if (!inFlight) {
                inFlight = fetch('/api/after-viewer-token').then(r => r.json()).then(d => { prefetched = d; return d; });
              }
              return inFlight;
            };
            document.getElementById('open').addEventListener('pointerenter', () => { void loadToken(); });
            document.getElementById('open').addEventListener('click', async () => {
              const d = await loadToken();
              const f = document.createElement('iframe'); f.id = 'f'; f.referrerPolicy = 'strict-origin'; f.src = d.directUrl; f.style = 'width:100%;height:100vh;border:0';
              document.getElementById('mount').appendChild(f);
            });
          </script></body></html>`);
          return;
        }
        res.statusCode = 404;
        res.end("not found");
        return;
      }

      // Forward to Miniflare alook-page-host with realistic Edge RTT + DO miss penalty!
      await sleep(activeProfile.edgeRttMs);
      const fwdHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && k.toLowerCase() !== "host") fwdHeaders.set(k, v);
      }
      const mfRes = await mf.dispatchFetch(fullUrl.href, { method: req.method, headers: fwdHeaders });
      const cacheHeader = mfRes.headers.get("x-alook-cache");
      const isStaticAsset = fullUrl.pathname.startsWith("/_open-artifact/") || fullUrl.pathname === "/alook.svg" || fullUrl.pathname === "/favicon.ico";
      const simulateBeforeNoEdgeCache = fullUrl.searchParams.has("__bench_before");
      if (!isStaticAsset && (simulateBeforeNoEdgeCache || cacheHeader !== "HIT")) {
        doMissCount++;
        if (process.env.BENCH_DEBUG_MISS === "1") {
          console.error(`[DO_MISS] ${req.method} ${fullUrl.href} status=${mfRes.status} cache=${cacheHeader}`);
        }
        await sleep(activeProfile.originDoMs);
      }
      res.statusCode = mfRes.status;
      mfRes.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "transfer-encoding") res.setHeader(k, v);
      });
      res.end(Buffer.from(await mfRes.arrayBuffer()));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise((r) => proxyServer.listen(proxyPort, "127.0.0.1", r));
  browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP *.localhost 127.0.0.1"] });

  async function measureNavigation(url, waitFn, { reuseContext } = {}) {
    const context = reuseContext ?? await browser.newContext();
    const page = await context.newPage();
    let reqCount = 0;
    const origins = new Set();
    const doBefore = doMissCount;
    const errs = [];
    page.on("request", (r) => { reqCount++; origins.add(new URL(r.url()).origin); });
    page.on("response", (r) => { if (r.status() >= 400) errs.push(`${r.status()} ${r.url()}`); });
    page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
    const t0 = performance.now();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    try { await waitFn(page); } catch (e) { throw new Error(`${e.message} url=${url} frames=${JSON.stringify(page.frames().map(f => f.url()))} errs=${JSON.stringify(errs)}`); }
    const visibleMs = Math.round(performance.now() - t0);
    await page.close();
    if (!reuseContext) await context.close();
    return { visibleMs, reqCount, origins: origins.size, doMisses: doMissCount - doBefore };
  }

  async function measureInternalClick(pageUrl, hoverFirst, waitFn) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(pageUrl, { waitUntil: "load" });
    if (hoverFirst) {
      await page.hover("#open");
      await page.waitForTimeout(Math.max(100, activeProfile.viewerTokenAfterColdMs + 80));
    }
    let reqCount = 0;
    const origins = new Set();
    const doBefore = doMissCount;
    page.on("request", (r) => { reqCount++; origins.add(new URL(r.url()).origin); });
    const t0 = performance.now();
    await page.click("#open");
    await waitFn(page);
    const visibleMs = Math.round(performance.now() - t0);
    await context.close();
    return { visibleMs, reqCount, origins: origins.size, doMisses: doMissCount - doBefore };
  }

  const waitPageReady = async (page) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const f of page.frames()) {
        const text = await f.locator("#ready").textContent({ timeout: 50 }).catch(() => null);
        if (text && text.includes("Loaded cleanly.")) return;
      }
      await page.waitForTimeout(10);
    }
    throw new Error("Timed out waiting for #ready");
  };

  const waitDocsReady = async (page) => {
    await page.frameLocator("iframe").first().locator(".ProseMirror, [contenteditable], main, h1").first().waitFor({ state: "visible", timeout: 15_000 });
  };

  console.log("# Alook Page Sub-300ms Benchmark (Real Miniflare + Real Chromium)\n");
  for (const profile of PROFILES) {
    activeProfile = profile;
    // Refresh short-lived signed directUrls for each profile so tokens never expire mid-benchmark.
    beforePublicCap = await mintUrl("art_benchcap1234567", `public:${capTokenHash}`, "viewer");
    beforePublicDocs = await mintUrl("art_benchdocs123456", `public:${docsTokenHash}`, "viewer");
    beforeInternalCap = await mintUrl("art_benchcap1234567", "bench-user", "editor");
    afterInternalStatic = await mintUrl("art_benchstatic1234", "bench-user", "editor");
    // Prime Edge caches for warm measurements by doing 1 untimed pass on after URLs after measuring cold
    const runs = 3;
    const collect = async (fn) => {
      const samples = [];
      for (let i = 0; i < runs; i++) samples.push(await fn());
      return {
        p50: median(samples.map((s) => s.visibleMs)),
        req: samples[samples.length - 1].reqCount,
        origins: samples[samples.length - 1].origins,
        doMisses: samples[samples.length - 1].doMisses,
      };
    };

    // Invalidate caches before cold pass
    await mf.dispatchFetch(`${appOrigin}/alook/invalidate/art_benchstatic1234`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
    await mf.dispatchFetch(`${appOrigin}/alook/invalidate/art_benchdocs123456`, { method: "POST", headers: { authorization: `Bearer ${key}` } });

    const pubPageBefore = await collect(() => measureNavigation(`${webOrigin}/before-public-page`, waitPageReady));
    const pubPageAfterCold = await measureNavigation(`${shareOrigin}/${staticToken}`, waitPageReady);
    const pubPageAfterWarm = await collect(() => measureNavigation(`${shareOrigin}/${staticToken}`, waitPageReady));

    const pubDocsBefore = await collect(() => measureNavigation(`${webOrigin}/before-public-docs`, waitDocsReady));
    const pubDocsAfterCold = await measureNavigation(`${shareOrigin}/${docsToken}`, waitDocsReady);
    const pubDocsAfterWarm = await collect(() => measureNavigation(`${shareOrigin}/${docsToken}`, waitDocsReady));

    const internalBefore = await collect(() => measureInternalClick(`${webOrigin}/internal-before`, false, waitPageReady));
    const internalAfterCold = await collect(() => measureInternalClick(`${webOrigin}/internal-after-hover`, false, waitPageReady));
    const internalAfterHover = await collect(() => measureInternalClick(`${webOrigin}/internal-after-hover`, true, waitPageReady));

    console.log(`## ${profile.name}`);
    console.log(`| Scenario | Visible p50 | Requests | Origins | DO Misses |`);
    console.log(`|---|---:|---:|---:|---:|`);
    console.log(`| Public \`type: page\` — BEFORE (v0.1.87 3-hop) | **${pubPageBefore.p50} ms** | ${pubPageBefore.req} | ${pubPageBefore.origins} | ${pubPageBefore.doMisses} |`);
    console.log(`| Public \`type: page\` — AFTER (Cold) | **${pubPageAfterCold.visibleMs} ms** | ${pubPageAfterCold.reqCount} | ${pubPageAfterCold.origins} | ${pubPageAfterCold.doMisses} |`);
    console.log(`| Public \`type: page\` — AFTER (Warm Edge Cache) | **${pubPageAfterWarm.p50} ms** | ${pubPageAfterWarm.req} | ${pubPageAfterWarm.origins} | ${pubPageAfterWarm.doMisses} |`);
    console.log(`| Public \`type: docs\` — BEFORE (v0.1.87) | **${pubDocsBefore.p50} ms** | ${pubDocsBefore.req} | ${pubDocsBefore.origins} | ${pubDocsBefore.doMisses} |`);
    console.log(`| Public \`type: docs\` — AFTER (Cold) | **${pubDocsAfterCold.visibleMs} ms** | ${pubDocsAfterCold.reqCount} | ${pubDocsAfterCold.origins} | ${pubDocsAfterCold.doMisses} |`);
    console.log(`| Public \`type: docs\` — AFTER (Warm Edge Cache) | **${pubDocsAfterWarm.p50} ms** | ${pubDocsAfterWarm.req} | ${pubDocsAfterWarm.origins} | ${pubDocsAfterWarm.doMisses} |`);
    console.log(`| Internal Click \`type: page\` — BEFORE (v0.1.87) | **${internalBefore.p50} ms** | ${internalBefore.req} | ${internalBefore.origins} | ${internalBefore.doMisses} |`);
    console.log(`| Internal Click \`type: page\` — AFTER (Cold click) | **${internalAfterCold.p50} ms** | ${internalAfterCold.req} | ${internalAfterCold.origins} | ${internalAfterCold.doMisses} |`);
    console.log(`| Internal Click \`type: page\` — AFTER (Hover prefetch) | **${internalAfterHover.p50} ms** | ${internalAfterHover.req} | ${internalAfterHover.origins} | ${internalAfterHover.doMisses} |`);
    console.log("");
  }
} finally {
  if (browser) await browser.close();
  if (proxyServer) await new Promise((r) => proxyServer.close(() => r()));
  if (mf) await mf.dispose();
  await rm(dir, { recursive: true, force: true });
}
