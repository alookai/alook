import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectLiveSdkUsage, signLiveTicket, verifyLiveTicket } from "./live-routes.mjs";
import { PageLiveObject } from "./page-live.mjs";
import { renderPublicSharePageResponse } from "./public-shell.mjs";
import { handleStaticPageHostRequest } from "./static-host.mjs";
import {
  AUTH, createLiveContext, createLiveEnv, createMemoryR2, installLiveGlobals,
  makeZip, MockSocket, postJson, SERVICE_KEY,
} from "./test-utils/live.harness.mjs";

let restoreGlobals;
beforeEach(() => { restoreGlobals = installLiveGlobals(); });
afterEach(() => {
  restoreGlobals?.();
  vi.useRealTimers();
});

function deferredPost(url, payload, headers = {}) {
  let release;
  const body = new ReadableStream({
    start(c) {
      release = () => {
        c.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        c.close();
      };
    },
  });
  return { req: new Request(url, { method: "POST", duplex: "half", headers, body }), release };
}

describe("Page Live Engine (KV-only DO, routes, shell, SDK v2)", () => {
  it("detects alook.kv in O(N), validates tickets, and keeps static live:false pages zero-DO", async () => {
    const enc = (s) => Buffer.from(s, "utf8");
    for (const s of [
      "window.alook.kv.get('a')", "alook . kv . inc('n')", "alook?.kv.set('k',1)",
      "alook.room.join()", "alook?.room.send('x',1)", "alook.scores.submit(9)", "alook?.scores.top()",
    ]) {
      expect(detectLiveSdkUsage(new Map([["index.html", enc(s)]]))).toBe(true);
    }
    for (const s of [
      "alook.send('hi')", "myalook.kv.get()", "myalook.room.join()",
      "alook.kvstore", "alook.rooms", "alook.scoreboard",
    ]) {
      expect(detectLiveSdkUsage(new Map([["app.js", enc(s)]]))).toBe(false);
    }
    expect(detectLiveSdkUsage(new Map([["styles.css", enc("alook.kv.get()")]]))).toBe(false);
    const t0 = performance.now();
    expect(detectLiveSdkUsage(new Map([["big.js", enc("alook" + " ".repeat(80_000) + "x")]]))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
    const bigAssets = new Map([
      ["assets/a0.js", new Uint8Array(2 * 1024 * 1024)],
      ["assets/a1.js", new Uint8Array(2 * 1024 * 1024)],
      ["assets/a2.js", new Uint8Array(2 * 1024 * 1024)],
      ["assets/a3.js", new Uint8Array(2 * 1024 * 1024)],
      ["assets/a4.js", new Uint8Array(2 * 1024 * 1024)],
      ["index.html", enc("<script>alook.kv.get('ok')</script>")],
    ]);
    expect(detectLiveSdkUsage(bigAssets)).toBe(true);

    const now = 1_780_000_000_000;
    const tkt = signLiveTicket(SERVICE_KEY, { a: "art_livepage1234", s: "member", e: now + 60_000 });
    expect(verifyLiveTicket(SERVICE_KEY, tkt, "art_livepage1234", now)).toEqual({
      a: "art_livepage1234", s: "member", e: now + 60_000,
    });
    expect([
      verifyLiveTicket(SERVICE_KEY, tkt, "art_otherpage999", now),
      verifyLiveTicket(SERVICE_KEY, tkt, "art_livepage1234", now + 60_000),
      verifyLiveTicket(SERVICE_KEY, `${tkt}x`, "art_livepage1234", now),
    ]).toEqual([null, null, null]);
    expect(() => signLiveTicket("short", { a: "art_livepage1234", s: "member", e: now + 60_000 })).toThrow();

    const throwingDo = {
      idFromName() { throw new Error("DO must NOT be called"); },
      get() { throw new Error("DO must NOT be called"); },
    };
    const env = createLiveEnv(createMemoryR2(), { PAGE_LIVE: throwingDo });
    const aid = "art_staticonly123", base = "https://page.alook.ai/alook";
    const zip = makeZip([{ name: "index.html", data: "<script>alook.state.get()</script>" }]);
    const run = (r) => handleStaticPageHostRequest(r, env);
    expect(await (await run(new Request(`${base}/import/${aid}`, { method: "POST", headers: AUTH, body: zip }))).json())
      .toMatchObject({ artifactId: aid, live: false });
    expect(await (await run(postJson(`${base}/direct-open/${aid}`, { subject: "u_1" }, AUTH))).json())
      .toMatchObject({ isLive: false });
    const forged = signLiveTicket(SERVICE_KEY, { a: aid, s: "member", e: Date.now() + 60_000 });
    expect((await run(new Request("https://art-staticonly123.alook.page/_alook/live/kv", {
      headers: { origin: "https://art-staticonly123.alook.page", authorization: `Bearer ${forged}` },
    }))).status).toBe(403);
    const th = createHash("sha256").update("T".repeat(43)).digest("hex").slice(0, 24);
    await run(postJson(`${base}/public-share/${aid}`, { tokenHash: th }, AUTH));
    expect((await run(new Request(`${base}/invalidate/${aid}`, { method: "POST", headers: AUTH }))).status).toBe(200);
    expect((await run(new Request(`${base}/resources/${aid}`, { method: "DELETE", headers: AUTH }))).status).toBe(200);
  });

  it("enforces PageLiveObject KV CRUD, caps, WS tags, quotas, epoch fences & non-resurrection", async () => {
    const h = createLiveContext(), bucket = createMemoryR2(), tok = "a1b2c3d4e5f60718293a4b5c";
    await bucket.put("pages/art_kvtest12345/manifest.json", JSON.stringify({ live: true }));
    await bucket.put("pages/art_kvtest12345/public.json", JSON.stringify({ live: true, tokenHash: tok }));
    const live = new PageLiveObject(h.ctx, { PAGES_BUCKET: bucket });
    expect(h.getAutoResponse()).toEqual({ request: "ping", response: "pong" });
    const mH = { "x-alook-artifact-id": "art_kvtest12345", "x-alook-scope": "member" };
    const pH = { "x-alook-artifact-id": "art_kvtest12345", "x-alook-scope": "pub", "x-alook-token-hash": tok };
    const call = (p, init = {}) => live.fetch(new Request(`https://internal${p}`, init));
    const post = (body, hdrs = mH) => live.fetch(postJson("https://internal/kv", body, hdrs));

    const wsPub = await call("/kv/ws", { headers: pH }), wsMem = await call("/kv/ws", { headers: mH });
    expect([wsPub.status, wsMem.status]).toEqual([101, 101]);
    const [obsPub, obsMem] = [...h.sockets.keys()];
    expect(JSON.parse(obsPub.sent[0])).toEqual({ t: "all", entries: {} });
    expect(await (await post({ op: "set", key: "m", value: { ok: true, __proto__: { x: 1 } } })).json())
      .toEqual({ key: "m", value: { ok: true } });
    expect(({}).x).toBeUndefined();
    expect(JSON.parse(obsPub.sent[1])).toEqual({ t: "kv", op: "set", k: "m", v: { ok: true } });
    expect(await (await post({ op: "inc", key: "hits", delta: 3 })).json()).toEqual({ key: "hits", value: 3 });
    expect(await (await post({ op: "inc", key: "hits" })).json()).toEqual({ key: "hits", value: 4 });
    expect(await (await call("/kv?k=hits", { headers: mH })).json()).toEqual({ key: "hits", value: 4 });
    expect(await (await call("/kv", { headers: mH })).json()).toEqual({ entries: { hits: 4, m: { ok: true } } });
    expect(await (await post({ op: "del", key: "m" })).json()).toEqual({ key: "m", deleted: true });
    expect(JSON.parse(obsMem.sent.at(-1))).toEqual({ t: "kv", op: "del", k: "m" });

    for (const bad of [
      { op: "inc", key: "hits", delta: null }, { op: "inc", key: "hits", delta: "" },
      { op: "inc", key: "hits", delta: false }, { op: "bad", key: "hits" },
      { op: "set", key: "__proto__", value: 1 }, { op: "set", key: "a b", value: 1 },
    ]) expect((await post(bad)).status).toBe(400);
    await post({ op: "set", key: "str", value: "abc" });
    await post({ op: "set", key: "big", value: Number.MAX_SAFE_INTEGER });
    expect([
      (await post({ op: "inc", key: "str", delta: 1 })).status,
      (await post({ op: "inc", key: "big", delta: 10 })).status,
      (await post({ op: "set", key: "huge", value: "x".repeat(4200) })).status,
      (await call("/kv?k=__proto__", { headers: mH })).status,
      (await call("/nope", { headers: mH })).status,
    ]).toEqual([400, 400, 413, 400, 404]);

    const extras = Array.from({ length: 198 }, () => new MockSocket());
    for (const s of extras) h.sockets.set(s, new Set(["kv", "member"]));
    expect((await call("/kv/ws", { headers: mH })).status).toBe(429);
    for (const s of extras) h.sockets.delete(s);

    const ins = h.db.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, 1)");
    for (let i = 0; i < 65; i += 1) ins.run(`b_${i}`, JSON.stringify("x".repeat(4000)));
    expect((await post({ op: "set", key: "over", value: "y".repeat(3000) })).status).toBe(413);
    h.db.exec("DELETE FROM kv");
    for (let i = 0; i < 500; i += 1) ins.run(`k_${i}`, "1");
    expect((await post({ op: "set", key: "k_500", value: 1 })).status).toBe(409);

    const day = new Date().toISOString().slice(0, 10);
    h.db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, ?, ?)").run(day, "pub:writes", 200);
    h.db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, ?, ?)").run(day, "pub:ws", 2_000);
    expect([
      (await post({ op: "set", key: "k_0", value: 2 }, pH)).status,
      (await post({ op: "set", key: "k_0", value: 2 }, mH)).status,
    ]).toEqual([429, 200]);
    const qWs = await call("/kv/ws", { headers: pH });
    expect([qWs.status, qWs.headers.get("x-alook-live-code"), qWs.webSocket.closed.code])
      .toEqual([101, "quota_exceeded", 4002]);

    h.db.exec("DELETE FROM quota");
    const defPub = deferredPost("https://internal/kv", { op: "set", key: "k_0", value: 9 }, pH);
    const pPub = live.fetch(defPub.req);
    await Promise.resolve();
    expect(await (await call("/revoke-public", { method: "POST" })).json()).toEqual({ revoked: 1 });
    expect([obsPub.closed.code, obsMem.readyState]).toEqual([4003, 1]);
    defPub.release();
    expect((await pPub).status).toBe(403);

    const defPurge = deferredPost("https://internal/kv", { op: "set", key: "k_0", value: 8 }, mH);
    const pPurge = live.fetch(defPurge.req);
    await Promise.resolve();
    expect(await (await call("/purge", { method: "POST" })).json()).toEqual({ purged: true });
    expect(obsMem.closed.code).toBe(4004);
    defPurge.release();
    expect((await pPurge).status).toBe(403);
    await bucket.put("pages/art_kvtest12345/manifest.json", JSON.stringify({ live: false }));
    expect((await call("/kv/ws", { headers: mH })).status).toBe(403);
    expect((await call("/kv", { headers: mH })).status).toBe(403);
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(0);
    const resv = new MockSocket();
    live.webSocketClose(resv, 1006, "drop");
    expect(resv.closeCalls).toEqual([{ code: 1000, reason: "drop" }]);

    await bucket.put("pages/art_kvtest12345/manifest.json", JSON.stringify({ live: true }));
    expect((await call("/kv/ws", { headers: mH })).status).toBe(101);
    expect((await call("/kv/ws", { headers: mH })).status).toBe(101);
    expect((await call("/kv/ws", { headers: mH })).status).toBe(101);
    expect((await call("/kv/ws", { headers: mH })).status).toBe(101);
    const [wsBig, wsSmall, wsErr, wsKeep] = [...h.sockets.keys()];
    live.webSocketMessage(wsBig, "x".repeat(257));
    live.webSocketMessage(wsSmall, "hello");
    live.webSocketError(wsErr);
    expect([wsBig.closed.code, wsSmall.closed.code, wsErr.closed.code]).toEqual([1009, 1008, 1011]);
    const wsBin = new MockSocket();
    live.webSocketMessage(wsBin, new Uint8Array(300));
    expect(wsBin.closed.code).toBe(1009);
    const countsBefore = [wsBig.sent.length, wsSmall.sent.length, wsErr.sent.length, wsKeep.sent.length];
    expect((await post({ op: "set", key: "after", value: 1 })).status).toBe(200);
    expect([wsBig.sent.length, wsSmall.sent.length, wsErr.sent.length, wsKeep.sent.length]).toEqual([
      countsBefore[0], countsBefore[1], countsBefore[2], countsBefore[3] + 1,
    ]);
  });

  it("verifies routes, WAE, 5 R2 rollbacks, public-shell <16 KiB & SDK v2 kv + 401 refresh", async () => {
    const bucket = createMemoryR2(), wae = [], token = "L".repeat(43);
    const tokHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const env = createLiveEnv(bucket, {
      ANALYTICS: { writeDataPoint: (pt) => wae.push(pt) },
      ALOOK_WEB: {
        fetch: async () => Response.json({ artifactId: "art_liveapp1234", title: "App", publicTokenHash: tokHash }),
      },
    });
    const aid = "art_liveapp1234", origin = "https://art-liveapp1234.alook.page";
    const liveZip = makeZip([{ name: "index.html", data: "<script>alook.kv.get('x')</script>" }]);
    const staticZip = makeZip([{ name: "index.html", data: "<h1>Static</h1>" }]);
    const run = (r) => handleStaticPageHostRequest(r, env);
    const api = (p, init) => run(new Request(`https://page.alook.ai${p}`, init));
    const apiPost = (p, body) => run(postJson(`https://page.alook.ai${p}`, body, AUTH));
    const req = (p, init) => run(new Request(`${origin}${p}`, init));
    const failDo = {
      idFromName: (n) => ({ name: n }), get: () => ({ fetch: async () => new Response("down", { status: 500 }) }),
    };

    await api(`/alook/import/${aid}`, { method: "POST", headers: AUTH, body: liveZip });
    const shell = await run(new Request(`https://alook.page/${token}`));
    expect([shell.status, shell.headers.get("x-alook-cache")]).toEqual([200, "BYPASS"]);
    const mem = await (await apiPost(`/alook/direct-open/${aid}`, { subject: "u_1" })).json();
    const pub = await (await run(
      new Request(`https://alook.page/api/public/pages/${token}/viewer-token`, { method: "POST" }),
    )).json();
    const mAuth = { authorization: `Bearer ${mem.liveTicket}` }, pAuth = { authorization: `Bearer ${pub.liveTicket}` };

    const evilPost = { method: "POST", headers: { ...pAuth, origin: "https://e.t" }, body: "{}" };
    const bigPost = { method: "POST", headers: { ...mAuth, origin }, body: "x".repeat(20_000) };
    const postWs = { method: "POST", headers: { ...mAuth, origin, upgrade: "websocket" } };
    expect([
      (await req("/_alook/live/kv", evilPost)).status,
      (await req("/_alook/live/kv/ws", postWs)).status,
      (await req("/_alook/live/kv/ws", { headers: { ...mAuth, origin } })).status,
      (await req("/_alook/live/kv", { method: "DELETE", headers: { ...mAuth, origin } })).status,
      (await req("/_alook/live/nope", { headers: { ...mAuth, origin } })).status,
      (await req("/_alook/live/kv", { headers: { ...mAuth, referer: `${origin}/` } })).status,
      (await req("/_alook/live/kv", { headers: { ...mAuth, "sec-fetch-site": "same-origin" } })).status,
      (await req("/_alook/live/kv", bigPost)).status,
    ]).toEqual([403, 405, 426, 405, 404, 200, 200, 413]);

    const wsHdr = { origin, upgrade: "websocket" };
    const wsRes = await req(`/_alook/live/kv/ws?ticket=${pub.liveTicket}`, { headers: wsHdr });
    expect(wsRes.status).toBe(101);
    const db = env.PAGE_LIVE.instances.get(aid).harness.db;
    db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, 'pub:ws', 2000)")
      .run(new Date().toISOString().slice(0, 10));
    const qWs = await req(`/_alook/live/kv/ws?ticket=${pub.liveTicket}`, { headers: wsHdr });
    expect([qWs.status, qWs.headers.get("x-alook-live-code"), qWs.webSocket.closed.code]).toEqual([101, null, 4002]);
    expect(wae.map((p) => p.blobs[1])).toEqual(expect.arrayContaining(["page_host.live_kv", "page_host.quota_hit"]));

    const origDo = env.PAGE_LIVE;
    env.PAGE_LIVE = failDo;
    const newHash = createHash("sha256").update("R".repeat(43)).digest("hex").slice(0, 24);
    expect((await apiPost(`/alook/public-share/${aid}`, { tokenHash: newHash })).status).toBe(503);
    const staged = await (await api(`/alook/import/${aid}`, {
      method: "POST", headers: { ...AUTH, "x-alook-stage": "1" }, body: staticZip,
    })).json();
    const putMan = {
      method: "PUT", headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ ver: staged.ver, title: "S", fileCount: staged.fileCount }),
    };
    expect([
      (await api(`/alook/resources/${aid}/manifest`, putMan)).status,
      (await api(`/alook/import/${aid}`, { method: "POST", headers: AUTH, body: staticZip })).status,
      (await api(`/alook/invalidate/${aid}`, { method: "POST", headers: AUTH })).status,
    ]).toEqual([503, 503, 503]);
    let midStatus = 0;
    env.PAGE_LIVE = {
      idFromName: (n) => ({ name: n }),
      get: () => ({
        async fetch() {
          midStatus = (await req("/_alook/live/kv", { headers: { ...mAuth, origin } })).status;
          return new Response("down", { status: 500 });
        },
      }),
    };
    expect((await api(`/alook/resources/${aid}`, { method: "DELETE", headers: AUTH })).status).toBe(503);
    expect([midStatus, (await (await bucket.get(`pages/${aid}/manifest.json`)).json()).live]).toEqual([403, true]);
    env.PAGE_LIVE = origDo;
    const cacheDeletes = [];
    const hadCaches = "caches" in globalThis;
    const prevCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async delete(u) {
          cacheDeletes.push(u);
          return true;
        },
      },
    };
    try {
      expect((await api(`/alook/import/${aid}`, { method: "POST", headers: AUTH, body: liveZip })).status).toBe(200);
    } finally {
      if (hadCaches) globalThis.caches = prevCaches;
      else delete globalThis.caches;
    }
    expect(cacheDeletes).toContain(`https://alook.page/__alook_edge/shell/${tokHash}`);

    const memWs = await req(`/_alook/live/kv/ws?ticket=${mem.liveTicket}`, { headers: wsHdr });
    expect(memWs.status).toBe(101);
    const slowPub = deferredPost(`${origin}/_alook/live/kv`, { op: "set", key: "r1", value: 1 }, { ...pAuth, origin });
    const pSlowPub = run(slowPub.req);
    await Promise.resolve();
    expect((await api(`/alook/invalidate/${aid}`, { method: "POST", headers: AUTH })).status).toBe(200);
    slowPub.release();
    expect((await pSlowPub).status).toBe(403);

    const slowMem = deferredPost(`${origin}/_alook/live/kv`, { op: "set", key: "r2", value: 1 }, { ...mAuth, origin });
    const pSlowMem = run(slowMem.req);
    await Promise.resolve();
    expect((await api(`/alook/resources/${aid}`, { method: "DELETE", headers: AUTH })).status).toBe(200);
    slowMem.release();
    expect((await pSlowMem).status).toBe(403);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(0);
    expect([wsRes.webSocket.closed.code, memWs.webSocket.closed.code]).toEqual([4003, 4004]);

    const runShell = async (isLive, msgs) => {
      const html = await renderPublicSharePageResponse({
        token, title: "App", contentOrigin: origin, directUrl: `${origin}/_pub/v1/sig/index.html`,
        isLive, ...(isLive ? { liveTicket: "t1" } : {}),
      }).text();
      const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
      const posted = [], listeners = [], noop = () => {}, fw = { postMessage: (msg) => posted.push(msg) };
      const els = {
        "alook-public-frame": { contentWindow: fw, dataset: {}, addEventListener: noop, removeAttribute: noop },
        "alook-public-loading": { classList: { add: noop, remove: noop } },
        "alook-public-error": { hidden: true }, "alook-public-retry": { addEventListener: noop },
      };
      vm.runInNewContext(script, {
        Error, encodeURIComponent, setTimeout: () => 1, clearTimeout: noop,
        document: { getElementById: (id) => els[id] ?? null },
        window: { addEventListener: (_t, fn) => listeners.push(fn) },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ isLive: true, liveTicket: "t2" }) }),
      });
      for (const [id, method] of msgs) {
        listeners.forEach((fn) => fn({ source: fw, origin, data: { channel: "alook-page-v1", id, method } }));
      }
      await new Promise((r) => setTimeout(r, 0));
      return { html, byId: (id) => posted.find((m) => m.id === id) };
    };
    const liveS = await runShell(true, [["m1", "init"], ["m2", "live.ticket"]]);
    expect([liveS.byId("m1").result.isLive, liveS.byId("m2").result.liveTicket]).toEqual([true, "t2"]);
    const statS = await runShell(false, [["s1", "init"], ["s2", "live.ticket"]]);
    expect(Buffer.byteLength(statS.html, "utf8")).toBeLessThan(16_384);
    expect(statS.byId("s2")).toMatchObject({ ok: false, error: { code: "NOT_LIVE" } });

    const sdkSrc = await (await run(new Request(`${origin}/_alook/sdk.js`))).text();
    let onMsg, tSeq = 1, first401 = true;
    const reqs = [], sockets = [], events = [];
    const win = {
      location: { protocol: "https:", host: "art-liveapp1234.alook.page" },
      parent: {
        postMessage(m) {
          const r = { isLive: true, liveTicket: m.method === "init" ? "t1" : `t${++tSeq}` };
          onMsg({ source: win.parent, data: { channel: "alook-page-v1", id: m.id, ok: true, result: r } });
        },
      },
      addEventListener: (_t, fn) => { onMsg = fn; },
    };
    class FakeWs extends MockSocket {
      constructor(url) {
        super();
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", { data: JSON.stringify({ t: "all", entries: { a: 1 } }) });
        });
      }
    }
    vm.runInNewContext(sdkSrc, {
      window: win, Map, Set, Promise, Error, Object, String, Boolean, Math, JSON, encodeURIComponent, WebSocket: FakeWs,
      setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a),
      setInterval: (...a) => globalThis.setInterval(...a), clearInterval: (...a) => globalThis.clearInterval(...a),
      fetch: async (url, init) => {
        const b = init?.body ? JSON.parse(init.body) : null;
        reqs.push(init?.headers?.authorization);
        if (first401) {
          first401 = false;
          return { ok: false, status: 401, json: async () => ({ error: "Exp" }) };
        }
        const data = !b
          ? (url.includes("?k=") ? { value: 7 } : { entries: { a: 1 } })
          : (b.op === "del" ? { deleted: true } : { value: b.value ?? 2 });
        return { ok: true, status: 200, json: async () => data };
      },
    });
    expect([await win.alook.kv.get("a"), await win.alook.kv.get(), await win.alook.kv.set("k", "v"),
      await win.alook.kv.inc("n"), await win.alook.kv.delete("k")]).toEqual([7, { a: 1 }, "v", 2, true]);
    expect(reqs.slice(0, 2)).toEqual(["Bearer t1", "Bearer t2"]);
    const unsub = win.alook.kv.watch((e) => events.push(e));
    await new Promise((r) => setTimeout(r, 10));
    sockets[0].emit("message", { data: JSON.stringify({ t: "kv", op: "set", k: "x", v: 9 }) });
    expect(events).toEqual([{ type: "all", entries: { a: 1 } }, { type: "kv", op: "set", key: "x", value: 9 }]);
    const lateEvents = [];
    const unsub2 = win.alook.kv.subscribe((e) => {
      if (e.entries) e.entries.mutated = true;
      lateEvents.push(e);
    });
    expect(lateEvents).toEqual([]);
    await Promise.resolve();
    expect(lateEvents).toEqual([{ type: "all", entries: { a: 1, x: 9, mutated: true } }]);
    sockets[0].emit("message", { data: JSON.stringify({ t: "kv", op: "del", k: "a" }) });
    const thirdEvents = [];
    const unsub3 = win.alook.kv.subscribe((e) => thirdEvents.push(e));
    await Promise.resolve();
    expect(thirdEvents).toEqual([{ type: "all", entries: { x: 9 } }]);
    unsub();
    unsub2();
    unsub3();
    expect(sockets[0].closed.code).toBe(1000);

    restoreGlobals();
    restoreGlobals = null;
    expect("WebSocketPair" in globalThis).toBe(false);
    expect("WebSocketRequestResponsePair" in globalThis).toBe(false);
  });

  it("supports PageLiveObject room hibernation, failover, adaptive 33ms batching, isolation & limits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    const h = createLiveContext(), bucket = createMemoryR2(), tok = "a1b2c3d4e5f60718293a4b5c";
    await bucket.put("pages/art_roomgame1234/manifest.json", JSON.stringify({ live: true, type: "game" }));
    await bucket.put("pages/art_roomgame1234/public.json", JSON.stringify({ live: true, tokenHash: tok }));
    let live = new PageLiveObject(h.ctx, { PAGES_BUCKET: bucket });
    const mH = { "x-alook-artifact-id": "art_roomgame1234", "x-alook-scope": "member" };
    const pH = { "x-alook-artifact-id": "art_roomgame1234", "x-alook-scope": "pub", "x-alook-token-hash": tok };
    const join = (q = "", hdrs = mH) => live.fetch(new Request(`https://internal/room/ws${q}`, { headers: hdrs }));

    // Join 2 players -> immediate (<=4) push, deterministic oldest joinedAt host
    const r1 = await join("?room=arena&name=Alice", pH);
    vi.advanceTimersByTime(10);
    const r2 = await join("?room=arena&name=Bob", mH);
    expect([r1.status, r2.status]).toEqual([101, 101]);
    const [s1, s2] = [...h.sockets.keys()];
    const w1 = JSON.parse(s1.sent[0]), w2 = JSON.parse(s2.sent[0]);
    expect(w1).toMatchObject({ t: "welcome", roomId: "arena", hostId: w1.playerId });
    expect(w2).toMatchObject({ t: "welcome", roomId: "arena", hostId: w1.playerId });
    expect(JSON.parse(s1.sent[1])).toMatchObject({ t: "players", roomId: "arena", hostId: w1.playerId });

    // Immediate 0ms relay for <=4 players + SQLite rooms state persistence
    live.webSocketMessage(s1, JSON.stringify({ t: "send", type: "move", payload: { x: 7 } }));
    expect(JSON.parse(s2.sent.at(-1))).toEqual({
      t: "msg", roomId: "arena", from: w1.playerId, type: "move", payload: { x: 7 },
    });
    live.webSocketMessage(s1, JSON.stringify({ t: "setState", patch: { phase: "play", round: 1 } }));
    expect(JSON.parse(s2.sent.at(-1))).toMatchObject({ t: "state", state: { phase: "play", round: 1 } });

    // Hibernation survival: brand-new DO instance with zero in-memory state reconstructs roster + state
    live = new PageLiveObject(h.ctx, { PAGES_BUCKET: bucket });
    vi.advanceTimersByTime(10);
    const r3 = await join("?room=arena&name=Cara", mH);
    expect(r3.status).toBe(101);
    const s3 = [...h.sockets.keys()].at(-1);
    const w3 = JSON.parse(s3.sent[0]);
    expect(w3).toMatchObject({
      t: "welcome", roomId: "arena", hostId: w1.playerId, state: { phase: "play", round: 1 },
    });
    expect(w3.players.map((p) => p.name)).toEqual(["Alice", "Bob", "Cara"]);

    // Revoke public -> closes public host (4003) and fails over hostId to Bob for remaining members
    const rev = await live.fetch(new Request("https://internal/revoke-public", { method: "POST" }));
    expect(await rev.json()).toEqual({ revoked: 1 });
    expect(s1.closed.code).toBe(4003);
    expect(JSON.parse(s2.sent.at(-1))).toMatchObject({ t: "players", hostId: w2.playerId });

    // Host close/error failover -> Cara becomes host; duplicate webSocketClose emits 0 extra players frames
    live.webSocketClose(s2, 1000, "bye");
    expect(JSON.parse(s3.sent.at(-1))).toMatchObject({ t: "players", hostId: w3.playerId });
    const afterHostLeave = s3.sent.length;
    live.webSocketClose(s2, 1000, "bye-dup");
    expect(s3.sent.length).toBe(afterHostLeave);

    // Strict KV WS channel isolation while room WS works
    const kvRes = await live.fetch(new Request("https://internal/kv/ws", { headers: mH }));
    expect(kvRes.status).toBe(101);
    const kvSock = [...h.sockets.keys()].find((s) => h.sockets.get(s)?.has("kv"));
    live.webSocketMessage(kvSock, JSON.stringify({ t: "send", type: "x", payload: 1 }));
    expect(kvSock.closed.code).toBe(1008);

    // Adaptive 33ms one-shot batching for 5..16 players (coalesces setState bursts, 0 permanent timers)
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(5);
      expect((await join(`?room=arena&name=P${i}`, mH)).status).toBe(101);
    }
    const arenaSocks = [...h.sockets.keys()].filter((s) => h.sockets.get(s)?.has("room:arena"));
    expect(arenaSocks).toHaveLength(5);
    const beforeLen = arenaSocks[1].sent.length;
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "setState", patch: { tick: 1 } }));
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "setState", patch: { tick: 2 } }));
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "send", type: "ping2", payload: 99 }));
    expect(arenaSocks[1].sent.length).toBe(beforeLen);
    vi.advanceTimersByTime(33);
    const batch = arenaSocks[1].sent.slice(beforeLen).map((x) => JSON.parse(x));
    expect(batch).toEqual([
      expect.objectContaining({ t: "state", state: expect.objectContaining({ tick: 2 }) }),
      expect.objectContaining({ t: "msg", type: "ping2", payload: 99 }),
    ]);
    expect(live.roomTimers.size).toBe(0);

    // 5 -> 4 player drop while 33ms batch is pending: flush/cancel prevents stale state overwrite & keeps FIFO order
    const mark = arenaSocks[1].sent.length;
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "send", type: "first", payload: 1 }));
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "setState", patch: { tick: 3 } }));
    live.webSocketClose(arenaSocks[4], 1000, "drop");
    live.webSocketMessage(arenaSocks[0], JSON.stringify({ t: "setState", patch: { tick: 4 } }));
    vi.advanceTimersByTime(50);
    const afterDrop = arenaSocks[1].sent.slice(mark).map((x) => JSON.parse(x));
    expect(afterDrop.filter((m) => m.t === "state").map((m) => m.state.tick)).toEqual([4]);
    expect(afterDrop.some((m) => m.t === "msg" && m.type === "first")).toBe(true);

    // Leaving room empty clears pending 33ms timer (never fires into a later re-join)
    for (let i = 0; i < 5; i += 1) expect((await join(`?room=emptyr&name=E${i}`, mH)).status).toBe(101);
    const erSocks = [...h.sockets.keys()].filter((s) => h.sockets.get(s)?.has("room:emptyr"));
    live.webSocketMessage(erSocks[0], JSON.stringify({ t: "setState", patch: { ghost: 1 } }));
    expect(live.roomTimers.has("emptyr")).toBe(true);
    for (const s of erSocks) live.webSocketClose(s, 1000, "bye");
    expect(live.roomTimers.has("emptyr")).toBe(false);

    // Revoke-public emptying a room also clears its pending 33ms timer
    const pubTimer = setTimeout(() => {}, 1000);
    expect((await join("?room=pubempty&name=Pub", pH)).status).toBe(101);
    live.roomTimers.set("pubempty", { timer: pubTimer, state: "{}", msgs: [] });
    expect((await live.fetch(new Request("https://internal/revoke-public", { method: "POST" }))).status).toBe(200);
    expect(live.roomTimers.has("pubempty")).toBe(false);

    // Per-connection rate limit (30 msg/s)
    const rateSock = arenaSocks[1];
    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 31; i += 1) {
      live.webSocketMessage(rateSock, JSON.stringify({ t: "send", type: "spam", payload: i }));
    }
    expect(JSON.parse(rateSock.sent.at(-1))).toEqual({ t: "error", code: "RATE_LIMITED" });

    // Oversized send (>4 KiB -> 1009), oversized state (>32 KiB -> 1009), malformed/unknown (-> 1008)
    const [bad1, bad2, bad3] = arenaSocks.slice(1, 4);
    expect((await join("?room=arena&name=Bad4", mH)).status).toBe(101);
    const bad4 = [...h.sockets.keys()].find(
      (s) => h.sockets.get(s)?.has("room:arena") && s.deserializeAttachment?.()?.name === "Bad4",
    );
    vi.advanceTimersByTime(1000);
    live.webSocketMessage(bad1, JSON.stringify({ t: "send", type: "big", payload: "a".repeat(4200) }));
    live.webSocketMessage(bad2, JSON.stringify({ t: "setState", patch: { huge: "b".repeat(33_000) } }));
    live.webSocketMessage(bad3, "not-json");
    live.webSocketMessage(bad4, JSON.stringify({ t: "unknown" }));
    expect([bad1.closed.code, bad2.closed.code, bad3.closed.code, bad4.closed.code]).toEqual([1009, 1009, 1008, 1008]);

    // Anchored maxPlayers cap + non-shrinkable by later joiners + 8-room limit + capacity does not charge quota
    expect((await join("?room=../bad", mH)).status).toBe(400);
    expect((await join("?room=duel&maxPlayers=2", mH)).status).toBe(101);
    expect((await join("?room=duel&maxPlayers=16", mH)).status).toBe(101);
    const wsQuotaBefore = h.db.prepare("SELECT n FROM quota WHERE k = 'member:ws'").get()?.n ?? 0;
    const duelFull = await join("?room=duel", mH);
    expect([duelFull.status, duelFull.headers.get("x-alook-live-code")]).toEqual([101, "room_full"]);
    expect(duelFull.webSocket.closed).toEqual({ code: 4005, reason: "Room is full" });
    expect(JSON.parse(duelFull.webSocket.peer.sent[0])).toEqual({
      t: "error", code: "ROOM_FULL", message: "Room is full",
    });
    expect(h.db.prepare("SELECT n FROM quota WHERE k = 'member:ws'").get()?.n ?? 0).toBe(wsQuotaBefore);
    // Later joiner passing maxPlayers=2 cannot shrink an existing 8-player room cap (room-lockout griefing DoS)
    expect((await join("?room=party&maxPlayers=8", mH)).status).toBe(101);
    expect((await join("?room=party&maxPlayers=2", mH)).status).toBe(101);
    expect((await join("?room=party", mH)).status).toBe(101);
    for (let i = 0; i < 5; i += 1) expect((await join(`?room=r${i}`, mH)).status).toBe(101);
    const roomLim = await join("?room=r_overflow", mH);
    expect([roomLim.status, roomLim.headers.get("x-alook-live-code")]).toEqual([101, "room_limit"]);
    expect(roomLim.webSocket.closed).toEqual({ code: 4006, reason: "Active room limit (8)" });
    expect(JSON.parse(roomLim.webSocket.peer.sent[0])).toEqual({
      t: "error", code: "ROOM_LIMIT", message: "Active room limit (8)",
    });

    // P1-1: setState enforces daily write quota without dropping socket or blocking cheap in-memory room.send
    const day = new Date().toISOString().slice(0, 10);
    h.db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, 'member:writes', 2000)").run(day);
    const duelSocks = [...h.sockets.keys()].filter((s) => h.sockets.get(s)?.has("room:duel"));
    const stateRowsBefore = h.db.prepare("SELECT state FROM rooms WHERE room_id = 'duel'").get();
    live.webSocketMessage(duelSocks[0], JSON.stringify({ t: "setState", patch: { blocked: true } }));
    expect(JSON.parse(duelSocks[0].sent.at(-1))).toEqual({
      t: "error", code: "QUOTA_EXCEEDED", message: "Daily write quota exceeded",
      opensAt: expect.any(String), retryAfterSec: expect.any(Number),
    });
    expect(duelSocks[0].closed).toBeNull();
    expect(h.db.prepare("SELECT state FROM rooms WHERE room_id = 'duel'").get()).toEqual(stateRowsBefore);
    live.webSocketMessage(duelSocks[0], JSON.stringify({ t: "send", type: "still_alive", payload: 1 }));
    expect(JSON.parse(duelSocks[1].sent.at(-1))).toMatchObject({ t: "msg", type: "still_alive", payload: 1 });

    // Purge closes all sockets (4004) and wipes rooms + scores tables
    expect((await live.fetch(new Request("https://internal/purge", { method: "POST" }))).status).toBe(200);
    expect(arenaSocks[0].closed.code).toBe(4004);
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(0);
  });

  it("emits 0-PII page_host.live_kv telemetry on pre-DO rejects and DO sub-codes and strips headers", async () => {
    const bucket = createMemoryR2(), wae = [], token = "T".repeat(43);
    const tokHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const env = createLiveEnv(bucket, {
      ANALYTICS: { writeDataPoint: (pt) => wae.push(pt) },
      ALOOK_WEB: {
        fetch: async () => Response.json({ artifactId: "art_telpage1234", title: "Tel", publicTokenHash: tokHash }),
      },
    });
    const aid = "art_telpage1234", origin = "https://art-telpage1234.alook.page";
    const apiBase = "https://page.alook.ai/alook";
    const run = (r, e = env) => handleStaticPageHostRequest(r, e);
    const req = (p, init, e = env) => run(new Request(`${origin}${p}`, init), e);
    const liveZip = makeZip([{ name: "index.html", data: "<script>alook.kv.get('x')</script>" }]);
    await run(new Request(`${apiBase}/import/${aid}`, { method: "POST", headers: AUTH, body: liveZip }));
    await run(new Request(`https://alook.page/${token}`));
    const memRes = await run(postJson(`${apiBase}/direct-open/${aid}`, { subject: "u_1" }, AUTH));
    const mem = await memRes.json();
    const pubUrl = `https://alook.page/api/public/pages/${token}/viewer-token`;
    const pub = await (await run(new Request(pubUrl, { method: "POST" }))).json();
    const mHdr = { authorization: `Bearer ${mem.liveTicket}`, origin };
    const pHdr = { authorization: `Bearer ${pub.liveTicket}`, origin };
    const expEv = (surface, errorCode) => ({ surface, target: "live", outcome: "error", errorCode });
    const lastLiveEvent = () => {
      const pt = [...wae].reverse().find((p) => p.blobs[1] === "page_host.live_kv");
      return { surface: pt?.blobs[6], target: pt?.blobs[7], outcome: pt?.blobs[8], errorCode: pt?.blobs[9] };
    };

    // 1. Pre-DO early rejections
    const badOrigin = { method: "POST", headers: { ...mHdr, origin: "https://evil.test" }, body: "{}" };
    expect((await req("/_alook/live/kv", badOrigin)).status).toBe(403);
    expect(lastLiveEvent()).toEqual(expEv("pre_auth", "forbidden_origin"));

    const badTicket = { headers: { origin, authorization: "Bearer bad.ticket" } };
    expect((await req("/_alook/live/kv", badTicket)).status).toBe(401);
    expect(lastLiveEvent()).toEqual(expEv("pre_auth", "invalid_ticket"));

    expect((await req("/_alook/live/kv", { method: "POST", headers: mHdr })).status).toBe(400);
    expect(lastLiveEvent()).toEqual(expEv("member", "invalid_body"));

    const hugeBody = { method: "POST", headers: mHdr, body: "x".repeat(20_000) };
    expect((await req("/_alook/live/kv", hugeBody)).status).toBe(413);
    expect(lastLiveEvent()).toEqual(expEv("member", "payload_too_large"));

    expect((await req("/_alook/live/kv", { headers: mHdr }, { ...env, PAGE_LIVE: undefined })).status).toBe(503);
    expect(lastLiveEvent()).toEqual(expEv("member", "live_unavailable"));

    // 2. Granular DO error & quota sub-codes + header stripping
    const postKv = (body, hdrs = mHdr) =>
      req("/_alook/live/kv", { method: "POST", headers: hdrs, body: JSON.stringify(body) });
    await postKv({ op: "set", key: "str", value: "abc" });
    const notNum = await postKv({ op: "inc", key: "str", delta: 1 });
    expect([notNum.status, notNum.headers.get("x-alook-live-code")]).toEqual([400, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "not_numeric"));

    const tooLarge = await postKv({ op: "set", key: "big", value: "x".repeat(4200) });
    expect([tooLarge.status, tooLarge.headers.get("x-alook-live-code")]).toEqual([413, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "value_too_large"));

    const inst = env.PAGE_LIVE.instances.get(aid);
    const ins = inst.harness.db.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, 1)");
    for (let i = 0; i < 65; i += 1) ins.run(`b_${i}`, JSON.stringify("x".repeat(4000)));
    const totalLim = await postKv({ op: "set", key: "over", value: "y".repeat(3000) });
    expect([totalLim.status, totalLim.headers.get("x-alook-live-code")]).toEqual([413, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "kv_total_limit"));

    inst.harness.db.exec("DELETE FROM kv");
    for (let i = 0; i < 500; i += 1) ins.run(`k_${i}`, "1");
    const kvLim = await postKv({ op: "set", key: "k_500", value: 1 });
    expect([kvLim.status, kvLim.headers.get("x-alook-live-code")]).toEqual([409, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "kv_limit"));

    const extras = Array.from({ length: 200 }, () => new MockSocket());
    for (const s of extras) inst.harness.sockets.set(s, new Set(["kv", "member"]));
    const wsUp = { headers: { origin, upgrade: "websocket" } };
    const obsLim = await req(`/_alook/live/kv/ws?ticket=${mem.liveTicket}`, wsUp);
    expect([obsLim.status, obsLim.headers.get("x-alook-live-code")]).toEqual([429, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "kv_observer_limit"));
    for (const s of extras) inst.harness.sockets.delete(s);

    const day = new Date().toISOString().slice(0, 10);
    inst.harness.db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, 'pub:writes', 200)").run(day);
    const qHttp = await postKv({ op: "set", key: "k_0", value: 1 }, pHdr);
    expect([qHttp.status, qHttp.headers.get("x-alook-live-code")]).toEqual([429, null]);
    expect(lastLiveEvent()).toEqual(expEv("pub", "quota_exceeded"));

    inst.harness.db.prepare("INSERT OR REPLACE INTO quota (day, k, n) VALUES (?, 'pub:ws', 2000)").run(day);
    const qWs = await req(`/_alook/live/kv/ws?ticket=${pub.liveTicket}`, wsUp);
    expect([qWs.status, qWs.headers.get("x-alook-live-code")]).toEqual([101, null]);
    expect(lastLiveEvent()).toEqual(expEv("pub", "quota_exceeded"));

    // 3. Pre-DO not_live / public_revoked & DO purged
    await run(new Request(`${apiBase}/invalidate/${aid}`, { method: "POST", headers: AUTH }));
    expect((await req("/_alook/live/kv", { headers: pHdr })).status).toBe(403);
    expect(lastLiveEvent()).toEqual(expEv("pub", "public_revoked"));

    const realDo = env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(aid));
    const raceEnv = {
      ...env,
      PAGE_LIVE: {
        idFromName: (n) => env.PAGE_LIVE.idFromName(n),
        get: () => ({
          async fetch(doReq) {
            const doHdrs = Object.fromEntries(doReq.headers);
            const slow = deferredPost(doReq.url, { op: "set", key: "k_0", value: 2 }, doHdrs);
            const pending = realDo.fetch(slow.req);
            await Promise.resolve();
            await run(new Request(`${apiBase}/resources/${aid}`, { method: "DELETE", headers: AUTH }));
            slow.release();
            return pending;
          },
        }),
      },
    };
    const purgedRes = await req(
      "/_alook/live/kv",
      { method: "POST", headers: mHdr, body: JSON.stringify({ op: "set", key: "k_0", value: 2 }) },
      raceEnv,
    );
    expect([purgedRes.status, purgedRes.headers.get("x-alook-live-code")]).toEqual([403, null]);
    expect(lastLiveEvent()).toEqual(expEv("member", "purged"));

    expect((await req("/_alook/live/kv", { headers: mHdr })).status).toBe(403);
    expect(lastLiveEvent()).toEqual(expEv("member", "not_live"));
  });

  it("supports scores MAX upsert, 500 cap, member HMAC + public vid, game type & SDK room/scores", async () => {
    const bucket = createMemoryR2(), wae = [], token = "G".repeat(43);
    const tokHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const env = createLiveEnv(bucket, {
      ANALYTICS: { writeDataPoint: (pt) => wae.push(pt) },
      ALOOK_WEB: {
        fetch: async () => Response.json({
          artifactId: "art_gameapp1234", title: "Space Duel", type: "game", publicTokenHash: tokHash,
        }),
      },
    });
    const aid = "art_gameapp1234", origin = "https://art-gameapp1234.alook.page";
    const gameZip = makeZip([
      { name: ".artifact.json", data: JSON.stringify({ type: "game", title: "Space Duel" }) },
      { name: "index.html", data: "<script>alook.room.join();alook.scores.submit(10);</script>" },
    ]);
    const run = (r) => handleStaticPageHostRequest(r, env);
    const api = (p, init) => run(new Request(`https://page.alook.ai${p}`, init));
    const apiPost = (p, body) => run(postJson(`https://page.alook.ai${p}`, body, AUTH));
    const req = (p, init) => run(new Request(`${origin}${p}`, init));

    const imp = await (await api(`/alook/import/${aid}`, {
      method: "POST", headers: { ...AUTH, "x-alook-type": "game" }, body: gameZip,
    })).json();
    expect(imp).toMatchObject({ artifactId: aid, type: "game", title: "Space Duel", live: true });

    const mem1 = await (await apiPost(`/alook/direct-open/${aid}`, { subject: "u_alice_secret" })).json();
    expect(mem1).toMatchObject({ type: "game", isLive: true });
    const pub = await (await run(
      new Request(`https://alook.page/api/public/pages/${token}/viewer-token`, { method: "POST" }),
    )).json();
    const mHdr = { authorization: `Bearer ${mem1.liveTicket}`, origin, "content-type": "application/json" };
    const pHdr = {
      authorization: `Bearer ${pub.liveTicket}`, origin,
      "content-type": "application/json", "x-alook-vid": "vid_public_reload_123",
    };

    // Atomic MAX(score) upsert for member (zero raw userId stored) and reload-persistent public vid
    const s1 = await (await req("/_alook/live/scores", {
      method: "POST", headers: mHdr, body: JSON.stringify({ score: 100, name: "Alice", meta: { lvl: 3 } }),
    })).json();
    expect(s1).toMatchObject({ board: "default", name: "Alice", score: 100, meta: { lvl: 3 }, improved: true });
    // Tying high score keeps original updatedAt (tie-break order preserved)
    const sTie = await (await req("/_alook/live/scores", {
      method: "POST", headers: mHdr, body: JSON.stringify({ score: 100, name: "Alice", meta: { lvl: 3 } }),
    })).json();
    expect(sTie).toMatchObject({ name: "Alice", score: 100, improved: false, updatedAt: s1.updatedAt });
    expect(await (await req("/_alook/live/scores", {
      method: "POST", headers: mHdr, body: JSON.stringify({ score: 50, name: "Low", meta: { lvl: 1 } }),
    })).json()).toMatchObject({ name: "Alice", score: 100, meta: { lvl: 3 }, improved: false });
    expect(await (await req("/_alook/live/scores", {
      method: "POST", headers: pHdr, body: JSON.stringify({ score: 80, name: "Guest" }),
    })).json()).toMatchObject({ name: "Guest", score: 80, improved: true });
    expect(await (await req("/_alook/live/scores", {
      method: "POST", headers: pHdr, body: JSON.stringify({ score: 150, name: "GuestPro" }),
    })).json()).toMatchObject({ name: "GuestPro", score: 150, improved: true });

    const top = await (await req("/_alook/live/scores?limit=5", { headers: { ...mHdr } })).json();
    expect(top.entries.map((e) => [e.name, e.score])).toEqual([["GuestPro", 150], ["Alice", 100]]);
    // Verify Hide My Bots / zero PII: raw subject never stored in SQLite
    const db = env.PAGE_LIVE.instances.get(aid).harness.db;
    const keys = db.prepare("SELECT player_key FROM scores").all().map((r) => r.player_key);
    expect(keys.every((k) => !k.includes("u_alice_secret") && !k.includes("vid_public_reload_123"))).toBe(true);

    // Public score POST with missing or invalid x-alook-vid falls back to random key (live-routes.mjs:150)
    const pNoVid = { authorization: `Bearer ${pub.liveTicket}`, origin, "content-type": "application/json" };
    expect((await req("/_alook/live/scores", {
      method: "POST", headers: pNoVid, body: JSON.stringify({ board: "fb", score: 11, name: "Anon1" }),
    })).status).toBe(200);
    expect((await req("/_alook/live/scores", {
      method: "POST", headers: { ...pNoVid, "x-alook-vid": "bad!" },
      body: JSON.stringify({ board: "fb", score: 12, name: "Anon2" }),
    })).status).toBe(200);
    expect((await (await req("/_alook/live/scores?board=fb", { headers: mHdr })).json()).entries).toHaveLength(2);
    db.exec("DELETE FROM scores WHERE board = 'fb'");

    // Bounds validation & P1-2 per-board cap (<=100 rows/board, <=5 boards, min-score eviction)
    const postScore = (headers, payload) => req("/_alook/live/scores", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    expect([
      (await postScore(mHdr, { score: "NaN" })).status,
      (await postScore(mHdr, { score: 1, name: "x".repeat(33) })).status,
      (await postScore(mHdr, { score: 1, meta: "x".repeat(260) })).status,
      (await req("/_alook/live/scores?board=__proto__", { headers: mHdr })).status,
    ]).toEqual([400, 400, 413, 400]);
    const ins = db.prepare(
      "INSERT INTO scores (board, player_key, name, score, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    // Fill "default" to exactly 100 rows (scores 10..107, existing GuestPro=150 & Alice=100)
    for (let i = 0; i < 98; i += 1) ins.run("default", `pk_${i}`, `P${i}`, 10 + i, 1000 + i);
    // Lower/equal spam score does NOT evict real entries and returns improved: false
    const spamLow = await (await postScore(
      { ...pHdr, "x-alook-vid": "spam_vid_low_0001" }, { score: 10, name: "Spam", meta: { s: 1 } },
    )).json();
    expect(spamLow).toMatchObject({ board: "default", name: "Spam", score: 10, meta: { s: 1 }, improved: false });
    expect(db.prepare("SELECT COUNT(*) AS c FROM scores WHERE board = 'default'").get().c).toBe(100);
    expect(db.prepare("SELECT 1 FROM scores WHERE player_key = 'pk_0'").get()).toBeTruthy();
    // Strictly higher score evicts the lowest entry (pk_0 with score 10) atomically, keeping 100 rows
    const highWin = await (await postScore(
      { ...pHdr, "x-alook-vid": "champ_vid_hi_0002" }, { score: 250, name: "Champ" },
    )).json();
    expect(highWin).toMatchObject({ board: "default", name: "Champ", score: 250, improved: true });
    expect(db.prepare("SELECT COUNT(*) AS c FROM scores WHERE board = 'default'").get().c).toBe(100);
    expect(db.prepare("SELECT 1 FROM scores WHERE player_key = 'pk_0'").get()).toBeUndefined();
    // Existing player on full 100-row "default" board still updates personal best
    expect((await postScore(mHdr, { score: 200, name: "Alice" })).status).toBe(200);
    // 4 custom boards + reserved "default" slot: 4 custom succeed (200), 5th fails (409), "default" at 0 rows succeeds
    db.exec("DELETE FROM scores");
    for (const b of ["c1", "c2", "c3", "c4"]) {
      expect((await postScore(mHdr, { board: b, score: 1 })).status).toBe(200);
    }
    const fifthCustom = await postScore(mHdr, { board: "c5_overflow", score: 999 });
    expect(fifthCustom.status).toBe(409);
    expect(await fifthCustom.json()).toMatchObject({ code: "SCORE_LIMIT" });
    expect((await postScore(mHdr, { score: 50, name: "FirstDefault" })).status).toBe(200);

    // Staged import + manifest commit preserves type: "game"
    const stagedGame = await (await api(`/alook/import/${aid}`, {
      method: "POST", headers: { ...AUTH, "x-alook-type": "game", "x-alook-stage": "1" }, body: gameZip,
    })).json();
    expect(stagedGame).toMatchObject({ type: "game", live: true });
    const committedGame = await (await api(`/alook/resources/${aid}/manifest`, {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        ver: stagedGame.ver, title: "Space Duel v2", fileCount: stagedGame.fileCount, type: "game",
      }),
    })).json();
    expect(committedGame).toMatchObject({ type: "game", title: "Space Duel v2", live: true });

    // Room WS route & WAE telemetry (page_host.live_room + page_host.live_scores; ROOM_FULL != quota_hit)
    const rWs = await req(`/_alook/live/room/ws?ticket=${mem1.liveTicket}&room=g1&name=Alice&maxPlayers=1`, {
      headers: { origin, upgrade: "websocket" },
    });
    expect(rWs.status).toBe(101);
    const rFull = await req(`/_alook/live/room/ws?ticket=${mem1.liveTicket}&room=g1&name=Bob`, {
      headers: { origin, upgrade: "websocket" },
    });
    expect([rFull.status, rFull.headers.get("x-alook-live-code"), rFull.webSocket.closed.code])
      .toEqual([101, null, 4005]);
    expect(wae.map((p) => p.blobs[1])).toEqual(
      expect.arrayContaining(["page_host.live_room", "page_host.live_scores"]),
    );
    expect(wae.some((p) => p.blobs[1] === "page_host.quota_hit")).toBe(false);

    // P1-3: Public shell scopes vid per token ('alook_vid:' + token), reuses on reload, < 16 KiB
    const runShellVid = async (tok, store, uuid) => {
      const html = await renderPublicSharePageResponse({
        token: tok, title: "Space Duel", contentOrigin: origin,
        directUrl: `${origin}/_pub/v1/sig/index.html`, isLive: true, liveTicket: "t_pub",
      }).text();
      expect(Buffer.byteLength(html, "utf8")).toBeLessThan(16_384);
      const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
      const posted = [], listeners = [], noop = () => {}, fw = { postMessage: (m) => posted.push(m) };
      const els = {
        "alook-public-frame": { contentWindow: fw, dataset: {}, addEventListener: noop, removeAttribute: noop },
        "alook-public-loading": { classList: { add: noop, remove: noop } },
        "alook-public-error": { hidden: true }, "alook-public-retry": { addEventListener: noop },
      };
      vm.runInNewContext(script, {
        Error, Math, Date, encodeURIComponent, setTimeout: () => 1, clearTimeout: noop,
        ...(uuid ? { crypto: { randomUUID: () => uuid } } : {}),
        localStorage: store,
        document: { getElementById: (id) => els[id] ?? null },
        window: { addEventListener: (_t, fn) => listeners.push(fn) },
      });
      const initMsg = { channel: "alook-page-v1", id: "i1", method: "init" };
      listeners.forEach((fn) => fn({ source: fw, origin, data: initMsg }));
      return posted[0].result.vid;
    };
    const memStore = new Map();
    const ls = { getItem: (k) => memStore.get(k) ?? null, setItem: (k, v) => memStore.set(k, v) };
    const vid1 = await runShellVid(token, ls, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(vid1).toBe("aaaaaaaabbbbccccddddeeeeeeeeeeee");
    expect(await runShellVid(token, ls)).toBe(vid1);
    const otherToken = "H".repeat(43);
    const vidOther = await runShellVid(otherToken, ls, "ffffffff-1111-2222-3333-444444444444");
    expect(vidOther).toBe("ffffffff111122223333444444444444");
    expect(vidOther).not.toBe(vid1);
    expect(memStore.has("alook_vid")).toBe(false);
    memStore.set(`alook_vid:${token}`, "bad<vid>");
    const vidReplaced = await runShellVid(token, ls);
    expect(vidReplaced).toMatch(/^[A-Za-z0-9_-]{12,64}$/);
    expect(memStore.get(`alook_vid:${token}`)).toBe(vidReplaced);
    const blockedLs = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    expect(await runShellVid(token, blockedLs)).toMatch(/^[A-Za-z0-9_-]{12,64}$/);

    // SDK room + scores behavior (strips vid from ready(), forwards vid, handles 4005/4006 without retry)
    const sdkSrc = await (await run(new Request(`${origin}/_alook/sdk.js`))).text();
    let onMsg, ticketSeq = 0, nextClose = { code: 1006, reason: "" }, deferTicket = null;
    const seenHeaders = [], sdkSockets = [], roomEvents = [];
    const win = {
      location: { protocol: "https:", host: "art-gameapp1234.alook.page" },
      parent: {
        postMessage(m) {
          const reply = () => {
            const t = m.method === "live.ticket" ? `t_sdk_${++ticketSeq}` : "t_sdk_0";
            const r = { isLive: true, liveTicket: t, vid: "vid_sdk_999999" };
            onMsg({ source: win.parent, data: { channel: "alook-page-v1", id: m.id, ok: true, result: r } });
          };
          if (deferTicket && m.method === "live.ticket") deferTicket = reply;
          else reply();
        },
      },
      addEventListener: (_t, fn) => { onMsg = fn; },
    };
    class RoomFakeWs extends MockSocket {
      constructor(url) {
        super();
        this.url = url;
        sdkSockets.push(this);
        queueMicrotask(() => {
          if (nextClose) {
            const nc = nextClose;
            nextClose = null;
            if (nc.frame) this.emit("message", { data: JSON.stringify(nc.frame) });
            this.emit("close", { code: nc.code, reason: nc.reason });
            return;
          }
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              t: "welcome", roomId: "r1", playerId: "p_1", hostId: "p_1", players: [], state: { s: 1 },
            }),
          });
        });
      }
    }
    vm.runInNewContext(sdkSrc, {
      window: win, Map, Set, Promise, Error, Object, String, Boolean, Math, JSON, encodeURIComponent,
      WebSocket: RoomFakeWs,
      setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a),
      setInterval: (...a) => globalThis.setInterval(...a), clearInterval: (...a) => globalThis.clearInterval(...a),
      fetch: async (_url, init) => {
        seenHeaders.push({ headers: init?.headers, body: init?.body });
        return {
          ok: true, status: 200,
          json: async () => (init?.method === "POST"
            ? { board: "b1", name: "A", score: 42, improved: true }
            : { board: "b1", entries: [{ name: "A", score: 42 }] }),
        };
      },
    });
    const readyInfo = await win.alook.ready();
    expect(readyInfo).toMatchObject({ isLive: true });
    expect(readyInfo).not.toHaveProperty("vid");
    const unsub = win.alook.room.onEvent((e) => roomEvents.push(e));
    // First WS fails with 1006 (expired ticket) -> refreshes via live.ticket once and resolves!
    const joined = await win.alook.room.join({ room: "r1", name: "A", maxPlayers: 4 });
    expect(joined).toMatchObject({ roomId: "r1", playerId: "p_1", state: { s: 1 } });
    expect(sdkSockets).toHaveLength(2);
    expect(sdkSockets[1].url).toContain("ticket=t_sdk_1&room=r1&name=A&maxPlayers=4");
    expect(win.alook.room.send("move", { x: 1 })).toBe(true);
    expect(win.alook.room.setState({ s: 2 })).toBe(true);
    sdkSockets[1].emit("message", {
      data: JSON.stringify({ t: "msg", roomId: "r1", from: "p_2", type: "move", payload: { x: 2 } }),
    });
    expect(roomEvents.at(-1)).toEqual({ type: "msg", roomId: "r1", from: "p_2", event: "move", payload: { x: 2 } });
    // Permanent disconnect (4003) emits { type: "closed", code, reason }
    sdkSockets[1].emit("close", { code: 4003, reason: "Public sharing revoked" });
    expect(roomEvents.at(-1)).toEqual({ type: "closed", code: 4003, reason: "Public sharing revoked" });
    // P2-1: ROOM_FULL (4005), ROOM_LIMIT (4006), & QUOTA_EXCEEDED (4002) reject cleanly with 0 ticket retries
    const ticketsBeforeCap = ticketSeq;
    nextClose = {
      code: 4005, reason: "Room is full", frame: { t: "error", code: "ROOM_FULL", message: "Room is full" },
    };
    await expect(win.alook.room.join({ room: "full" })).rejects.toMatchObject({
      code: "ROOM_FULL", message: "Room is full",
    });
    nextClose = { code: 4006, reason: "Active room limit (8)" };
    await expect(win.alook.room.join({ room: "over" })).rejects.toMatchObject({
      code: "ROOM_LIMIT", message: "Active room limit (8)",
    });
    nextClose = {
      code: 4002, reason: "2027-01-02T00:00:00.000Z",
      frame: { t: "quota", code: "QUOTA_EXCEEDED", opensAt: "2027-01-02T00:00:00.000Z", retryAfterSec: 42 },
    };
    await expect(win.alook.room.join({ room: "quota" })).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED", opensAt: "2027-01-02T00:00:00.000Z", retryAfterSec: 42,
    });
    expect(ticketSeq).toBe(ticketsBeforeCap);
    // Concurrent join() + leave() while ticket is pending opens 0 new sockets
    deferTicket = true;
    const beforeSockCount = sdkSockets.length;
    const cancelledJoin = win.alook.room.join({ room: "r2" });
    win.alook.room.leave();
    if (typeof deferTicket === "function") deferTicket();
    await expect(cancelledJoin).rejects.toMatchObject({ code: "ROOM_CANCELLED" });
    expect(sdkSockets).toHaveLength(beforeSockCount);
    unsub();
    expect(await win.alook.scores.submit(42, { board: "b1", name: "A", meta: { k: 1 }, score: 999 }))
      .toMatchObject({ score: 42, improved: true });
    expect(seenHeaders[0].headers["x-alook-vid"]).toBe("vid_sdk_999999");
    expect(JSON.parse(seenHeaders[0].body).score).toBe(42);
    expect(await win.alook.scores.top({ board: "b1", limit: 5 })).toEqual([{ name: "A", score: 42 }]);
  });

  it("caches live auth at edge + DO, supports deferred sdk, and re-fences on revoke/purge", async () => {
    const bucket = createMemoryR2(), token = "C".repeat(43);
    const tokHash = createHash("sha256").update(token).digest("hex").slice(0, 24);
    const aid = "art_livecache1234", origin = "https://art-livecache1234.alook.page";
    const env = createLiveEnv(bucket, {
      ALOOK_WEB: {
        fetch: async () => Response.json({ artifactId: aid, title: "Dino", type: "game", publicTokenHash: tokHash }),
      },
    });
    const cacheStore = new Map();
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match(key) {
          const e = cacheStore.get(key);
          return e ? new Response(e.body.slice(0), { status: e.status, headers: new Headers(e.headers) }) : undefined;
        },
        async put(key, res) {
          cacheStore.set(key, { status: res.status, headers: new Headers(res.headers), body: await res.arrayBuffer() });
        },
        async delete(key) { return cacheStore.delete(key); },
      },
    };
    const origGet = bucket.get.bind(bucket);
    const r2AuthGets = [];
    bucket.get = async (key) => {
      if (key.endsWith("manifest.json") || key.endsWith("public.json")) r2AuthGets.push(key);
      return origGet(key);
    };
    try {
      const zip = makeZip([
        { name: ".artifact.json", data: JSON.stringify({ type: "game", title: "Dino" }) },
        {
          name: "index.html",
          data: '<script src="/_alook/sdk.js" defer></script><script>alook.scores.top();</script>',
        },
      ]);
      const imp = await (await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${aid}`, { method: "POST", headers: AUTH, body: zip }),
        env,
      )).json();
      expect(imp.live).toBe(true);
      await handleStaticPageHostRequest(
        postJson(`https://page.alook.ai/alook/public-share/${aid}`, { tokenHash: tokHash, title: "Dino" }, AUTH),
        env,
      );
      const mem = await (await handleStaticPageHostRequest(
        postJson(`https://page.alook.ai/alook/direct-open/${aid}`, { subject: "u_dino" }, AUTH),
        env,
      )).json();
      const pub = await (await handleStaticPageHostRequest(
        new Request(`https://alook.page/api/public/pages/${token}/viewer-token`, { method: "POST" }),
        env,
      )).json();
      const mHdr = { authorization: `Bearer ${mem.liveTicket}`, origin, "content-type": "application/json" };
      const pHdr = { authorization: `Bearer ${pub.liveTicket}`, origin, "content-type": "application/json" };
      const waitTasks = [];
      const ctx = { waitUntil: (p) => { waitTasks.push(p); } };
      const req = (path, init) => handleStaticPageHostRequest(new Request(`${origin}${path}`, init), env, ctx);

      // 1st member + 1st public calls warm edge + DO live-auth caches; next 4 calls perform 0 extra R2 reads
      r2AuthGets.length = 0;
      expect((await req("/_alook/live/scores", {
        method: "POST", headers: mHdr, body: JSON.stringify({ score: 120, name: "Gus" }),
      })).status).toBe(200);
      expect((await req("/_alook/live/scores?limit=5", { headers: pHdr })).status).toBe(200);
      await Promise.all(waitTasks);
      const afterWarm = r2AuthGets.length;
      expect(afterWarm).toBe(4);

      expect((await req("/_alook/live/scores?limit=5", { headers: mHdr })).status).toBe(200);
      expect((await req("/_alook/live/scores?limit=5", { headers: pHdr })).status).toBe(200);
      expect((await req("/_alook/live/kv", { headers: mHdr })).status).toBe(200);
      expect((await req("/_alook/live/kv", { headers: pHdr })).status).toBe(200);
      expect(r2AuthGets.length).toBe(afterWarm);

      // Revoking public share immediately invalidates BOTH edge & DO pub caches (403) while member stays cached
      expect((await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/invalidate/${aid}`, { method: "POST", headers: AUTH }),
        env,
      )).status).toBe(200);
      expect((await req("/_alook/live/scores?limit=5", { headers: pHdr })).status).toBe(403);
      expect((await req("/_alook/live/scores?limit=5", { headers: mHdr })).status).toBe(200);

      // Deleting page immediately invalidates BOTH edge & DO member caches (403)
      expect((await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/resources/${aid}`, { method: "DELETE", headers: AUTH }),
        env,
      )).status).toBe(200);
      expect((await req("/_alook/live/scores?limit=5", { headers: mHdr })).status).toBe(403);

      // Cover live-routes without ctx.waitUntil (else await putTask) & rejecting cache.put + DO liveAuthCache LRU (>16)
      const aid2 = "art_livecacheevict2";
      const origin2 = "https://art-livecacheevict2.alook.page";
      await handleStaticPageHostRequest(
        new Request(`https://page.alook.ai/alook/import/${aid2}`, { method: "POST", headers: AUTH, body: zip }),
        env,
      );
      const mem2 = await (await handleStaticPageHostRequest(
        postJson(`https://page.alook.ai/alook/direct-open/${aid2}`, { subject: "u_evict" }, AUTH),
        env,
      )).json();
      const origPut = globalThis.caches.default.put;
      globalThis.caches.default.put = async () => { throw new Error("edge put fail"); };
      expect((await handleStaticPageHostRequest(
        new Request(`${origin2}/_alook/live/scores?limit=5`, {
          headers: { authorization: `Bearer ${mem2.liveTicket}`, origin: origin2 },
        }),
        env,
      )).status).toBe(200);
      globalThis.caches.default.put = origPut;

      const doStub = env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(aid2));
      for (let i = 0; i < 18; i += 1) {
        const fakeAid = `art_evict${String(i).padStart(7, "0")}`;
        await bucket.put(`pages/${fakeAid}/manifest.json`, JSON.stringify({ artifactId: fakeAid, live: true }));
        const r = await doStub.fetch(new Request("https://page-live.internal/kv", {
          headers: {
            "x-alook-artifact-id": fakeAid,
            "x-alook-live-scope": "member",
            "x-alook-viewer-id": "v_evict_tester_01",
          },
        }));
        expect(r.status).toBe(200);
      }
    } finally {
      globalThis.caches = origCaches;
    }
  });
});
