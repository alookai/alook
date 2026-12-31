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
    for (const s of ["window.alook.kv.get('a')", "alook . kv . inc('n')", "alook?.kv.set('k',1)"]) {
      expect(detectLiveSdkUsage(new Map([["index.html", enc(s)]]))).toBe(true);
    }
    for (const s of ["alook.state.get()", "myalook.kv.get()", "alook.kvstore", "alook.room.join()"]) {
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
    expect([qWs.status, qWs.headers.get("x-alook-quota-hit"), qWs.webSocket.closed.code]).toEqual([101, "1", 4002]);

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
    expect([qWs.status, qWs.headers.get("x-alook-quota-hit"), qWs.webSocket.closed.code]).toEqual([101, null, 4002]);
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
});
