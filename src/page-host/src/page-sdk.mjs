export const ALOOK_PAGE_SDK_JS = `(function(){
  if (window.alook && window.alook.__v === 1) return;
  var CH = "alook-page-v1", KV = "/_alook/live/kv", seq = 0, pending = new Map(), listeners = new Set(), readyP = null;
  var kvSubs = new Set(), kvConn = null, kvSnap = null, ticket = null, refreshP = null;
  function makeErr(p) {
    var e = new Error((p && p.message) || "Alook request failed");
    if (p && p.code) e.code = p.code;
    if (p && p.current !== undefined) e.current = p.current;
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
    if (m.event === "state.changed" && m.data) {
      listeners.forEach(function(fn) { try { fn(m.data); } catch (_) {} });
      return;
    }
    var entry = typeof m.id === "string" && pending.get(m.id);
    if (!entry) return;
    pending.delete(m.id);
    if (entry.timer !== null) clearTimeout(entry.timer);
    if (m.ok) entry.resolve(m.result); else entry.reject(makeErr(m.error));
  });
  function ready() {
    return readyP || (readyP = call("init", {}).then(function(r) {
      if (r && typeof r.liveTicket === "string") ticket = r.liveTicket;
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
  function liveFetch(path, payload, retried) {
    return getTicket(Boolean(retried)).then(function(t) {
      var headers = { authorization: "Bearer " + t };
      var init = { method: payload ? "POST" : "GET", credentials: "omit", headers: headers };
      if (payload) { headers["content-type"] = "application/json"; init.body = JSON.stringify(payload); }
      return fetch(path, init).then(function(res) {
        if (res.status === 401 && !retried) return liveFetch(path, payload, true);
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
    if (m.t === "all") {
      kvSnap = m.entries && typeof m.entries === "object" ? Object.assign({}, m.entries) : {};
      return;
    }
    if (!kvSnap || m.k === "__proto__" || m.k === "constructor" || m.k === "prototype") return;
    if (m.op === "del") delete kvSnap[m.k];
    else kvSnap[m.k] = m.v;
  }
  function ensureKvWs() {
    if (kvConn || kvSubs.size === 0) return;
    getTicket(false).then(function(t) {
      if (kvConn || kvSubs.size === 0) return;
      var ws = null, closed = false, attempt = 0, pingT = null, retryT = null, loc = window.location;
      var base = (loc && loc.protocol === "http:" ? "ws:" : "wss:") + "//" + (loc ? loc.host : "") + KV + "/ws?ticket=";
      var clearT = function() {
        clearInterval(pingT);
        clearTimeout(retryT);
        pingT = retryT = null;
      };
      function connect(tok) {
        if (closed || kvSubs.size === 0) return;
        var sock = ws = new WebSocket(base + encodeURIComponent(tok));
        sock.addEventListener("open", function() {
          pingT = setInterval(function() { if (sock.readyState === 1) try { sock.send("ping"); } catch (_) {} }, 25000);
        });
        sock.addEventListener("message", function(ev) {
          if (ev.data === "pong") return;
          var m;
          try { m = JSON.parse(ev.data); } catch (_) { return; }
          if (!m || (m.t !== "all" && m.t !== "kv")) return;
          attempt = 0;
          applyKvSnap(m);
          var p = m.t === "all"
            ? { type: "all", entries: Object.assign({}, kvSnap) }
            : { type: "kv", op: m.op, key: m.k, value: m.v };
          kvSubs.forEach(function(fn) { try { fn(p); } catch (_) {} });
        });
        sock.addEventListener("close", function(ev) {
          clearT();
          kvSnap = null;
          if (ws === sock) ws = null;
          var c = ev && typeof ev.code === "number" ? ev.code : 1006;
          if (closed || c === 4002 || c === 4003 || c === 4004 || kvSubs.size === 0 || attempt >= 8) {
            closed = true;
            if (kvConn === conn) kvConn = null;
            return;
          }
          retryT = setTimeout(function() {
            retryT = null;
            getTicket(true).then(connect).catch(function() {
              closed = true;
              if (kvConn === conn) kvConn = null;
            });
          }, Math.min(5000, 500 * Math.pow(2, attempt++)));
        });
      }
      var conn = {
        close: function() {
          closed = true;
          kvSnap = null;
          clearT();
          if (ws) try { ws.close(1000, "unsub"); } catch (_) {}
          ws = null;
        },
      };
      kvConn = conn;
      connect(t);
    }).catch(function() {});
  }
  function kvSub(cb) {
    if (typeof cb !== "function") return function() {};
    kvSubs.add(cb);
    if (kvConn && kvSnap !== null) {
      var snap = Object.assign({}, kvSnap);
      Promise.resolve().then(function() {
        if (kvSubs.has(cb)) {
          try { cb({ type: "all", entries: snap }); } catch (_) {}
        }
      });
    } else {
      ensureKvWs();
    }
    return function() {
      kvSubs.delete(cb);
      if (kvSubs.size === 0 && kvConn) {
        kvConn.close();
        kvConn = null;
      }
    };
  }
  var kvW = function(body) { return liveFetch(KV, body).then(function(d) { return d.value; }); };
  window.alook = Object.freeze({
    __v: 1,
    ready: ready,
    state: Object.freeze({
      get: function() { return call("state.get", {}); },
      set: function(val, opts) {
        var o = opts || {};
        return call("state.set", o.replace ? { baseVersion: o.baseVersion, state: val, replace: true } : { baseVersion: o.baseVersion, patch: val });
      },
      onChange: function(cb) {
        if (typeof cb !== "function") return function() {};
        listeners.add(cb);
        return function() { listeners.delete(cb); };
      },
    }),
    send: function(opts) { return call("send", { text: typeof opts === "string" ? opts : (opts && opts.text) }); },
    kv: Object.freeze({
      get: function(k) {
        return liveFetch(k === undefined ? KV : KV + "?k=" + encodeURIComponent(String(k)))
          .then(function(d) { return k === undefined ? (d.entries || {}) : d.value; });
      },
      set: function(k, v) { return kvW({ op: "set", key: String(k), value: v }); },
      inc: function(k, d) { return kvW({ op: "inc", key: String(k), delta: d === undefined ? 1 : d }); },
      delete: function(k) {
        return liveFetch(KV, { op: "del", key: String(k) }).then(function(d) { return Boolean(d.deleted); });
      },
      subscribe: kvSub,
      watch: kvSub,
    }),
  });
})();
`;
