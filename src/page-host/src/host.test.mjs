import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test } from "vitest";
import { alookUserId } from "./plugin.mjs";
import { filterAlookActions, validateAlookActionCall } from "./actions.mjs";
import { allowContentEmbedding, allowShellEmbedding, embedOrigins, handlePageHostRequest, isAllowedAppOriginRoute, pageSessionCookie, adaptSessionResponse, resetHostMemoForTests, verifyOpenAssertion } from "./host.mjs";

const id = "art_1234567890abcdef";
const app = "http://localhost:8795";
const parent = "http://localhost:3000";
const serviceKey = "only-a-test-key-with-at-least-32-bytes";
function fixture() {
  const users = new Map();
  const artifacts = new Map();
  const calls = [];
  const site = {
    config: { appOrigin: app, contentOrigin: "https://{id}.alook.page" },
    build: {
      shellHtml: '<!doctype html><head><link rel="stylesheet" href="/_open-artifact/shell/assets/shell-abc123.css"><script type="module" src="/_open-artifact/shell/assets/shell-abc123.js"></script></head>',
    },
    access: { invalidate: (artifactId) => { calls.push(["invalidate", artifactId]); } },
    fetch: async () => new Response("upstream", { headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'self'; frame-ancestors 'none'", "x-frame-options": "DENY" } }),
    ready: async () => ({
      getUser: async (key) => users.get(key),
      createUser: async (user) => { users.set(user.id, user); calls.push(["user", user]); return user; },
      updateUser: async (key, patch) => { const next = { ...users.get(key), ...patch }; users.set(key, next); return next; },
      getArtifact: async (key) => artifacts.get(key),
      trashArtifact: async (key) => { calls.push(["trash", key]); artifacts.get(key).trashedAt = "now"; },
      createArtifact: async (artifact) => { const stored = { ...artifact, trashedAt: null }; artifacts.set(artifact.id, stored); return stored; },
    }),
    services: () => ({ importArchive: async () => { calls.push(["import"]); return { type: "docs", title: "A document" }; } }),
    typeInfo: () => ({ title: "Document" }),
    removeArtifact: async () => { calls.push(["remove"]); },
  };
  const env = {
    ALOOK_EMBED_ORIGINS: JSON.stringify([parent]), ALOOK_WEB_ORIGIN: parent, ALOOK_PAGE_SERVICE_KEY: serviceKey,
    ALOOK_WEB: { fetch: async (req) => {
      calls.push(["exchange", req]);
      assert.equal(req.headers.get("authorization"), `Bearer ${serviceKey}`);
      return Response.json({ subject: "reader", name: "A person", pageId: "page", artifactId: id });
    } },
  };
  const deps = { site, startSession: async (user) => { calls.push(["session", user.id]); return "oa_session=opaque; HttpOnly; Path=/; SameSite=Lax"; } };
  return { site, env, deps, calls, users, artifacts, run: (req) => handlePageHostRequest(req, env, {}, deps) };
}

test("embedding permits exact origins and retains the upstream script/content policy", () => {
  assert.deepEqual(embedOrigins(JSON.stringify([parent, parent])), [parent]);
  for (const value of ["[]", '"https://alook.invalid"', '["https://*.example.invalid"]', '["https://alook.invalid/path"]', '["http://public.invalid"]']) assert.throws(() => embedOrigins(value));
  const source = new Response("shell", { headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'sha256-abc'; frame-src https://content.invalid; frame-ancestors 'none'", "x-frame-options": "DENY" } });
  const result = allowShellEmbedding(source, [parent]);
  assert.equal(result.headers.get("x-frame-options"), null);
  assert.match(result.headers.get("content-security-policy"), /script-src 'sha256-abc'/);
  assert.match(result.headers.get("content-security-policy"), /frame-src https:\/\/content.invalid/);
  assert.match(result.headers.get("content-security-policy"), /frame-ancestors http:\/\/localhost:3000/);
});

test("only the app's exact allowlisted routes reach upstream and only the Shell path becomes frameable", async () => {
  const f = fixture();
  let upstreamCalls = 0;
  const upstreamFetch = f.site.fetch;
  f.site.fetch = async (req, ctx) => { upstreamCalls++; return upstreamFetch(req, ctx); };
  const shell = await f.run(new Request(`${app}/a/${id}`));
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("x-frame-options"), null);
  assert.equal((await f.run(new Request(`${app}/api/open-artifact.artifacts.boot?id=${id}`))).status, 200);
  assert.equal((await f.run(new Request(`${app}/api/open-artifact.artifact.archive?id=${id}`))).status, 200);
  assert.equal((await f.run(new Request(`${app}/_open-artifact/shell/assets/shell-abc123.js`))).status, 200);
  assert.equal((await f.run(new Request(`${app}/__open-artifact/health`))).status, 200);
  assert.equal((await f.run(new Request(`http://content.localhost:8795/a/${id}`))).headers.get("x-frame-options"), "DENY");
  const afterAllowed = upstreamCalls;
  assert.equal(afterAllowed, 6);
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/auth/sign-in"],
    ["GET", `/a/${id}/extra`],
    ["POST", `/a/${id}`],
    ["POST", "/api/open-artifact.artifacts.ask"],
    ["GET", "/api/open-artifact.artifact"],
    ["POST", "/api/open-artifact.artifacts.update"],
    ["POST", "/api/open-artifact.artifacts.delete"],
    ["POST", "/api/open-artifact.share"],
    ["POST", "/api/open-artifact.link"],
    ["GET", "/api/open-artifact.apps"],
    ["GET", "/api/open-artifact.events"],
    ["GET", "/admin"],
    ["GET", "/t/demo"],
    ["POST", "/mcp"],
  ]) {
    assert.equal(isAllowedAppOriginRoute(method, path), false, `${method} ${path}`);
    const response = await f.run(new Request(`${app}${path}`, { method }));
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.equal(upstreamCalls, afterAllowed);
});

test("the bootstrap removes its fragment before exchanging the ticket, preconnects content, preloads shell assets, and never places the ticket in a redirect query", async () => {
  const f = fixture();
  const response = await f.run(new Request(`${app}/alook/open/${id}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const csp = response.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors http:\/\/localhost:3000/);
  assert.match(csp, /script-src 'nonce-[^']+' 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /connect-src 'self' https:\/\/art-1234567890abcdef\.alook\.page;/);
  const html = await response.text();
  assert.match(html, /<link rel="preconnect" href="https:\/\/art-1234567890abcdef\.alook\.page">/);
  assert.match(html, /<link rel="preload" as="style" href="\/_open-artifact\/shell\/assets\/shell-abc123\.css">/);
  assert.match(html, /<link rel="modulepreload" href="\/_open-artifact\/shell\/assets\/shell-abc123\.js" crossorigin>/);
  assert.match(html, /history.replaceState/);
  assert.match(html, /fetch\('\/alook\/session'/);
  assert.match(html, /openArtifact:'bootstrap_error'/);
  assert.doesNotMatch(html, /Opening Page/);
  assert.doesNotMatch(html, /\?ticket=/);
});

test("session bootstrap rejects other origins and creates only a member for a verified matching Page", async () => {
  const f = fixture();
  const req = (origin, artifactId = id) => new Request(`${app}/alook/session`, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ ticket: "a".repeat(43), artifactId }),
  });
  const forbidden = await f.run(req("https://evil.invalid"));
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("server-timing"), null);
  assert.equal(f.calls.length, 0);
  const response = await f.run(req(app));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  assert.deepEqual(f.calls.find(([kind]) => kind === "user")[1], { id: alookUserId("reader"), name: "A person", siteRole: "member" });
  assert.deepEqual(f.calls.find(([kind]) => kind === "session"), ["session", alookUserId("reader")]);
  f.env.ALOOK_WEB.fetch = async () => new Response(null, { status: 404 });
  assert.equal((await f.run(req(app))).status, 404);
  f.env.ALOOK_WEB.fetch = async () => Response.json({ subject: "reader", name: "A person", artifactId: "art_foreign12345" });
  assert.equal((await f.run(req(app))).status, 403);
  assert.equal(f.calls.filter(([kind]) => kind === "session").length, 1);
});

test("session timings attribute a delayed exchange, overlap catalog readiness, and never expose identity or change cookie and source", async () => {
  const f = fixture();
  const exchange = f.env.ALOOK_WEB.fetch;
  const ready = f.site.ready;
  let exchangeActive = false;
  let catalogActive = false;
  let overlapped = false;
  f.env.ALOOK_WEB.fetch = async (request) => {
    exchangeActive = true;
    if (catalogActive) overlapped = true;
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      return await exchange(request);
    } finally {
      exchangeActive = false;
    }
  };
  f.site.ready = async () => {
    catalogActive = true;
    if (exchangeActive) overlapped = true;
    try {
      await new Promise(resolve => setTimeout(resolve, 8));
      return await ready();
    } finally {
      catalogActive = false;
    }
  };
  const ticket = "a".repeat(43);
  const response = await f.run(new Request(`${app}/alook/session`, {
    method: "POST", headers: { "content-type": "application/json", origin: app }, body: JSON.stringify({ ticket, artifactId: id }),
  }));
  assert.equal(response.status, 200);
  assert.equal(overlapped, true);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get("set-cookie"), "oa_session=opaque; HttpOnly; Path=/; SameSite=Lax");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const header = response.headers.get("server-timing");
  const timings = new Map(header.split(", ").map(value => {
    const match = /^([a-z_]+);dur=(\d+(?:\.\d+)?)$/.exec(value);
    assert.ok(match, value);
    return [match[1], Number(match[2])];
  }));
  assert.deepEqual(new Set(timings.keys()), new Set(["alook_exchange", "oa_catalog", "oa_user", "oa_session", "alook_session"]));
  assert.equal(timings.size, 5);
  assert.ok(timings.get("alook_exchange") >= 5);
  assert.ok(timings.get("alook_session") >= timings.get("alook_exchange"));
  for (const value of [ticket, serviceKey, id, "reader", "A person", "entry-a", "opaque"]) assert.equal(header.includes(value), false);
});

test("session failures report the failed backend phase without creating a session", async () => {
  const f = fixture();
  f.site.ready = async () => { throw new Error("catalog unavailable"); };
  const response = await f.run(new Request(`${app}/alook/session`, {
    method: "POST", headers: { "content-type": "application/json", origin: app }, body: JSON.stringify({ ticket: "a".repeat(43), artifactId: id }),
  }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Page host unavailable" });
  const names = new Set(response.headers.get("server-timing").split(", ").map(value => value.split(";")[0]));
  assert.deepEqual(names, new Set(["alook_exchange", "oa_catalog", "alook_session"]));
  assert.equal(f.calls.some(([kind]) => kind === "session" || kind === "user"), false);
});

test("rejected viewer tickets fail fast without waiting for a stalled catalog", async () => {
  const f = fixture();
  let releaseCatalog;
  f.env.ALOOK_WEB.fetch = async () => new Response(null, { status: 404 });
  f.site.ready = () => new Promise((_resolve, reject) => { releaseCatalog = () => reject(new Error("late catalog error")); });
  const result = await Promise.race([
    f.run(new Request(`${app}/alook/session`, {
      method: "POST", headers: { "content-type": "application/json", origin: app }, body: JSON.stringify({ ticket: "a".repeat(43), artifactId: id }),
    })),
    new Promise((_, reject) => setTimeout(() => reject(new Error("404 waited on stalled catalog")), 200)),
  ]);
  assert.equal(result.status, 404);
  assert.equal(f.calls.some(([kind]) => kind === "session" || kind === "user"), false);
  const names = new Set(result.headers.get("server-timing").split(", ").map(value => value.split(";")[0]));
  assert.deepEqual(names, new Set(["alook_exchange", "alook_session"]));
  // Late catalog rejection after fast-fail must not surface as an unhandled rejection.
  releaseCatalog();
  await new Promise(resolve => setTimeout(resolve, 10));
});

test("publish requires the service credential and never replaces an existing Page", async () => {
  const f = fixture();
  const req = (key) => new Request(`${app}/alook/import/${id}`, { method: "POST", body: "archive", headers: { authorization: `Bearer ${key}`, "content-type": "application/zip", "x-alook-subject": "bot" } });
  assert.equal((await f.run(req("wrong"))).status, 401);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run(req(serviceKey))).status, 201);
  assert.equal((await f.run(req(serviceKey))).status, 200);
  assert.equal(f.calls.filter(([kind]) => kind === "import").length, 1);
  const foreign = { ...f.artifacts.get(id), ownerUser: alookUserId("another-bot") };
  f.artifacts.set(id, foreign);
  assert.equal((await f.run(req(serviceKey))).status, 409);
});

test("publish refuses oversized archives before allocating a room", async () => {
  const f = fixture();
  const response = await f.run(new Request(`${app}/alook/import/${id}`, {
    method: "POST", body: "archive", headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/zip", "x-alook-subject": "bot", "content-length": String(16 * 1024 * 1024 + 1) },
  }));
  assert.equal(response.status, 413);
  assert.equal(f.calls.filter(([kind]) => kind === "import").length, 0);
});

test("HTTPS embedding uses a secure partitioned cookie across Alook and Page sites", () => {
  const cookie = "oa_session=opaque; HttpOnly; Path=/; SameSite=Lax";
  assert.equal(pageSessionCookie(cookie, app), cookie);
  const result = pageSessionCookie(cookie, "https://alook.page");
  assert.match(result, /SameSite=None/);
  assert.match(result, /; Secure;/);
  assert.match(result, /; Partitioned$/);
  assert.match(result, /HttpOnly/);
  assert.doesNotMatch(result, /SameSite=Lax/);
});

test("session renewal and deletion keep the same partition while other cookies remain unchanged", () => {
  const headers = new Headers();
  headers.append("set-cookie", "__Host-oa_session=; Max-Age=0; HttpOnly; Secure; Path=/; SameSite=Lax");
  headers.append("set-cookie", "unrelated=value; Path=/; SameSite=Lax");
  const response = adaptSessionResponse(new Response(null, { headers }), "https://alook.page");
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /Max-Age=0/);
  assert.match(cookies[0], /SameSite=None; Partitioned/);
  assert.equal(cookies[1], "unrelated=value; Path=/; SameSite=Lax");
});

test("content-origin editor responses extend frame-ancestors only when already allowing the Shell origin", () => {
  const editor = new Response("<html></html>", {
    headers: { "content-security-policy": `frame-ancestors ${app}; object-src 'none'` },
  });
  const allowed = allowContentEmbedding(editor, app, [parent]);
  assert.equal(allowed.headers.get("content-security-policy"), `frame-ancestors ${app} ${parent}; object-src 'none'`);

  const denied = new Response("nope", {
    headers: { "content-security-policy": "default-src 'none'; frame-ancestors 'none'" },
  });
  const untouched = allowContentEmbedding(denied, app, [parent]);
  assert.equal(untouched.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
});

test("invalidation requires service credential, clears access cache, and refreshes the room", async () => {
  const f = fixture();
  let refreshed = 0;
  f.site.room = (targetId) => ({
    refresh: async () => { refreshed++; f.calls.push(["refresh", targetId]); },
  });
  const req = (credential = serviceKey) => new Request(`${app}/alook/invalidate/${id}`, {
    method: "POST", headers: { authorization: `Bearer ${credential}` },
  });
  assert.equal((await f.run(req("wrong"))).status, 401);
  assert.equal(refreshed, 0);
  const res = await f.run(req());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { invalidated: true });
  assert.ok(f.calls.some(([kind, targetId]) => kind === "invalidate" && targetId === id));
  assert.equal(refreshed, 1);
});

test("whole-resource deletion accepts owner or legacy creator subject and retains a failed destruction for retry", async () => {
  const f = fixture();
  f.artifacts.set(id, { id, ownerUser: alookUserId("creator"), trashedAt: null });
  f.deps.purgeArtifact = async (_catalog, remove, input) => { await remove(input.id); f.artifacts.delete(input.id); };
  const req = (subject, credential = serviceKey, legacySubject) => new Request(`${app}/alook/resources/${id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${credential}`, "x-alook-subject": subject, ...(legacySubject ? { "x-alook-legacy-subject": legacySubject } : {}) },
  });
  assert.equal((await f.run(req("creator", "wrong"))).status, 401);
  assert.equal((await f.run(req("reader"))).status, 404);
  const remove = f.site.removeArtifact;
  f.site.removeArtifact = async () => { throw new Error("storage unavailable"); };
  assert.equal((await f.run(req("owner", serviceKey, "creator"))).status, 503);
  assert.equal(f.artifacts.get(id).trashedAt, "now");
  f.site.removeArtifact = remove;
  assert.equal((await f.run(req("owner", serviceKey, "creator"))).status, 200);
  assert.equal(f.artifacts.has(id), false);
  assert.ok(f.calls.some(([kind, targetId]) => kind === "invalidate" && targetId === id));
  assert.equal((await f.run(req("owner", serviceKey, "creator"))).status, 200);
});

test("filterAlookActions strips cloud-unsupported actions and arguments without mutating upstream schemas", () => {
  const serverActions = [
    { name: "check", title: "Check", effect: "read", schema: { type: "object", properties: {} } },
    { name: "upload", title: "Upload", effect: "write", schema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] } },
    { name: "context", title: "Context", effect: "read", schema: { type: "object", properties: {} } },
    { name: "asking", title: "Asking", effect: "read", schema: { type: "object", properties: {} } },
    { name: "snapshot", title: "Snapshot", effect: "read", schema: { type: "object", properties: {} } },
  ];
  const docsExport = {
    name: "export",
    title: "The doc as markdown, Word, PDF or a page to print",
    effect: "read",
    schema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["markdown", "docx", "pdf", "html"] },
        tab: { type: "string" },
        paper: { type: "string", enum: ["a4", "letter"] },
        out: { type: "string" },
      },
    },
  };
  const docsActions = [
    ...serverActions,
    { name: "duplicate", title: "Duplicate", effect: "write", schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
    { name: "read", title: "Read", effect: "read", schema: { type: "object", properties: {} } },
    docsExport,
    { name: "import", title: "Import", effect: "write", schema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] } },
  ];

  const filteredDocs = filterAlookActions("docs", docsActions);
  assert.deepEqual(filteredDocs.map(a => a.name), ["check", "read", "export"]);
  const filteredDocsExport = filteredDocs.find(a => a.name === "export");
  assert.deepEqual(filteredDocsExport.schema.properties.format.enum, ["markdown", "docx", "html"]);
  assert.equal("out" in filteredDocsExport.schema.properties, false);
  assert.deepEqual(docsExport.schema.properties.format.enum, ["markdown", "docx", "pdf", "html"]);
  assert.equal("out" in docsExport.schema.properties, true);

  const sheetsActions = [
    ...serverActions,
    { name: "read", title: "A read of the workbook: readSheets (the default), readCells; or showGuide, a walkthrough for the owner's open page", effect: "read", schema: { type: "object", properties: {} } },
    { name: "widget", title: "Widget", effect: "write", schema: { type: "object", properties: { verb: { type: "string" }, code: { type: "string" }, codeFile: { type: "string" } }, required: ["verb"] } },
    { name: "export", title: "Export", effect: "write", schema: { type: "object", properties: { file: { type: "string" }, csv: { type: "boolean" }, sheet: { type: "string" } } } },
  ];
  const filteredSheets = filterAlookActions("sheets", sheetsActions);
  assert.deepEqual(filteredSheets.map(a => a.name), ["check", "read", "widget", "export"]);
  assert.equal(filteredSheets.find(a => a.name === "read").title.includes("showGuide"), false);
  assert.equal("codeFile" in filteredSheets.find(a => a.name === "widget").schema.properties, false);
  assert.equal("file" in filteredSheets.find(a => a.name === "export").schema.properties, false);
  assert.equal("csv" in filteredSheets.find(a => a.name === "export").schema.properties, true);

  assert.deepEqual(filterAlookActions("slides", serverActions).map(a => a.name), ["check"]);
  const pageActions = [{ name: "info", title: "Info", effect: "read", schema: {} }];
  assert.deepEqual(filterAlookActions("page", pageActions), pageActions);
});

test("operate endpoint filters actions and rejects cloud-unsupported action calls before hitting the room", async () => {
  const f = fixture();
  f.artifacts.set(id, { id, type: "docs", title: "Doc", ownerUser: alookUserId("bot"), trashedAt: null });
  const roomCalls = [];
  f.site.room = () => ({
    action: async (name, args) => { roomCalls.push([name, args]); return { ok: true }; },
  });
  f.deps.actionsOfType = () => [
    { name: "check", title: "Check", effect: "read", schema: { type: "object", properties: {} } },
    { name: "upload", title: "Upload", effect: "write", schema: { type: "object", properties: {} } },
    { name: "duplicate", title: "Duplicate", effect: "write", schema: { type: "object", properties: {} } },
    { name: "export", title: "Export", effect: "read", schema: { type: "object", properties: { format: { type: "string", enum: ["markdown", "pdf"] }, out: { type: "string" } } } },
  ];
  f.env.ALOOK_WEB.fetch = async () => Response.json({ role: "editor" });
  const operate = (body) => f.run(new Request(`${app}/alook/operate/${id}`, {
    method: "POST",
    headers: { authorization: `Bearer ${serviceKey}`, "x-alook-subject": "bot", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  const listed = await operate({ kind: "actions" });
  assert.equal(listed.status, 200);
  const { actions } = await listed.json();
  assert.deepEqual(actions.map(a => a.name), ["check", "export"]);
  assert.deepEqual(actions[1].schema.properties.format.enum, ["markdown"]);

  for (const body of [
    { kind: "action", name: "upload", args: { file: "/etc/passwd" } },
    { kind: "action", name: "snapshot", args: {} },
    { kind: "action", name: "asking", args: {} },
    { kind: "action", name: "context", args: {} },
    { kind: "action", name: "duplicate", args: { name: "Copy" } },
    { kind: "action", name: "import", args: { file: "/tmp/a.md" } },
    { kind: "action", name: "export", args: { format: "pdf" } },
    { kind: "action", name: "export", args: { format: "markdown", out: "/tmp/a.md" } },
  ]) {
    const res = await operate(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(roomCalls.length, 0);

  const okRes = await operate({ kind: "action", name: "export", args: { format: "markdown" } });
  assert.equal(okRes.status, 200);
  assert.deepEqual(roomCalls, [["export", { format: "markdown" }]]);

  assert.ok(validateAlookActionCall("sheets", "read", { payload: { kind: "showGuide", guide: { stops: [] } } }));
  assert.equal(validateAlookActionCall("sheets", "read", { payload: { kind: "readSheets" } }), null);
  assert.ok(validateAlookActionCall("sheets", "export", { file: "/tmp/a.xlsx" }));
  assert.ok(validateAlookActionCall("sheets", "widget", { verb: "create", codeFile: "/tmp/w.js" }));
  assert.equal(validateAlookActionCall("sheets", "export", { csv: true }), null);
  assert.equal(validateAlookActionCall("page", "info", {}), null);
});

function signAssertion(payload, secret = serviceKey) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

test("content-origin CORS OPTIONS preflights short-circuit at the edge for appOrigin without hitting upstream or DO", async () => {
  const f = fixture();
  let upstreamCalls = 0;
  f.site.fetch = async () => { upstreamCalls++; return new Response("upstream", { status: 200 }); };
  const ok = await f.run(new Request("https://art-1234567890abcdef.alook.page/docs/tok/_api/doc/session", {
    method: "OPTIONS",
    headers: { origin: app },
  }));
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), app);
  assert.equal(ok.headers.get("access-control-max-age"), "86400");
  assert.equal(upstreamCalls, 0);

  const foreign = await f.run(new Request("https://art-1234567890abcdef.alook.page/docs/tok/_api/doc/session", {
    method: "OPTIONS",
    headers: { origin: "https://evil.invalid" },
  }));
  assert.equal(foreign.status, 200);
  assert.equal(upstreamCalls, 1);
});

test("POST /alook/open/:id validates signed assertions, renders Shell directly in 1 hop, warms DO, and rejects replays or wrong origins", async () => {
  const f = fixture();
  f.artifacts.set(id, { id, type: "docs", title: "Direct Doc", ownerUser: alookUserId("reader"), trashedAt: null });
  const warmed = [];
  const primed = [];
  f.site.access.prime = (...args) => { primed.push(args); };
  f.site.room = (artifactId) => ({
    warm: async (userId, role) => { warmed.push([artifactId, userId, role]); },
    refresh: async () => {},
  });
  f.site.renderDirectShell = async (_ctx, input) => {
    f.calls.push(["renderDirectShell", input]);
    return new Response(`<html>${input.artifact.title}</html>`, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        ...(input.setCookie ? { "set-cookie": input.setCookie } : {}),
      },
    });
  };
  const pending = [];
  const runWithCtx = (req) => handlePageHostRequest(req, f.env, { waitUntil: (p) => pending.push(p) }, f.deps);
  const assertion = signAssertion({
    v: 1,
    artifactId: id,
    subject: "reader",
    name: "Reader",
    role: "editor",
    origin: app,
    nonce: randomBytes(18).toString("base64url"),
    exp: Date.now() + 60_000,
  });

  const wrongOrigin = await runWithCtx(new Request(`${app}/alook/open/${id}`, {
    method: "POST",
    headers: { origin: "https://evil.invalid", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ assertion }),
  }));
  assert.equal(wrongOrigin.status, 403);

  const ok = await runWithCtx(new Request(`${app}/alook/open/${id}`, {
    method: "POST",
    headers: { origin: parent, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ assertion }),
  }));
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "<html>Direct Doc</html>");
  assert.match(ok.headers.get("set-cookie"), /HttpOnly/);
  assert.match(ok.headers.get("content-security-policy"), /frame-ancestors http:\/\/localhost:3000/);
  assert.equal(ok.headers.get("x-frame-options"), null);
  assert.equal(f.calls.filter(([kind]) => kind === "exchange").length, 0);
  assert.equal(primed.length, 1);
  await Promise.all(pending);
  assert.deepEqual(warmed, [[id, alookUserId("reader"), "editor"]]);

  const replay = await runWithCtx(new Request(`${app}/alook/open/${id}`, {
    method: "POST",
    headers: { origin: parent, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ assertion }),
  }));
  assert.equal(replay.status, 403);
  assert.match(await replay.text(), /bootstrap_error/);

  const expired = signAssertion({
    v: 1,
    artifactId: id,
    subject: "reader",
    name: "Reader",
    role: "viewer",
    origin: app,
    nonce: randomBytes(18).toString("base64url"),
    exp: Date.now() - 1_000,
  });
  assert.equal(verifyOpenAssertion(expired, serviceKey, app, id), null);
});

test("POST /alook/direct-open/:id requires service auth, warms DO, and mints a direct content URL without oa_session", async () => {
  const f = fixture();
  f.artifacts.set(id, { id, type: "docs", title: "Direct Doc", ownerUser: alookUserId("owner"), trashedAt: null, grantsVersion: 1 });
  const warmed = [];
  const pending = [];
  const directUrl = `https://art-1234567890.alook.page/docs/signed-token/index.html`;
  f.site.mintDirectPageUrl = async (_ctx, { artifact, role }) => {
    assert.equal(artifact.id, id);
    assert.equal(role, "viewer");
    return { directUrl, contentOrigin: "https://art-1234567890.alook.page" };
  };
  f.site.room = (roomId) => ({
    async warm(userId, role) { warmed.push([roomId, userId, role]); },
    async refresh() { return { dropped: 0 }; },
  });
  const ctx = { waitUntil(p) { pending.push(p); } };
  const unauth = await handlePageHostRequest(new Request(`${app}/alook/direct-open/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subject: "public:hash", name: "Guest", role: "viewer" }),
  }), f.env, ctx, { site: f.site, startSession: f.startSession, actionsOfType: () => [], purgeArtifact: async () => {} });
  assert.equal(unauth.status, 401);

  const ok = await handlePageHostRequest(new Request(`${app}/alook/direct-open/${id}`, {
    method: "POST",
    headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ subject: "public:hash", name: "Guest", role: "viewer" }),
  }), f.env, ctx, { site: f.site, startSession: f.startSession, actionsOfType: () => [], purgeArtifact: async () => {} });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.directUrl, directUrl);
  assert.equal(data.contentOrigin, "https://art-1234567890.alook.page");
  await Promise.all(pending);
  assert.deepEqual(warmed, [[id, alookUserId("public:hash"), "viewer"]]);

  const pageShell = allowContentEmbedding(
    new Response("<html>shell</html>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'self'; frame-src https://*.alook.page",
      },
    }),
    app,
    [parent],
    "art-1234567890.alook.page",
  );
  assert.match(pageShell.headers.get("content-security-policy"), new RegExp(`frame-ancestors ${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  const opaqueSandbox = allowContentEmbedding(
    new Response("<html>page</html>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; frame-src 'self'",
      },
    }),
    app,
    [parent],
    "art-1234567890--opaque999.alook.page",
  );
  assert.equal(opaqueSandbox.headers.get("content-security-policy"), "default-src 'self'; frame-src 'self'");

  const staticDirectSandbox = allowContentEmbedding(
    new Response("<html>static</html>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'",
        "x-alook-direct-static": "1",
        "x-alook-public": "1",
      },
    }),
    app,
    [parent],
    "art-1234567890--opaque999.alook.page",
  );
  assert.equal(staticDirectSandbox.headers.get("content-security-policy"), `default-src 'self'; frame-ancestors ${parent}`);
  assert.equal(staticDirectSandbox.headers.get("x-alook-direct-static"), null);
  assert.equal(staticDirectSandbox.headers.get("x-alook-public"), null);
});

test("alook.page apex, public-only edge cache, private bypass, and synchronous revocation purge", async () => {
  resetHostMemoForTests();
  const f = fixture();
  const kv = new Map();
  const edgeStore = new Map();
  const savedCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = edgeStore.get(typeof key === "string" ? key : key.url);
        return hit ? hit.clone() : undefined;
      },
      async put(key, res) {
        edgeStore.set(typeof key === "string" ? key : key.url, res.clone());
      },
      async delete(key) {
        return edgeStore.delete(typeof key === "string" ? key : key.url);
      },
    },
  };
  try {
    const shareOrigin = "https://alook.page";
    const token = "T".repeat(43);
    const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    let shareActive = true;
    let resolveCalls = 0;
    let contentFetches = 0;
    f.env.ALOOK_PUBLIC_SHARE_ORIGIN = shareOrigin;
    f.env.ALOOK_EMBED_ORIGINS = JSON.stringify([parent, shareOrigin]);
    f.env.ALOOK_WEB = {
      async fetch(req) {
        if (new URL(req.url).pathname === "/api/community/pages/public-resolve") {
          resolveCalls++;
          if (!shareActive) return Response.json({ error: "Not found" }, { status: 404 });
          return Response.json({ artifactId: id, title: "Fast Static", type: "page", publicTokenHash: tokenHash });
        }
        return Response.json({ error: "Not found" }, { status: 404 });
      },
    };
    const origReady = f.site.ready;
    f.site.ready = async () => {
      const cat = await origReady();
      cat.driver = {
        async get(_sql, params) {
          const val = kv.get(`${params[0]}:${params[1]}`);
          return val !== undefined ? { value: val } : null;
        },
        async run(sql, params) {
          if (sql.startsWith("DELETE")) kv.delete(`${params[0]}:${params[1]}`);
          else kv.set(`${params[0]}:${params[1]}`, params[2]);
        },
      };
      return cat;
    };
    f.artifacts.set(id, { id, type: "page", title: "Fast Static", ownerUser: alookUserId("owner"), trashedAt: null, grantsVersion: 1 });
    f.site.room = () => ({
      async warm(_userId, _role, opts) {
        return { ok: true, opaque: "abcdefghijklmnopqrstuvwx", ...(opts?.includeMeta ? { staticPage: true, ver: "v1hash" } : {}) };
      },
      async refresh() { return { dropped: 0 }; },
      async alookMeta() { return { staticPage: true, ver: "v1hash" }; },
    });
    const staticDirectUrl = "https://art-1234567890abcdef--abcdefghijklmnopqrstuvwx.alook.page/_f/v1hash/";
    f.site.mintDirectPageUrl = async () => ({
      directUrl: staticDirectUrl,
      contentOrigin: "https://art-1234567890abcdef--abcdefghijklmnopqrstuvwx.alook.page",
      staticDirect: true,
      contentVersion: "v1hash",
      opaque: "abcdefghijklmnopqrstuvwx",
    });
    f.site.fetch = async (req) => {
      contentFetches++;
      const parsed = new URL(req.url);
      const isPrivate = parsed.hostname.includes("private");
      const isAsset = parsed.pathname.endsWith("/style.css");
      return new Response(isAsset ? "body{color:#111}" : "<html>ok</html>", {
        status: 200,
        headers: {
          "content-type": isAsset ? "text/css; charset=utf-8" : "text/html; charset=utf-8",
          "content-security-policy": "default-src 'self'",
          ...(isAsset ? { "cache-control": "public, max-age=31536000, immutable" } : { "x-alook-direct-static": "1" }),
          ...(isPrivate ? {} : { "x-alook-public": "1" }),
        },
      });
    };

    const call = (req) => handlePageHostRequest(req, f.env, {}, { site: f.site, startSession: f.startSession, actionsOfType: () => [], purgeArtifact: async () => {} });

    const robots = await call(new Request(`${shareOrigin}/robots.txt`));
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Disallow: \//);

    const badToken = await call(new Request(`${shareOrigin}/too-short`));
    assert.equal(badToken.status, 404);

    const shellMiss = await call(new Request(`${shareOrigin}/${token}`));
    assert.equal(shellMiss.status, 200);
    assert.equal(shellMiss.headers.get("x-alook-cache"), "MISS");
    assert.equal(resolveCalls, 1);
    assert.match(await shellMiss.text(), /_f\/v1hash\//);

    const shellHit = await call(new Request(`${shareOrigin}/${token}`));
    assert.equal(shellHit.status, 200);
    assert.equal(shellHit.headers.get("x-alook-cache"), "HIT");
    assert.equal(resolveCalls, 1);

    const pubMiss = await call(new Request(staticDirectUrl, { headers: { referer: `${shareOrigin}/`, "sec-fetch-dest": "iframe" } }));
    assert.equal(pubMiss.status, 200);
    assert.equal(pubMiss.headers.get("x-alook-cache"), "MISS");
    assert.equal(contentFetches, 1);

    const pubHit = await call(new Request(staticDirectUrl, { headers: { referer: `${shareOrigin}/`, "sec-fetch-dest": "iframe" } }));
    assert.equal(pubHit.status, 200);
    assert.equal(pubHit.headers.get("x-alook-cache"), "HIT");
    assert.equal(contentFetches, 1);

    const staticCssUrl = `${staticDirectUrl}style.css`;
    const cssMiss = await call(new Request(staticCssUrl));
    assert.equal(cssMiss.status, 200);
    assert.equal(cssMiss.headers.get("x-alook-cache"), "MISS");
    assert.equal(cssMiss.headers.get("cache-control"), "private, max-age=31536000, immutable");
    const cachedCss = edgeStore.get(staticCssUrl);
    assert.ok(cachedCss, "Public /_f/<ver>/* asset must enter edge cache");
    const maxAgeMatch = /max-age=(\d+)/.exec(cachedCss.headers.get("cache-control") ?? "");
    assert.ok(maxAgeMatch && Number(maxAgeMatch[1]) <= 15, `caches.default must cap public /_f/<ver>/* TTL to <= 15s, got: ${cachedCss.headers.get("cache-control")}`);
    const cssHit = await call(new Request(staticCssUrl));
    assert.equal(cssHit.status, 200);
    assert.equal(cssHit.headers.get("x-alook-cache"), "HIT");
    assert.equal(cssHit.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.equal(cssHit.headers.get("x-alook-edge-immutable"), null);
    assert.equal(contentFetches, 2);

    const evilRef = await call(new Request(staticDirectUrl, { headers: { referer: "https://evil.example/", "sec-fetch-dest": "iframe" } }));
    assert.equal(evilRef.status, 403);

    const privUrl = "https://art-1234567890--privateopaque000000000000.alook.page/_f/v1hash/";
    const priv1 = await call(new Request(privUrl, { headers: { referer: `${parent}/`, "sec-fetch-dest": "iframe" } }));
    assert.equal(priv1.headers.get("x-alook-cache"), "BYPASS");
    const priv2 = await call(new Request(privUrl, { headers: { referer: `${parent}/`, "sec-fetch-dest": "iframe" } }));
    assert.equal(priv2.headers.get("x-alook-cache"), "BYPASS");
    assert.equal(contentFetches, 4);
    assert.equal(edgeStore.has(privUrl), false);

    shareActive = false;
    const inv = await call(new Request(`${app}/alook/invalidate/${id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${serviceKey}` },
    }));
    assert.equal(inv.status, 200);
    assert.equal(edgeStore.size, 0);

    const afterRevoke = await call(new Request(`${shareOrigin}/${token}`));
    assert.equal(afterRevoke.status, 404);
  } finally {
    globalThis.caches = savedCaches;
    resetHostMemoForTests();
  }
});
