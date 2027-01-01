import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";

type RoomMeta = { playerId: string; name: string; joinedAt: number; maxPlayers: number };
type ScoreRow = { name: string; score: number; meta?: unknown; updatedAt: number };
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const stripProto = (k: string, v: unknown) => (BAD_KEYS.has(k) ? undefined : v);
const MAX_POST_BYTES = 16_384;
const hostHtml = (players: 1 | 2) => `<!doctype html><meta charset="utf-8"><title>Alook Preview</title><style>
*{box-sizing:border-box}html,body{height:100%;margin:0;background:#111;color:#eee;font-family:system-ui}
main{display:grid;grid-template-columns:${players === 2 ? "1fr 1fr;gap:2px" : "1fr"};height:100%}
section{display:flex;flex-direction:column;min-width:0}header{padding:4px 10px;font-size:12px;background:#1a1a1a}
iframe{flex:1;width:100%;border:0;background:#fff}</style><main>${players === 2
  ? `<section><header>Player 1</header><iframe id="p1" src="/?player=1"></iframe></section>`
    + `<section><header>Player 2</header><iframe id="p2" src="/?player=2"></iframe></section>`
  : `<section><iframe id="p1" src="/"></iframe></section>`}</main><script>
addEventListener("message",function(e){var m=e.data,f1=document.getElementById("p1"),f2=document.getElementById("p2");
if(e.origin!==location.origin||!m||m.channel!=="alook-page-v1"||typeof m.id!=="string")return;
if(e.source!==(f1&&f1.contentWindow)&&e.source!==(f2&&f2.contentWindow))return;
var v=f2&&e.source===f2.contentWindow?"local_player_2":"local_player_1";
var r=m.method==="init"?{mode:"preview",isLive:true,liveTicket:"local",vid:v}
:m.method==="live.ticket"?{isLive:true,liveTicket:"local"}:null;
e.source.postMessage({channel:"alook-page-v1",id:m.id,ok:!!r,result:r},location.origin);});</script>`;
let cachedSdkJs: string | null = null;
async function loadSdk(): Promise<string> {
  if (cachedSdkJs !== null) return cachedSdkJs;
  const resolveUrl = (r: string) => fileURLToPath(new URL(r, import.meta.url));
  const hit = ["../assets/page-sdk.js", "./assets/page-sdk.js"].map(resolveUrl).find(existsSync);
  if (hit) return (cachedSdkJs = readFileSync(hit, "utf8"));
  const src = resolveUrl("../../../page-host/src/page-sdk.mjs");
  const mod = existsSync(src) ? (await import(pathToFileURL(src).href)) as { ALOOK_PAGE_SDK_JS?: string } : null;
  if (typeof mod?.ALOOK_PAGE_SDK_JS === "string") return (cachedSdkJs = mod.ALOOK_PAGE_SDK_JS);
  const dist = resolveUrl("../../dist/assets/page-sdk.js");
  return (cachedSdkJs = existsSync(dist) ? readFileSync(dist, "utf8") : "");
}
const getMap = <K, V>(m: Map<string, Map<K, V>>, k: string) => m.get(k) ?? m.set(k, new Map()).get(k)!;
async function readJson(
  req: IncomingMessage,
  maxBytes = MAX_POST_BYTES,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413 }> {
  const cl = Number(req.headers["content-length"]);
  if (Number.isFinite(cl) && cl > maxBytes) {
    req.resume();
    return { ok: false, status: 413 };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.byteLength;
    if (size > maxBytes) {
      req.resume();
      return { ok: false, status: 413 };
    }
    chunks.push(buf);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"), stripProto);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, status: 400 };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400 };
  }
}
const push = (socks: Iterable<WebSocket>, msg: unknown, skip?: WebSocket) => {
  const w = JSON.stringify(msg);
  for (const ws of socks) if (ws !== skip && ws.readyState === 1) ws.send(w);
};
const send = (res: ServerResponse, s: number, ct: string, body?: Uint8Array | string) =>
  res.writeHead(s, { "content-type": ct }).end(body);
const closeAsync = (x: { close: (cb: () => void) => void }) => new Promise<void>((r) => x.close(() => r()));

export async function startLocalLivePageServer(
  readStatic: (urlPath: string) => Promise<{ status: number; contentType?: string; body?: Uint8Array | string }>,
  options: { players?: 1 | 2; cspBase: string },
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const kv = new Map<string, unknown>(), kvSocks = new Set<WebSocket>();
  const rooms = new Map<string, Map<WebSocket, RoomMeta>>(), states = new Map<string, Record<string, unknown>>();
  const scores = new Map<string, Map<string, ScoreRow>>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const sdkJs = await loadSdk(), players: 1 | 2 = options.players === 2 ? 2 : 1;
  let port = 0;
  const roster = (rid: string) => {
    const list = [...(rooms.get(rid)?.values() ?? [])]
      .sort((a, b) => (a.joinedAt - b.joinedAt) || a.playerId.localeCompare(b.playerId))
      .map(({ playerId, name, joinedAt }) => ({ playerId, name, joinedAt }));
    return { hostId: list[0]?.playerId ?? null, players: list };
  };
  const server = createServer((req, res) => void (async () => {
    try {
      const m = (req.method ?? "GET").toUpperCase();
      if (port > 0 && req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, "text/plain", "Forbidden");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port || 1}`), p = url.pathname;
      res.setHeader("Content-Security-Policy", `${options.cspBase} ws://127.0.0.1:${port}`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      const json = (s: number, v: unknown) => send(res, s, "application/json; charset=utf-8", JSON.stringify(v));
      if (m === "GET" && p === "/__alook_host") {
        return send(res, 200, "text/html", hostHtml(players));
      }
      if (p === "/_alook/sdk.js" && (m === "GET" || m === "HEAD")) {
        return send(res, 200, "text/javascript; charset=utf-8", m === "HEAD" ? undefined : sdkJs);
      }
      if (p === "/_alook/live/kv" && m === "GET") {
        const k = url.searchParams.get("k");
        return json(200, k === null ? { entries: Object.fromEntries(kv) } : { key: k, value: kv.get(k) ?? null });
      }
      if (p === "/_alook/live/kv" && m === "POST") {
        if (req.headers.origin !== undefined && req.headers.origin !== `http://127.0.0.1:${port}`) {
          return json(403, { error: "Forbidden" });
        }
        const parsed = await readJson(req);
        if (!parsed.ok) return json(parsed.status, { error: parsed.status === 413 ? "Payload too large" : "Invalid" });
        const b = parsed.value, k = typeof b.key === "string" ? b.key : "";
        if (!k) return json(400, { error: "Invalid key" });
        const op = b.op === "del" ? "del" : (b.op === "inc" ? "inc" : "set");
        const val = op === "del" ? kv.delete(k)
          : (op === "inc" ? Number(kv.get(k) ?? 0) + (typeof b.delta === "number" ? b.delta : 1) : (b.value ?? null));
        if (op !== "del") kv.set(k, val);
        if (op !== "del" || val) push(kvSocks, op === "del" ? { t: "kv", op, k } : { t: "kv", op, k, v: val });
        return json(200, op === "del" ? { key: k, deleted: Boolean(val) } : { key: k, value: val });
      }
      if (p === "/_alook/live/scores" && m === "GET") {
        const board = url.searchParams.get("board") || "default";
        const lim = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 20) || 20));
        const entries = [...(scores.get(board)?.values() ?? [])]
          .sort((a, b) => (b.score - a.score) || (a.updatedAt - b.updatedAt)).slice(0, lim);
        return json(200, { board, entries });
      }
      if (p === "/_alook/live/scores" && m === "POST") {
        if (req.headers.origin !== undefined && req.headers.origin !== `http://127.0.0.1:${port}`) {
          return json(403, { error: "Forbidden" });
        }
        const parsed = await readJson(req);
        if (!parsed.ok) return json(parsed.status, { error: parsed.status === 413 ? "Payload too large" : "Invalid" });
        const b = parsed.value;
        if (typeof b.score !== "number" || !Number.isFinite(b.score)) return json(400, { error: "Invalid score" });
        const board = typeof b.board === "string" && b.board ? b.board : "default";
        const pk = String(req.headers["x-alook-vid"] || "local");
        const existingBoard = scores.get(board), prev = existingBoard?.get(pk);
        const name = String(b.name || "Player").slice(0, 32), now = Date.now();
        const metaField = b.meta !== undefined && b.meta !== null ? { meta: b.meta } : {};
        if (!prev) {
          if (!existingBoard || existingBoard.size === 0) {
            if (board !== "default") {
              const customBoards = [...scores.entries()].filter(([k, v]) => k !== "default" && v.size > 0).length;
              if (customBoards >= 4) return json(409, { error: "Board limit (5)", code: "SCORE_LIMIT" });
            }
          } else if (existingBoard.size >= 100) {
            let lowKey: string | null = null, lowRow: ScoreRow | null = null;
            for (const [k, r] of existingBoard) {
              if (!lowRow || r.score < lowRow.score || (r.score === lowRow.score && r.updatedAt > lowRow.updatedAt)) {
                lowKey = k;
                lowRow = r;
              }
            }
            if (lowRow && b.score <= lowRow.score) {
              return json(200, { board, name, score: b.score, ...metaField, updatedAt: now, improved: false });
            }
            if (lowKey !== null) existingBoard.delete(lowKey);
          }
        }
        const map = getMap(scores, board);
        const improved = !prev || b.score > prev.score;
        const row: ScoreRow = improved || b.score === prev.score
          ? {
            name,
            score: improved ? b.score : prev.score,
            updatedAt: improved ? now : prev.updatedAt,
            ...metaField,
          }
          : prev;
        map.set(pk, row);
        return json(200, { board, ...row, improved });
      }
      if (m !== "GET" && m !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        return send(res, 405, "text/plain", "Method Not Allowed");
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(p);
      } catch {
        return send(res, 400, "text/plain", "Bad Request");
      }
      const r = await readStatic(decodedPath);
      send(res, r.status, r.contentType ?? "application/octet-stream", m === "HEAD" ? undefined : r.body);
    } catch { send(res, 500, "text/plain", "Internal Server Error"); }
  })());
  server.on("upgrade", (req, socket, head) => {
    const host = `127.0.0.1:${port}`, origin = req.headers.origin;
    if (!port || req.headers.host !== host || (origin !== undefined && origin !== `http://${host}`)) {
      return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${host}`);
    } catch {
      socket.destroy();
      return;
    }
    const p = url.pathname;
    if (p !== "/_alook/live/kv/ws" && p !== "/_alook/live/room/ws") return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (p === "/_alook/live/kv/ws") {
        kvSocks.add(ws);
        ws.send(JSON.stringify({ t: "all", entries: Object.fromEntries(kv) }));
        ws.on("message", (d) => { if (String(d) === "ping") ws.send("pong"); });
        return void ws.on("close", () => kvSocks.delete(ws));
      }
      const rid = url.searchParams.get("room") || "main", map = getMap(rooms, rid);
      const rawMp = url.searchParams.get("maxPlayers");
      const reqMax = rawMp && /^-?\d+$/.test(rawMp) ? Math.min(16, Math.max(1, +rawMp)) : 16;
      const roomCap = map.size ? Math.min(...[...map.values()].map((m) => m.maxPlayers)) : reqMax;
      if (map.size >= roomCap) {
        ws.send(JSON.stringify({ t: "error", code: "ROOM_FULL", message: "Room is full" }));
        return void ws.close(4005, "Room is full");
      }
      const name = (url.searchParams.get("name") || "Player").slice(0, 32);
      const meta: RoomMeta = {
        playerId: `p_${randomBytes(6).toString("hex")}`, name, joinedAt: Date.now(), maxPlayers: roomCap,
      };
      map.set(ws, meta);
      const r = roster(rid), state = states.get(rid) ?? {};
      ws.send(JSON.stringify({ t: "welcome", roomId: rid, playerId: meta.playerId, ...r, state }));
      push(map.keys(), { t: "players", roomId: rid, ...r }, ws);
      ws.on("message", (raw) => {
        const txt = String(raw);
        if (txt === "ping") return ws.send("pong");
        let f: { t?: string; type?: string; payload?: unknown; patch?: Record<string, unknown> } | null = null;
        try { f = JSON.parse(txt, stripProto); } catch { return; }
        if (f?.t === "send" && typeof f.type === "string") {
          const msg = { t: "msg", roomId: rid, from: meta.playerId, type: f.type, payload: f.payload ?? null };
          push(map.keys(), msg, ws);
        } else if (f?.t === "setState" && f.patch && typeof f.patch === "object" && !Array.isArray(f.patch)) {
          const next = { ...(states.get(rid) ?? {}), ...f.patch };
          states.set(rid, next);
          push(map.keys(), { t: "state", roomId: rid, from: meta.playerId, state: next });
        }
      });
      ws.on("close", () => {
        map.delete(ws);
        if (map.size > 0) push(map.keys(), { t: "players", roomId: rid, ...roster(rid) });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
  const close = async () => {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections?.();
    await Promise.all([closeAsync(wss), closeAsync(server)]);
  };
  return { server, port, close };
}
