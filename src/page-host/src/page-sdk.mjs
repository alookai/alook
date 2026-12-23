export const ALOOK_PAGE_SDK_JS = `(function(){
  if (window.alook && window.alook.__v === 1) return;
  var CH = "alook-page-v1", seq = 0, pending = new Map(), listeners = new Set(), readyP = null;
  function makeErr(p) {
    var e = new Error((p && p.message) || "Alook request failed");
    if (p && p.code) e.code = p.code;
    if (p && p.current !== undefined) e.current = p.current;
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
  window.alook = Object.freeze({
    __v: 1,
    ready: function() { return readyP || (readyP = call("init", {}).catch(function(e) { readyP = null; throw e; })); },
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
  });
})();
`;
