export const ALOOK_PAGE_SDK_JS = `(function(){
  if (window.alook && window.alook.__v === 1) return;
  var CH = "alook-page-v1", KV = "/_alook/live/kv", ROOM = "/_alook/live/room/ws", SCORES = "/_alook/live/scores";
  var seq = 0, pending = new Map(), readyP = null, vid = null;
  var kvSubs = new Set(), kvConn = null, kvSnap = null, ticket = null, refreshP = null;
  var roomSubs = new Set(), roomConn = null, roomGen = 0, enc = encodeURIComponent;
  var lastSurfaceBg = undefined;
  var RGB_C =
    /^rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}(?:\\s*,\\s*((?:\\d+(?:\\.\\d+)?|\\.\\d+)%?))?\\s*\\)$/i;
  var RGB_S =
    /^rgba?\\(\\s*\\d{1,3}\\s+\\d{1,3}\\s+\\d{1,3}(?:\\s*\\/\\s*((?:\\d+(?:\\.\\d+)?|\\.\\d+)%?))?\\s*\\)$/i;
  function isOpaqueColor(c) {
    if (typeof c !== "string") return false;
    var s = c.trim();
    if (!s || s.length > 64 || s === "transparent") return false;
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(s)) return true;
    var m = RGB_C.exec(s) || RGB_S.exec(s);
    if (!m) return false;
    if (m[1] === undefined) return true;
    var a = m[1].endsWith("%") ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
    return Number.isFinite(a) && a >= 0.9;
  }
  function sampleSurfaceColor() {
    try {
      if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
      var readBg = function(el) {
        if (!el) return null;
        var cs = getComputedStyle(el);
        return cs && isOpaqueColor(cs.backgroundColor) ? cs.backgroundColor.trim() : null;
      };
      var bg = readBg(document.body) || readBg(document.documentElement);
      if (bg) return bg;
      var first = document.body && document.body.firstElementChild;
      if (first && typeof first.getBoundingClientRect === "function") {
        var r = first.getBoundingClientRect();
        var vw = window.innerWidth || 0;
        if (vw > 0 && r.top <= 4 && r.bottom >= 40 && r.height >= 40 && r.width >= vw * 0.9) {
          bg = readBg(first);
          if (bg) return bg;
        }
      }
      var meta = document.querySelector && document.querySelector('meta[name="theme-color"]');
      var mc = meta && meta.getAttribute("content");
      return isOpaqueColor(mc) ? mc.trim() : null;
    } catch (_) {
      return null;
    }
  }
  function notifyFrameReady() {
    if (!window.parent || window.parent === window) return;
    lastSurfaceBg = sampleSurfaceColor();
    var msg = { channel: CH, event: "frame.ready" };
    if (lastSurfaceBg !== null) msg.backgroundColor = lastSurfaceBg;
    try { window.parent.postMessage(msg, "*"); } catch (_) {}
  }
  function notifyFrameTheme() {
    if (!window.parent || window.parent === window) return;
    var next = sampleSurfaceColor();
    if (next === lastSurfaceBg) return;
    lastSurfaceBg = next;
    var msg = { channel: CH, event: "frame.theme", backgroundColor: next };
    try { window.parent.postMessage(msg, "*"); } catch (_) {}
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", notifyFrameReady, { once: true });
    } else {
      notifyFrameReady();
    }
    if (document.readyState !== "complete") {
      window.addEventListener("load", notifyFrameTheme, { once: true });
    }
  }
  function makeErr(p) {
    var e = new Error((p && p.message) || "Alook request failed");
    if (p && p.code) e.code = p.code;
    if (p && p.opensAt !== undefined) e.opensAt = p.opensAt;
    if (p && p.retryAfterSec !== undefined) e.retryAfterSec = p.retryAfterSec;
    return e;
  }
  function call(method, params) {
    if (!window.parent || window.parent === window) {
      return Promise.reject(makeErr({ code: "NO_HOST", message: "Open this page inside Alook" }));
    }
    var id = "r" + (++seq);
    return new Promise(function(resolve, reject) {
      var timer = method === "send" ? null : setTimeout(function() {
        if (!pending.delete(id)) return;
        reject(makeErr({ code: "TIMEOUT", message: "Host timed out" }));
      }, 15000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      window.parent.postMessage({ channel: CH, id: id, method: method, params: params || {} }, "*");
    });
  }
  window.addEventListener("message", function(ev) {
    if (ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || typeof m !== "object" || m.channel !== CH) return;
    var entry = typeof m.id === "string" && pending.get(m.id);
    if (!entry) return;
    pending.delete(m.id);
    if (entry.timer !== null) clearTimeout(entry.timer);
    if (m.ok) entry.resolve(m.result); else entry.reject(makeErr(m.error));
  });
  function ready() {
    return readyP || (readyP = call("init", {}).then(function(r) {
      if (r && typeof r.liveTicket === "string") ticket = r.liveTicket;
      if (r && typeof r.vid === "string" && r.vid) vid = r.vid;
      if (r && typeof r === "object") { var out = Object.assign({}, r); delete out.vid; return out; }
      return r;
    }).catch(function(e) { readyP = null; throw e; }));
  }
  function getTicket(force) {
    return ready().then(function(info) {
      if (!info || !info.isLive) throw makeErr({ code: "NOT_LIVE", message: "Live mode is not enabled" });
      if (!force && ticket) return ticket;
      return refreshP || (refreshP = call("live.ticket", {}).then(function(res) {
        refreshP = null;
        if (!res || !res.liveTicket) throw makeErr({ code: "NOT_LIVE", message: "Live ticket unavailable" });
        return (ticket = res.liveTicket);
      }).catch(function(err) { refreshP = null; throw err; }));
    });
  }
  function liveFetch(path, payload, retried, withVid) {
    return getTicket(Boolean(retried)).then(function(t) {
      var headers = { authorization: "Bearer " + t };
      if (withVid && vid) headers["x-alook-vid"] = vid;
      var init = { method: payload ? "POST" : "GET", credentials: "omit", headers: headers };
      if (payload) { headers["content-type"] = "application/json"; init.body = JSON.stringify(payload); }
      return fetch(path, init).then(function(res) {
        if (res.status === 401 && !retried) return liveFetch(path, payload, true, withVid);
        return res.json().catch(function() { return {}; }).then(function(b) {
          if (res.ok) return b;
          throw makeErr({
            code: b.code || (res.status === 429 ? "QUOTA_EXCEEDED" : "LIVE_ERROR"),
            message: b.error || ("HTTP " + res.status), opensAt: b.opensAt, retryAfterSec: b.retryAfterSec,
          });
        });
      });
    });
  }
  function applyKvSnap(m) {
    if (m.t === "all") kvSnap = m.entries && typeof m.entries === "object" ? Object.assign({}, m.entries) : {};
    else if (kvSnap && m.k !== "__proto__" && m.k !== "constructor" && m.k !== "prototype") {
      if (m.op === "del") delete kvSnap[m.k]; else kvSnap[m.k] = m.v;
    }
  }
  function openLiveWs(path, suffix, o) {
    var ws = null, closed = false, attempt = 0, pingT = null, retryT = null, loc = window.location;
    var base = (loc && loc.protocol === "http:" ? "ws:" : "wss:") + "//" + (loc ? loc.host : "") + path;
    var clearT = function() { clearInterval(pingT); clearTimeout(retryT); pingT = retryT = null; };
    function connect(tok) {
      if (closed || (o.alive && !o.alive())) return;
      var sock = ws = new WebSocket(base + "?ticket=" + enc(tok) + suffix);
      sock.addEventListener("open", function() {
        pingT = setInterval(function() { if (sock.readyState === 1) try { sock.send("ping"); } catch (_) {} }, 25000);
      });
      sock.addEventListener("message", function(ev) {
        if (ev.data === "pong") return;
        var m;
        try { m = JSON.parse(ev.data); } catch (_) { return; }
        if (m && typeof m.t === "string") { attempt = 0; o.onMsg(m); }
      });
      sock.addEventListener("close", function(ev) {
        clearT();
        if (ws === sock) ws = null;
        var c = ev && typeof ev.code === "number" ? ev.code : 1006;
        if (o.onClose && o.onClose(c, ev) === false) { closed = true; return; }
        var stop = closed || c === 4002 || c === 4003 || c === 4004 || c === 4005 || c === 4006
          || c === 1008 || c === 1009 || attempt >= 8;
        if (stop || (o.alive && !o.alive())) { closed = true; o.onDrop && o.onDrop(c, ev); return; }
        retryT = setTimeout(function() {
          retryT = null;
          getTicket(true).then(connect).catch(function() { closed = true; o.onDrop && o.onDrop(c, ev); });
        }, Math.min(5000, 500 * Math.pow(2, attempt++)));
      });
    }
    var conn = {
      send: function(obj) {
        if (!ws || ws.readyState !== 1) return false;
        try { ws.send(JSON.stringify(obj)); return true; } catch (_) { return false; }
      },
      close: function(r) {
        closed = true;
        clearT();
        if (ws) try { ws.close(1000, r || "close"); } catch (_) {}
        ws = null;
      },
    };
    connect(o.token);
    return conn;
  }
  function ensureKvWs() {
    if (kvConn || kvSubs.size === 0) return;
    getTicket(false).then(function(t) {
      if (kvConn || kvSubs.size === 0) return;
      var conn = openLiveWs(KV + "/ws", "", {
        token: t, alive: function() { return kvSubs.size > 0; },
        onMsg: function(m) {
          if (m.t !== "all" && m.t !== "kv") return;
          applyKvSnap(m);
          var p = m.t === "all" ? { type: "all", entries: Object.assign({}, kvSnap) }
            : { type: "kv", op: m.op, key: m.k, value: m.v };
          kvSubs.forEach(function(fn) { try { fn(p); } catch (_) {} });
        },
        onClose: function() { kvSnap = null; },
        onDrop: function() { if (kvConn === conn) kvConn = null; },
      });
      kvConn = conn;
    }).catch(function() {});
  }
  function kvSub(cb) {
    if (typeof cb !== "function") return function() {};
    kvSubs.add(cb);
    if (kvConn && kvSnap !== null) {
      var snap = Object.assign({}, kvSnap);
      Promise.resolve().then(function() {
        if (kvSubs.has(cb)) try { cb({ type: "all", entries: snap }); } catch (_) {}
      });
    } else ensureKvWs();
    return function() {
      kvSubs.delete(cb);
      if (kvSubs.size === 0 && kvConn) { kvSnap = null; kvConn.close("unsub"); kvConn = null; }
    };
  }
  function emitRoom(p) { roomSubs.forEach(function(fn) { try { fn(p); } catch (_) {} }); }
  function roomLeave() {
    roomGen += 1;
    if (roomConn) { var c = roomConn; roomConn = null; c.close("leave"); }
  }
  function qs(o, keys) {
    return keys.filter(function(k) { return o && o[k] !== undefined; })
      .map(function(k) { return k + "=" + enc(String(o[k])); }).join("&");
  }
  function connectRoom(q, gen, force, retried) {
    return getTicket(force).then(function(t) {
      if (gen !== roomGen) throw makeErr({ code: "ROOM_CANCELLED", message: "Room join cancelled" });
      return new Promise(function(resolve, reject) {
        var settled = false, lastErr = null, conn;
        conn = openLiveWs(ROOM, q ? "&" + q : "", {
          token: t,
          onMsg: function(m) {
            var p = m.t === "msg"
              ? { type: "msg", roomId: m.roomId, from: m.from, event: m.type, payload: m.payload }
              : Object.assign({ type: m.t }, m);
            if ((m.t === "error" || m.t === "quota") && !settled) lastErr = m;
            if (m.t === "welcome" && !settled) {
              settled = true;
              resolve({ roomId: m.roomId, playerId: m.playerId, hostId: m.hostId, players: m.players, state: m.state });
            }
            emitRoom(p);
          },
          onClose: function(c, ev) {
            if (settled) return;
            settled = true;
            if (roomConn === conn) roomConn = null;
            if (c === 1006 && !retried && gen === roomGen) {
              connectRoom(q, gen, true, true).then(resolve, reject);
              return false;
            }
            var code = (lastErr && lastErr.code)
              || (c === 4002 ? "QUOTA_EXCEEDED" : c === 4005 ? "ROOM_FULL" : c === 4006 ? "ROOM_LIMIT" : "ROOM_CLOSED");
            var msg = (lastErr && lastErr.message) || (ev && ev.reason) || ("Closed " + c);
            reject(makeErr({
              code: code, message: msg,
              opensAt: lastErr ? lastErr.opensAt : undefined,
              retryAfterSec: lastErr ? lastErr.retryAfterSec : undefined,
            }));
            return false;
          },
          onDrop: function(c, ev) {
            if (roomConn !== conn) return;
            roomConn = null;
            if (settled) emitRoom({ type: "closed", code: c, reason: (ev && ev.reason) || "" });
          },
        });
        roomConn = conn;
      });
    });
  }
  function roomJoin(opts) {
    roomLeave();
    return connectRoom(qs(opts, ["room", "name", "maxPlayers"]), roomGen, false, false);
  }
  var kvW = function(body) { return liveFetch(KV, body).then(function(d) { return d.value; }); };
  window.alook = Object.freeze({
    __v: 1, ready: ready,
    send: function(opts) { return call("send", { text: typeof opts === "string" ? opts : (opts && opts.text) }); },
    kv: Object.freeze({
      get: function(k) {
        return liveFetch(k === undefined ? KV : KV + "?k=" + enc(String(k)))
          .then(function(d) { return k === undefined ? (d.entries || {}) : d.value; });
      },
      set: function(k, v) { return kvW({ op: "set", key: String(k), value: v }); },
      inc: function(k, d) { return kvW({ op: "inc", key: String(k), delta: d === undefined ? 1 : d }); },
      delete: function(k) {
        return liveFetch(KV, { op: "del", key: String(k) }).then(function(d) { return Boolean(d.deleted); });
      },
      subscribe: kvSub, watch: kvSub,
    }),
    room: Object.freeze({
      join: roomJoin, leave: roomLeave,
      send: function(t, p) { return roomConn ? roomConn.send({ t: "send", type: String(t), payload: p }) : false; },
      setState: function(patch) { return roomConn ? roomConn.send({ t: "setState", patch: patch }) : false; },
      onEvent: function(cb) {
        if (typeof cb !== "function") return function() {};
        roomSubs.add(cb);
        return function() { roomSubs.delete(cb); };
      },
    }),
    scores: Object.freeze({
      submit: function(score, o) {
        return liveFetch(SCORES, Object.assign({}, o, { score: score }), false, true);
      },
      top: function(o) {
        var q = qs(o, ["board", "limit"]);
        return liveFetch(q ? SCORES + "?" + q : SCORES).then(function(d) { return d.entries || []; });
      },
    }),
  });
})();
`;