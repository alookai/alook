import { Buffer } from "node:buffer";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { PageLiveObject } from "../page-live.mjs";
import { resetStaticHostMemoForTests } from "../static-host.mjs";

export const SERVICE_KEY = "test-page-host-service-key-32bytes-minimum-ok";
export const AUTH = { authorization: `Bearer ${SERVICE_KEY}` };

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function makeZip(entries, options = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    const deflate = e.deflate ?? options.deflate ?? false, packed = deflate ? deflateRawSync(raw) : raw;
    const m = deflate ? 8 : 0, crc = crc32(raw);
    const l = Buffer.alloc(30 + name.length), c = Buffer.alloc(46 + name.length);
    for (const [b, o, v, w] of [
      [l, 0, 0x04034b50, 4], [l, 4, 20, 2], [l, 6, 1 << 11, 2], [l, 8, m, 2], [l, 14, crc, 4],
      [l, 18, packed.length, 4], [l, 22, raw.length, 4], [l, 26, name.length, 2], [c, 0, 0x02014b50, 4],
      [c, 4, e.symlink ? 3 << 8 : 0, 2], [c, 6, 20, 2], [c, 8, 1 << 11, 2], [c, 10, m, 2], [c, 16, crc, 4],
      [c, 20, packed.length, 4], [c, 24, raw.length, 4], [c, 28, name.length, 2],
      [c, 38, e.symlink ? ((0o120777 << 16) >>> 0) : 0, 4], [c, 42, offset, 4],
    ]) w === 4 ? b.writeUInt32LE(v, o) : b.writeUInt16LE(v, o);
    name.copy(l, 30);
    name.copy(c, 46);
    locals.push(l, packed);
    centrals.push(c);
    offset += l.length + packed.length;
  }
  const cBuf = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cBuf, eocd]);
}

export function createMemoryR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : Buffer.from(typeof value === "string" ? value : await new Response(value).arrayBuffer());
      store.set(key, { bytes, httpMetadata: opts.httpMetadata ?? {}, customMetadata: opts.customMetadata ?? {} });
    },
    async head(k) {
      const e = store.get(k);
      return e ? { ...e, size: e.bytes.byteLength } : null;
    },
    async get(k) {
      const e = store.get(k);
      if (!e) return null;
      return {
        httpMetadata: e.httpMetadata, customMetadata: e.customMetadata, size: e.bytes.byteLength,
        body: new Uint8Array(e.bytes),
        arrayBuffer: async () => e.bytes.buffer.slice(e.bytes.byteOffset, e.bytes.byteOffset + e.bytes.byteLength),
        json: async () => JSON.parse(Buffer.from(e.bytes).toString("utf8")),
      };
    },
    async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async list({ prefix = "", limit = 500 } = {}) {
      const objs = [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
      return { objects: objs.map((key) => ({ key })), truncated: false };
    },
  };
}

export class MockSocket {
  peer = null;
  readyState = 1;
  sent = [];
  closed = null;
  closeCalls = [];
  listeners = new Map();
  onCloseHook = null;
  _attachment = null;
  accept() {}
  serializeAttachment(val) { this._attachment = JSON.parse(JSON.stringify(val)); }
  deserializeAttachment() { return this._attachment === null ? null : JSON.parse(JSON.stringify(this._attachment)); }
  addEventListener(t, fn) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]); }
  emit(t, ev) { for (const fn of this.listeners.get(t) ?? []) fn(ev); }
  send(data) {
    if (this.readyState !== 1) throw new Error("Socket closed");
    this.sent.push(data);
    if (this.peer?.readyState === 1) this.peer.emit("message", { data });
  }
  close(code = 1000, reason = "") {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.onCloseHook?.(this);
    if (this.peer && this.peer.readyState !== 3) {
      this.peer.readyState = 3;
      this.peer.closed = { code, reason };
      this.peer.emit("close", { code, reason });
    }
  }
}

class MockPair {
  constructor() {
    this[0] = new MockSocket();
    this[1] = new MockSocket();
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
}
class MockAuto { constructor(request, response) { Object.assign(this, { request, response }); } }
const RealResponse = globalThis.Response;
class WsResponse extends RealResponse {
  constructor(body, init = {}) {
    const ws = init?.status === 101 && init.webSocket;
    super(ws ? null : body, ws ? { status: 200, headers: init.headers } : init);
    this._s = ws ? 101 : null;
    if (ws) this.webSocket = init.webSocket;
  }
  get status() { return this._s ?? super.status; }
}

export function installLiveGlobals() {
  resetStaticHostMemoForTests();
  const keys = ["WebSocketPair", "WebSocketRequestResponsePair", "Response"];
  const saved = keys.map((k) => [k, k in globalThis, globalThis[k]]);
  Object.assign(globalThis, {
    WebSocketPair: MockPair,
    WebSocketRequestResponsePair: MockAuto,
    Response: WsResponse,
  });
  return () => {
    for (const [k, existed, val] of saved) {
      if (existed) globalThis[k] = val;
      else delete globalThis[k];
    }
  };
}

export function createLiveContext() {
  const db = new DatabaseSync(":memory:"), sockets = new Map();
  let autoResp = null;
  const sql = {
    exec(q, ...p) {
      if (p.length === 0 && q.includes(";") && !/^\s*SELECT\b/i.test(q)) {
        db.exec(q);
        return { toArray: () => [] };
      }
      const s = db.prepare(q);
      return /^\s*SELECT\b/i.test(q) ? { toArray: () => s.all(...p) } : (s.run(...p), { toArray: () => [] });
    },
  };
  return {
    db, sockets, getAutoResponse: () => autoResp,
    ctx: {
      setWebSocketAutoResponse: (p) => { autoResp = p; },
      acceptWebSocket(ws, tags = []) {
        sockets.set(ws, new Set(tags));
        ws.onCloseHook = (s) => sockets.delete(s);
      },
      getWebSockets: (tag) => [...sockets.entries()]
        .filter(([ws, tags]) => ws.readyState === 1 && (tag === undefined || tags.has(tag))).map(([ws]) => ws),
      storage: {
        sql,
        async deleteAll() {
          for (const t of ["kv", "quota", "rooms", "scores"]) db.exec(`DROP TABLE IF EXISTS ${t}`);
        },
      },
    },
  };
}

export function createLiveEnv(bucket, overrides = {}) {
  const instances = new Map();
  const env = {
    PAGES_BUCKET: bucket, ALOOK_PAGE_SERVICE_KEY: SERVICE_KEY, ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page", ALOOK_WEB_ORIGIN: "https://alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_EMBED_ORIGINS: "[\"https://alook.ai\",\"https://alook.page\"]", ...overrides,
  };
  if (!("PAGE_LIVE" in overrides)) {
    env.PAGE_LIVE = {
      instances, idFromName: (name) => ({ name }),
      get(id) {
        if (!instances.has(id.name)) {
          const harness = createLiveContext();
          instances.set(id.name, { harness, doObj: new PageLiveObject(harness.ctx, env) });
        }
        return { fetch: (req) => instances.get(id.name).doObj.fetch(req) };
      },
    };
  }
  return env;
}

export const postJson = (url, body, headers = {}) => new Request(url, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
