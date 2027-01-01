import { Buffer } from "node:buffer";
import { errJson, isLiveAuthorizedInR2, readBodyJson, safeClose, safeSend } from "./host-utils.mjs";

const LIM = { keys: 500, val: 4096, total: 256 * 1024, obs: 200, delta: 1e12 };
const QUOTA = { "pub:writes": 200, "member:writes": 2_000, "pub:ws": 2_000, "member:ws": 10_000 };
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isKey = (k) => typeof k === "string" && /^[A-Za-z0-9_.:/-]{1,64}$/.test(k) && !BAD_KEYS.has(k);
const byteLen = (v) => Buffer.byteLength(v, "utf8");
const safeParse = (t) => { try { return JSON.parse(t); } catch { return null; } };
const stripProto = (k, v) => (BAD_KEYS.has(k) ? undefined : v);
const quotaResp = (q) => Response.json(
  { error: "Daily live quota exceeded", code: "QUOTA_EXCEEDED", opensAt: q.opensAt, retryAfterSec: q.retryAfterSec },
  { status: 429, headers: { "retry-after": String(q.retryAfterSec), "x-alook-live-code": "quota_exceeded" } },
);

export class PageLiveObject {
  constructor(ctx, env) {
    Object.assign(this, { ctx, env, schemaReady: false, purgeEpoch: 0, pubEpoch: 0, departed: new WeakSet() });
    if (typeof WebSocketRequestResponsePair !== "undefined" && ctx?.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }
  sockets(tag) {
    const raw = tag === undefined ? this.ctx.getWebSockets?.() : this.ctx.getWebSockets?.(tag);
    return (raw ?? []).filter((ws) => !this.departed.has(ws));
  }
  sql(q, ...p) { return this.ctx.storage.sql.exec(q, ...p).toArray(); }
  ensureSchema() {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL);"
      + "CREATE TABLE IF NOT EXISTS quota (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL,"
      + " PRIMARY KEY(day, k));",
    );
    this.schemaReady = true;
  }
  consumeQuota(scope, kind, nowMs = Date.now()) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const k = `${scope === "pub" ? "pub" : "member"}:${kind}`;
    const cur = this.sql("SELECT n FROM quota WHERE day = ? AND k = ?", day, k)[0]?.n ?? 0;
    if (cur >= QUOTA[k]) {
      const d = new Date(nowMs);
      const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      const retryAfterSec = Math.max(1, Math.ceil((next - nowMs) / 1000));
      return { allowed: false, opensAt: new Date(next).toISOString(), retryAfterSec };
    }
    const cutoff = new Date(nowMs - 7 * 86_400_000).toISOString().slice(0, 10);
    if (cur === 0) this.sql("DELETE FROM quota WHERE day < ?", cutoff);
    this.sql("INSERT INTO quota (day, k, n) VALUES (?, ?, 1) ON CONFLICT(day, k) DO UPDATE SET n = n + 1", day, k);
    return { allowed: true };
  }
  readEntries() {
    const out = Object.create(null);
    for (const r of this.sql("SELECT k, v FROM kv ORDER BY k ASC")) if (isKey(r.k)) out[r.k] = safeParse(r.v);
    return { ...out };
  }
  async fenceLive(request, scope, startPurge, startPub, hadSchema = false) {
    const ok = await isLiveAuthorizedInR2(
      this.env?.PAGES_BUCKET, request.headers.get("x-alook-artifact-id") ?? "",
      scope, request.headers.get("x-alook-token-hash") ?? "",
    );
    if (this.purgeEpoch !== startPurge || (hadSchema && !this.schemaReady)) return errJson("Purged", 403, "PURGED");
    if (scope === "pub" && this.pubEpoch !== startPub) return errJson("Public revoked", 403, "PUBLIC_REVOKED");
    return ok ? null : errJson("Live disabled", 403, scope === "pub" ? "PUBLIC_REVOKED" : "NOT_LIVE");
  }
  async fetch(request) {
    const startPurge = this.purgeEpoch, startPub = this.pubEpoch;
    const { pathname, searchParams } = new URL(request.url), m = request.method;
    const scope = request.headers.get("x-alook-scope") === "pub" ? "pub" : "member";
    if (pathname === "/kv/ws") return this.handleKvWs(request, scope, startPurge, startPub);
    if (pathname === "/kv" && m === "GET") {
      const denied = await this.fenceLive(request, scope, startPurge, startPub);
      if (denied) return denied;
      this.ensureSchema();
      const key = searchParams.get("k");
      if (key === null) return Response.json({ entries: this.readEntries() });
      if (!isKey(key)) return errJson("Invalid KV key");
      const row = this.sql("SELECT v FROM kv WHERE k = ?", key)[0];
      return Response.json({ key, value: row ? safeParse(row.v) : null });
    }
    if (pathname === "/kv" && m === "POST") return this.handleKvPost(request, scope, startPurge, startPub);
    if (m === "POST" && pathname === "/revoke-public") {
      this.pubEpoch += 1;
      const socks = this.sockets("pub");
      for (const ws of socks) {
        this.departed.add(ws);
        safeClose(ws, 4003, "Public sharing revoked");
      }
      return Response.json({ revoked: socks.length });
    }
    if (m === "POST" && pathname === "/purge") {
      this.purgeEpoch += 1;
      for (const ws of this.sockets()) {
        this.departed.add(ws);
        safeClose(ws, 4004, "Page deleted");
      }
      this.schemaReady = false;
      await this.ctx.storage.deleteAll();
      return Response.json({ purged: true });
    }
    return errJson("Not found", 404);
  }
  async handleKvWs(request, scope, startPurge, startPub) {
    const denied = await this.fenceLive(request, scope, startPurge, startPub);
    if (denied) return denied;
    this.ensureSchema();
    const q = this.consumeQuota(scope, "ws");
    if (!q.allowed) {
      if (typeof WebSocketPair === "undefined") return quotaResp(q);
      const [client, server] = Object.values(new WebSocketPair());
      server.accept?.();
      safeSend(server, { t: "quota", code: "QUOTA_EXCEEDED", opensAt: q.opensAt, retryAfterSec: q.retryAfterSec });
      safeClose(server, 4002, q.opensAt);
      return new Response(null, { status: 101, webSocket: client, headers: { "x-alook-live-code": "quota_exceeded" } });
    }
    if (this.sockets("kv").length >= LIM.obs) return errJson("Too many KV observers", 429, "KV_OBSERVER_LIMIT");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["kv", scope]);
    safeSend(server, { t: "all", entries: this.readEntries() });
    return new Response(null, { status: 101, webSocket: client });
  }
  async handleKvPost(request, scope, startPurge, startPub) {
    const hadSchema = this.schemaReady;
    const body = await readBodyJson(request, 16_384, { reviver: stripProto }).catch(() => null);
    const denied = await this.fenceLive(request, scope, startPurge, startPub, hadSchema);
    if (denied) return denied;
    this.ensureSchema();
    const q = this.consumeQuota(scope, "writes");
    if (!q.allowed) return quotaResp(q);
    if (!body || typeof body !== "object" || !isKey(body.key)) return errJson("Invalid KV payload");
    const { key, op } = body;
    const emit = (m) => {
      const w = JSON.stringify(m);
      for (const ws of this.sockets("kv")) safeSend(ws, w);
    };
    const existing = this.sql("SELECT v FROM kv WHERE k = ?", key)[0];
    if (op === "del") {
      if (existing) {
        this.sql("DELETE FROM kv WHERE k = ?", key);
        emit({ t: "kv", op: "del", k: key });
      }
      return Response.json({ key, deleted: Boolean(existing) });
    }
    let nextVal = body.value === undefined ? null : body.value;
    if (op === "inc") {
      const d = body.delta === undefined ? 1 : body.delta;
      if (typeof d !== "number" || !Number.isFinite(d) || Math.abs(d) > LIM.delta) return errJson("Invalid delta");
      const cur = existing ? safeParse(existing.v) : 0;
      if (typeof cur !== "number" || !Number.isFinite(cur)) return errJson("KV not numeric", 400, "NOT_NUMERIC");
      nextVal = cur + d;
      if (!Number.isFinite(nextVal) || Math.abs(nextVal) > Number.MAX_SAFE_INTEGER) return errJson("Overflow");
    } else if (op !== "set") return errJson("Invalid KV op");
    const serialized = JSON.stringify(nextVal);
    const valBytes = byteLen(serialized);
    if (valBytes > LIM.val) return errJson("KV value > 4 KiB", 413, "VALUE_TOO_LARGE");
    const stats = this.sql(
      "SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(CAST(k AS BLOB)) + LENGTH(CAST(v AS BLOB))), 0) AS b FROM kv",
    )[0] ?? { c: 0, b: 0 };
    if (!existing && stats.c >= LIM.keys) return errJson("KV key limit (500)", 409, "KV_LIMIT");
    const nextBytes = stats.b - (existing ? byteLen(key) + byteLen(existing.v) : 0) + byteLen(key) + valBytes;
    if (nextBytes > LIM.total) return errJson("KV > 256 KiB", 413, "KV_TOTAL_LIMIT");
    this.sql("INSERT INTO kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at",
      key, serialized, Date.now());
    emit({ t: "kv", op, k: key, v: nextVal });
    return Response.json({ key, value: nextVal });
  }
  webSocketMessage(ws, message) {
    this.departed.add(ws);
    const bytes = typeof message === "string" ? byteLen(message) : (message?.byteLength ?? 0);
    if (bytes > 256) safeClose(ws, 1009, "Message too big");
    else safeClose(ws, 1008, "Read-only observer");
  }
  webSocketClose(ws, code, reason) {
    this.departed.add(ws);
    safeClose(ws, code, reason);
  }
  webSocketError(ws) {
    this.departed.add(ws);
    safeClose(ws, 1011, "");
  }
}
