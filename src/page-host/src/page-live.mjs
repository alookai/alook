import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { errJson, isLiveAuthorizedInR2, readBodyJson, safeClose, safeSend } from "./host-utils.mjs";

const LIM = {
  keys: 500, val: 4096, total: 256 * 1024, obs: 200, delta: 1e12,
  rooms: 8, roomPlayers: 16, roomSend: 4096, roomState: 32 * 1024, roomRate: 30,
  scoreBoards: 5, scoresPerBoard: 100, scoreName: 32, scoreMeta: 256, maxRoomsSql: 32,
};
const QUOTA = { "pub:writes": 200, "member:writes": 2_000, "pub:ws": 2_000, "member:ws": 10_000 };
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isKey = (k) => typeof k === "string" && /^[A-Za-z0-9_.:/-]{1,64}$/.test(k) && !BAD_KEYS.has(k);
const isRoomId = (r) => typeof r === "string" && /^[A-Za-z0-9_.:-]{1,32}$/.test(r) && !BAD_KEYS.has(r);
const cleanName = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "");
const byteLen = (v) => Buffer.byteLength(v, "utf8");
const safeParse = (t) => { try { return JSON.parse(t); } catch { return null; } };
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const stripProto = (k, v) => (BAD_KEYS.has(k) ? undefined : v);
const clamp = (v, lo, hi, d) => (typeof v === "string" && /^-?\d+$/.test(v) ? Math.min(hi, Math.max(lo, +v)) : d);
const quotaResp = (q) => Response.json(
  { error: "Daily live quota exceeded", code: "QUOTA_EXCEEDED", opensAt: q.opensAt, retryAfterSec: q.retryAfterSec },
  { status: 429, headers: { "retry-after": String(q.retryAfterSec), "x-alook-live-code": "quota_exceeded" } },
);
const fmtScore = (r) => ({
  name: r.name, score: r.score, ...(r.meta ? { meta: safeParse(r.meta) } : {}), updatedAt: r.updated_at,
});

const LIVE_AUTH_DO_CACHE_TTL_MS = 30_000;
const LIVE_AUTH_DO_CACHE_MAX = 16;

export class PageLiveObject {
  constructor(ctx, env) {
    Object.assign(this, {
      ctx, env, schemaReady: false, purgeEpoch: 0, pubEpoch: 0,
      departed: new WeakSet(), roomTimers: new Map(), roomRate: new WeakMap(),
      liveAuthCache: new Map(),
    });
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
      + "CREATE TABLE IF NOT EXISTS quota (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(day,k));"
      + "CREATE TABLE IF NOT EXISTS rooms (room_id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL);"
      + "CREATE TABLE IF NOT EXISTS scores (board TEXT NOT NULL, player_key TEXT NOT NULL, name TEXT NOT NULL,"
      + " score REAL NOT NULL, meta TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(board, player_key));",
    );
    this.schemaReady = true;
  }
  consumeQuota(scope, kind, nowMs = Date.now()) {
    const day = new Date(nowMs).toISOString().slice(0, 10), k = `${scope === "pub" ? "pub" : "member"}:${kind}`;
    const cur = this.sql("SELECT n FROM quota WHERE day = ? AND k = ?", day, k)[0]?.n ?? 0;
    if (cur >= QUOTA[k]) {
      const d = new Date(nowMs), next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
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
    if (this.purgeEpoch !== startPurge || (hadSchema && !this.schemaReady)) return errJson("Purged", 403, "PURGED");
    if (scope === "pub" && this.pubEpoch !== startPub) return errJson("Public revoked", 403, "PUBLIC_REVOKED");
    const artifactId = request.headers.get("x-alook-artifact-id") ?? "";
    const tokenHash = request.headers.get("x-alook-token-hash") ?? "";
    const cacheKey = `${artifactId}:${scope}:${tokenHash}`;
    const cached = this.liveAuthCache.get(cacheKey);
    const now = Date.now();
    if (
      cached
      && cached.exp > now
      && cached.purgeEpoch === this.purgeEpoch
      && (scope !== "pub" || cached.pubEpoch === this.pubEpoch)
    ) {
      return null;
    }
    const ok = await isLiveAuthorizedInR2(this.env?.PAGES_BUCKET, artifactId, scope, tokenHash);
    if (this.purgeEpoch !== startPurge || (hadSchema && !this.schemaReady)) return errJson("Purged", 403, "PURGED");
    if (scope === "pub" && this.pubEpoch !== startPub) return errJson("Public revoked", 403, "PUBLIC_REVOKED");
    if (!ok) {
      this.liveAuthCache.delete(cacheKey);
      return errJson("Live disabled", 403, scope === "pub" ? "PUBLIC_REVOKED" : "NOT_LIVE");
    }
    if (this.liveAuthCache.size >= LIVE_AUTH_DO_CACHE_MAX && !this.liveAuthCache.has(cacheKey)) {
      this.liveAuthCache.delete(this.liveAuthCache.keys().next().value);
    }
    this.liveAuthCache.set(cacheKey, {
      exp: Date.now() + LIVE_AUTH_DO_CACHE_TTL_MS,
      purgeEpoch: this.purgeEpoch,
      pubEpoch: this.pubEpoch,
    });
    return null;
  }
  rejectWs(message, closeCode, liveCode, frame) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept?.();
    safeSend(server, frame);
    safeClose(server, closeCode, message);
    return new Response(null, { status: 101, webSocket: client, headers: { "x-alook-live-code": liveCode } });
  }
  chargeWsQuota(scope) {
    this.ensureSchema();
    const q = this.consumeQuota(scope, "ws");
    if (q.allowed) return null;
    if (typeof WebSocketPair === "undefined") return quotaResp(q);
    return this.rejectWs(q.opensAt, 4002, "quota_exceeded", {
      t: "quota", code: "QUOTA_EXCEEDED", opensAt: q.opensAt, retryAfterSec: q.retryAfterSec,
    });
  }
  async guardWrite(request, maxBytes, scope, startPurge, startPub) {
    const hadSchema = this.schemaReady;
    const body = await readBodyJson(request, maxBytes, { reviver: stripProto }).catch(() => null);
    const denied = await this.fenceLive(request, scope, startPurge, startPub, hadSchema);
    if (denied) return { err: denied };
    this.ensureSchema();
    const q = this.consumeQuota(scope, "writes");
    return q.allowed ? { body } : { err: quotaResp(q) };
  }
  async fetch(request) {
    const startPurge = this.purgeEpoch, startPub = this.pubEpoch;
    const { pathname, searchParams } = new URL(request.url), m = request.method;
    const scope = request.headers.get("x-alook-scope") === "pub" ? "pub" : "member";
    if (pathname === "/kv/ws") return this.handleKvWs(request, scope, startPurge, startPub);
    if (pathname === "/room/ws") return this.handleRoomWs(request, searchParams, scope, startPurge, startPub);
    if (pathname === "/scores" && m === "POST") return this.handleScoresPost(request, scope, startPurge, startPub);
    if (pathname === "/kv" && m === "POST") return this.handleKvPost(request, scope, startPurge, startPub);
    if (m === "GET" && (pathname === "/kv" || pathname === "/scores")) {
      const denied = await this.fenceLive(request, scope, startPurge, startPub);
      if (denied) return denied;
      this.ensureSchema();
      if (pathname === "/scores") {
        const board = searchParams.get("board") || "default";
        if (!isKey(board)) return errJson("Invalid score board");
        const rows = this.sql(
          "SELECT name, score, meta, updated_at FROM scores WHERE board = ?"
          + " ORDER BY score DESC, updated_at ASC LIMIT ?",
          board, clamp(searchParams.get("limit"), 1, 100, 20),
        );
        return Response.json({ board, entries: rows.map(fmtScore) });
      }
      const key = searchParams.get("k");
      if (key === null) return Response.json({ entries: this.readEntries() });
      if (!isKey(key)) return errJson("Invalid KV key");
      const row = this.sql("SELECT v FROM kv WHERE k = ?", key)[0];
      return Response.json({ key, value: row ? safeParse(row.v) : null });
    }
    if (m === "POST" && pathname === "/revoke-public") {
      this.pubEpoch += 1;
      for (const k of this.liveAuthCache.keys()) {
        if (k.includes(":pub:")) this.liveAuthCache.delete(k);
      }
      const socks = this.sockets("pub"), rooms = new Set();
      for (const ws of socks) {
        const rid = ws.deserializeAttachment?.()?.roomId;
        if (rid) rooms.add(rid);
        this.dropWs(ws, 4003, "Public sharing revoked", false);
      }
      for (const rid of rooms) {
        this.sockets(`room:${rid}`).length ? this.broadcastPlayers(rid) : this.clearRoomTimer(rid);
      }
      return Response.json({ revoked: socks.length });
    }
    if (m === "POST" && pathname === "/purge") {
      this.purgeEpoch += 1;
      this.liveAuthCache.clear();
      for (const e of this.roomTimers.values()) clearTimeout(e.timer);
      this.roomTimers.clear();
      for (const ws of this.sockets()) this.dropWs(ws, 4004, "Page deleted", false);
      this.schemaReady = false;
      await this.ctx.storage.deleteAll();
      return Response.json({ purged: true });
    }
    return errJson("Not found", 404);
  }
  async handleKvWs(request, scope, startPurge, startPub) {
    const denied = await this.fenceLive(request, scope, startPurge, startPub);
    if (denied) return denied;
    if (this.sockets("kv").length >= LIM.obs) return errJson("Too many KV observers", 429, "KV_OBSERVER_LIMIT");
    const blocked = this.chargeWsQuota(scope);
    if (blocked) return blocked;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["kv", scope]);
    safeSend(server, { t: "all", entries: this.readEntries() });
    return new Response(null, { status: 101, webSocket: client });
  }
  clearRoomTimer(roomId) {
    const e = this.roomTimers.get(roomId);
    if (!e) return null;
    clearTimeout(e.timer);
    this.roomTimers.delete(roomId);
    return e;
  }
  flushRoom(tag, e, skipState = false) {
    if (e.state && !skipState) this.broadcast(tag, e.state);
    for (const m of e.msgs) this.broadcast(tag, m.wire, m.skipWs);
  }
  readRoomRoster(roomId) {
    const list = this.sockets(`room:${roomId}`).map((w) => w.deserializeAttachment?.()).filter((a) => a?.playerId);
    list.sort((a, b) => (a.joinedAt - b.joinedAt) || a.playerId.localeCompare(b.playerId));
    const players = list.map(({ playerId, name, joinedAt }) => ({ playerId, name, joinedAt }));
    return { hostId: players[0]?.playerId ?? null, players };
  }
  readRoomState(roomId) {
    const p = safeParse(this.sql("SELECT state FROM rooms WHERE room_id = ?", roomId)[0]?.state ?? "");
    return isObj(p) ? p : {};
  }
  broadcast(tag, msg, skipWs) {
    const socks = this.sockets(tag);
    if (!socks.length) return;
    const wire = typeof msg === "string" ? msg : JSON.stringify(msg);
    for (const ws of socks) if (ws !== skipWs) safeSend(ws, wire);
  }
  broadcastPlayers(roomId) {
    this.broadcast(`room:${roomId}`, { t: "players", roomId, ...this.readRoomRoster(roomId) });
  }
  queueRoomPush(roomId, kind, wire, skipWs) {
    const tag = `room:${roomId}`, socks = this.sockets(tag);
    if (!socks.length) return;
    if (socks.length <= 4) {
      const pending = this.clearRoomTimer(roomId);
      if (pending) this.flushRoom(tag, pending, kind === "state");
      return this.broadcast(tag, wire, skipWs);
    }
    const e = this.roomTimers.get(roomId) ?? { timer: null, state: null, msgs: [] };
    this.roomTimers.set(roomId, e);
    if (kind === "state") e.state = wire;
    else if (e.msgs.length < 64) e.msgs.push({ wire, skipWs });
    if (e.timer) return;
    e.timer = setTimeout(() => {
      this.roomTimers.delete(roomId);
      this.flushRoom(tag, e);
    }, 33);
  }
  async handleRoomWs(request, sp, scope, startPurge, startPub) {
    const roomId = sp.get("room") || "main";
    if (!isRoomId(roomId)) return errJson("Invalid room id");
    const denied = await this.fenceLive(request, scope, startPurge, startPub);
    if (denied) return denied;
    const active = new Set(this.sockets("room").map((w) => w.deserializeAttachment?.()?.roomId).filter(Boolean));
    if (!active.has(roomId) && active.size >= LIM.rooms) {
      return this.rejectWs("Active room limit (8)", 4006, "room_limit", {
        t: "error", code: "ROOM_LIMIT", message: "Active room limit (8)",
      });
    }
    const roomTag = `room:${roomId}`, existing = this.sockets(roomTag);
    const reqMax = clamp(sp.get("maxPlayers"), 1, LIM.roomPlayers, LIM.roomPlayers);
    const caps = existing.map((w) => w.deserializeAttachment?.()?.maxPlayers || LIM.roomPlayers);
    const roomCap = existing.length ? Math.min(...caps) : reqMax;
    if (existing.length >= roomCap) {
      return this.rejectWs("Room is full", 4005, "room_full", {
        t: "error", code: "ROOM_FULL", message: "Room is full",
      });
    }
    const blocked = this.chargeWsQuota(scope);
    if (blocked) return blocked;
    const [client, server] = Object.values(new WebSocketPair());
    const name = (cleanName(sp.get("name")) || "Player").slice(0, LIM.scoreName);
    const playerId = `p_${randomBytes(6).toString("hex")}`;
    const att = { playerId, name, joinedAt: Date.now(), roomId, scope, maxPlayers: roomCap };
    this.ctx.acceptWebSocket(server, ["room", roomTag, scope]);
    server.serializeAttachment?.(att);
    const roster = this.readRoomRoster(roomId);
    safeSend(server, { t: "welcome", roomId, playerId, ...roster, state: this.readRoomState(roomId) });
    this.broadcast(roomTag, { t: "players", roomId, ...roster }, server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async handleScoresPost(request, scope, startPurge, startPub) {
    const { body, err } = await this.guardWrite(request, 4096, scope, startPurge, startPub);
    if (err) return err;
    const board = body?.board === undefined ? "default" : body.board;
    if (!isObj(body) || !isKey(board)) return errJson("Invalid score payload");
    if (typeof body.score !== "number" || !Number.isFinite(body.score)) return errJson("Score must be finite");
    if (body.name !== undefined && typeof body.name !== "string") return errJson("Invalid player name");
    const rawName = body.name === undefined ? "Player" : cleanName(body.name);
    if (rawName.length > LIM.scoreName) return errJson("Name > 32 chars");
    const metaJson = body.meta !== undefined && body.meta !== null ? JSON.stringify(body.meta) : null;
    if (metaJson && byteLen(metaJson) > LIM.scoreMeta) return errJson("Score meta > 256 B", 413, "META_TOO_LARGE");
    const pk = request.headers.get("x-alook-player-key") || "anon";
    const existing = this.sql("SELECT score FROM scores WHERE board = ? AND player_key = ?", board, pk)[0];
    const now = Date.now(), name = rawName || "Player";
    if (!existing) {
      const boardCount = this.sql("SELECT COUNT(*) AS c FROM scores WHERE board = ?", board)[0]?.c ?? 0;
      if (boardCount === 0) {
        if (board !== "default") {
          const custom = this.sql("SELECT COUNT(DISTINCT board) AS c FROM scores WHERE board != 'default'")[0]?.c ?? 0;
          if (custom >= LIM.scoreBoards - 1) return errJson("Board limit (5)", 409, "SCORE_LIMIT");
        }
      } else if (boardCount >= LIM.scoresPerBoard) {
        const lowest = this.sql(
          "SELECT player_key, score FROM scores WHERE board = ? ORDER BY score ASC, updated_at DESC LIMIT 1",
          board,
        )[0];
        if (lowest && body.score <= lowest.score) {
          return Response.json({
            board, ...fmtScore({ name, score: body.score, meta: metaJson, updated_at: now }), improved: false,
          });
        }
        if (lowest) this.sql("DELETE FROM scores WHERE board = ? AND player_key = ?", board, lowest.player_key);
      }
    }
    this.sql(
      "INSERT INTO scores (board, player_key, name, score, meta, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      + " ON CONFLICT(board, player_key) DO UPDATE SET score = MAX(scores.score, excluded.score),"
      + " name = CASE WHEN excluded.score >= scores.score THEN excluded.name ELSE scores.name END,"
      + " meta = CASE WHEN excluded.score >= scores.score THEN excluded.meta ELSE scores.meta END,"
      + " updated_at = CASE WHEN excluded.score > scores.score THEN excluded.updated_at ELSE scores.updated_at END",
      board, pk, name, body.score, metaJson, now,
    );
    const s = this.sql("SELECT name, score, meta, updated_at FROM scores WHERE board = ? AND player_key = ?",
      board, pk)[0];
    return Response.json({ board, ...fmtScore(s), improved: !existing || body.score > existing.score });
  }
  async handleKvPost(request, scope, startPurge, startPub) {
    const { body, err } = await this.guardWrite(request, 16_384, scope, startPurge, startPub);
    if (err) return err;
    if (!isObj(body) || !isKey(body.key)) return errJson("Invalid KV payload");
    const { key, op } = body;
    const existing = this.sql("SELECT v FROM kv WHERE k = ?", key)[0];
    if (op === "del") {
      if (existing) {
        this.sql("DELETE FROM kv WHERE k = ?", key);
        this.broadcast("kv", { t: "kv", op: "del", k: key });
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
    const serialized = JSON.stringify(nextVal), valBytes = byteLen(serialized);
    if (valBytes > LIM.val) return errJson("KV value > 4 KiB", 413, "VALUE_TOO_LARGE");
    const stats = this.sql(
      "SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(CAST(k AS BLOB)) + LENGTH(CAST(v AS BLOB))), 0) AS b FROM kv",
    )[0] ?? { c: 0, b: 0 };
    if (!existing && stats.c >= LIM.keys) return errJson("KV key limit (500)", 409, "KV_LIMIT");
    const nextBytes = stats.b - (existing ? byteLen(key) + byteLen(existing.v) : 0) + byteLen(key) + valBytes;
    if (nextBytes > LIM.total) return errJson("KV > 256 KiB", 413, "KV_TOTAL_LIMIT");
    this.sql("INSERT INTO kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at",
      key, serialized, Date.now());
    this.broadcast("kv", { t: "kv", op, k: key, v: nextVal });
    return Response.json({ key, value: nextVal });
  }
  dropWs(ws, code, reason, notify = true) {
    if (this.departed.has(ws)) return;
    const att = ws.deserializeAttachment?.();
    this.departed.add(ws);
    safeClose(ws, code, reason);
    if (!att?.roomId) return;
    if (this.sockets(`room:${att.roomId}`).length === 0) this.clearRoomTimer(att.roomId);
    else if (notify) this.broadcastPlayers(att.roomId);
  }
  webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment?.();
    const bytes = typeof message === "string" ? byteLen(message) : (message?.byteLength ?? 0);
    if (!att?.roomId) {
      this.departed.add(ws);
      return safeClose(ws, bytes > 256 ? 1009 : 1008, bytes > 256 ? "Message too big" : "Read-only observer");
    }
    if (this.departed.has(ws)) return;
    if (bytes > LIM.roomState) return this.dropWs(ws, 1009, "Message too big");
    if (typeof message !== "string") return this.dropWs(ws, 1008, "Text JSON only");
    const sec = Math.floor(Date.now() / 1000), prev = this.roomRate.get(ws);
    const count = prev?.sec === sec ? prev.count + 1 : 1;
    this.roomRate.set(ws, { sec, count });
    if (count > LIM.roomRate) return safeSend(ws, { t: "error", code: "RATE_LIMITED" });
    let f;
    try { f = JSON.parse(message, stripProto); } catch { f = null; }
    if (!isObj(f)) return this.dropWs(ws, 1008, "Invalid room frame");
    if (f.t === "send") {
      if (bytes > LIM.roomSend) return this.dropWs(ws, 1009, "Send > 4 KiB");
      if (typeof f.type !== "string" || !f.type || f.type.length > 64) return this.dropWs(ws, 1008, "Invalid type");
      const payload = f.payload ?? null;
      const w = JSON.stringify({ t: "msg", roomId: att.roomId, from: att.playerId, type: f.type, payload });
      return this.queueRoomPush(att.roomId, "msg", w, ws);
    }
    if (f.t === "setState") {
      if (!isObj(f.patch)) return this.dropWs(ws, 1008, "Invalid patch");
      this.ensureSchema();
      const q = this.consumeQuota(att.scope, "writes");
      if (!q.allowed) {
        return safeSend(ws, {
          t: "error", code: "QUOTA_EXCEEDED", message: "Daily write quota exceeded",
          opensAt: q.opensAt, retryAfterSec: q.retryAfterSec,
        });
      }
      const next = { ...this.readRoomState(att.roomId), ...f.patch }, nextJson = JSON.stringify(next);
      if (byteLen(nextJson) > LIM.roomState) return this.dropWs(ws, 1009, "State > 32 KiB");
      this.sql(
        "INSERT INTO rooms (room_id, state, updated_at) VALUES (?, ?, ?)"
        + " ON CONFLICT(room_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
        att.roomId, nextJson, Date.now(),
      );
      this.sql(
        "DELETE FROM rooms WHERE room_id IN (SELECT room_id FROM rooms ORDER BY updated_at DESC LIMIT -1 OFFSET ?)",
        LIM.maxRoomsSql,
      );
      const w = JSON.stringify({ t: "state", roomId: att.roomId, from: att.playerId, state: next });
      return this.queueRoomPush(att.roomId, "state", w, null);
    }
    this.dropWs(ws, 1008, "Unknown room frame");
  }
  webSocketClose(ws, code, reason) { this.dropWs(ws, code, reason); }
  webSocketError(ws) { this.dropWs(ws, 1011, ""); }
}
