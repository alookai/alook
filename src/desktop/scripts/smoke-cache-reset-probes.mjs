import {
  FRAGMENT,
  LS_VALUE,
  TRAPPED_SHELL_HTML,
  TRAP_CACHE,
} from "./smoke-cache-reset-server.mjs";

export const REFETCH_ONLINE_SCRIPT =
  "window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus'));";

export function buildProbeScript(probeId) {
  const encodedId = JSON.stringify(probeId);
  return `(async () => {
  const probeId = ${encodedId};
  const withTimeout = (promise, ms = 1500) => Promise.race([
    Promise.resolve(promise).then((value) => ({ ok: true, value }), () => ({ ok: false, timedOut: false })),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, timedOut: true }), ms)),
  ]);
  const askWorker = async (worker) => {
    if (!worker) return null;
    return await new Promise((resolve) => {
      const ch = new MessageChannel();
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ch.port1.close(); ch.port2.close(); } catch {}
        resolve(val);
      };
      const timer = setTimeout(() => done(null), 500);
      ch.port1.onmessage = (e) => done(e.data ?? null);
      try { worker.postMessage({ type: "alook:worker-version" }, [ch.port2]); } catch { done(null); }
    });
  };
  let regCount = 0;
  let controllerVersion = null;
  let controllerScriptURL = null;
  let activeWorkerVersion = null;
  let installingState = null;
  let waitingState = null;
  let activeState = null;
  let hasController = false;
  let swProbeTimedOut = false;
  if ("serviceWorker" in navigator) {
    try {
      const regsRes = await withTimeout(navigator.serviceWorker.getRegistrations());
      if (regsRes.ok) regCount = regsRes.value.length;
      else swProbeTimedOut = true;
      const ctrl = navigator.serviceWorker.controller;
      hasController = Boolean(ctrl);
      controllerScriptURL = ctrl ? ctrl.scriptURL : null;
      controllerVersion = await askWorker(ctrl);
      const regRes = await withTimeout(navigator.serviceWorker.getRegistration("/"));
      if (regRes.ok) {
        const rootReg = regRes.value;
        if (rootReg) {
          installingState = rootReg.installing ? rootReg.installing.state : null;
          waitingState = rootReg.waiting ? rootReg.waiting.state : null;
          activeState = rootReg.active ? rootReg.active.state : null;
          if (rootReg.active) {
            activeWorkerVersion = rootReg.active === ctrl ? controllerVersion : await askWorker(rootReg.active);
          }
        }
      } else {
        swProbeTimedOut = true;
      }
    } catch {
      swProbeTimedOut = true;
    }
  }
  let cacheKeys = null;
  let cachesTimedOut = false;
  if ("caches" in window) {
    try {
      const keysRes = await withTimeout(caches.keys());
      if (keysRes.ok) cacheKeys = keysRes.value;
      else cachesTimedOut = true;
    } catch {
      cachesTimedOut = true;
    }
  } else {
    cacheKeys = [];
  }
  const meta = document.querySelector('meta[name="alook-web-build"]');
  let buildId = meta ? meta.getAttribute("content") : null;
  let buildIdSource = buildId ? "meta" : null;
  if (!buildId) {
    const scriptRoot = document.head && typeof document.head.querySelectorAll === "function"
      ? document.head
      : typeof document.querySelectorAll === "function"
        ? document
        : null;
    if (scriptRoot) {
      for (const script of Array.from(scriptRoot.querySelectorAll("script"))) {
        const text = script && typeof script.textContent === "string" ? script.textContent : "";
        if (!text.includes("alook:business-schema-update-attempt")) continue;
        const match = /\\blet\\s+B="([a-zA-Z0-9_-]{1,128})"/.exec(text);
        if (match) {
          buildId = match[1];
          buildIdSource = "boot-script";
          break;
        }
      }
    }
  }
  const bodyText = (document.body && document.body.innerText) || "";
  const overlayEl = document.querySelector('[data-testid="business-schema-update"]');
  const tryAgainVisible = Boolean(
    overlayEl && Array.from(overlayEl.querySelectorAll("button")).some((btn) =>
      /try again|retry/i.test(btn.textContent || ""),
    ),
  ) || Array.from(document.querySelectorAll("button")).some((btn) =>
    /try again/i.test(btn.textContent || ""),
  );
  let ls = null;
  try { ls = localStorage.getItem("alook_ls"); } catch {}
  await fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe",
      probeId,
      buildId,
      buildIdSource,
      readyState: typeof document.readyState === "string" ? document.readyState : null,
      hydrated: Boolean(window.__ALOOK_HYDRATED__),
      controllerVersion,
      controllerScriptURL,
      activeWorkerVersion,
      installingState,
      waitingState,
      activeState,
      hasController,
      regCount,
      swProbeTimedOut,
      cacheKeys,
      cachesTimedOut,
      cookie: document.cookie,
      ls,
      overlayVisible: Boolean(overlayEl),
      failedTextVisible: bodyText.includes("Couldn't finish updating") || bodyText.includes("Couldn't update this page"),
      tryAgainVisible,
      href: location.href,
      hash: location.hash,
      visibilityState: document.visibilityState,
    }),
  });
})().catch((err) => {
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe-error", probeId: ${encodedId}, message: String(err) }),
  }).catch(() => {});
});`;
}

export function buildSeedLsScript() {
  return `(() => {
  localStorage.setItem("alook_ls", ${JSON.stringify(LS_VALUE)});
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "probe", probeId: "action:seed-ls", ls: localStorage.getItem("alook_ls") }),
  }).catch(() => {});
})();`;
}

export function buildClickAppUpdateReloadScript() {
  return `(async () => {
  const findReload = () => {
    const popover = document.querySelector('[data-testid="community-server-rail-daemon-update-popover"]');
    if (!popover) return null;
    return Array.from(popover.querySelectorAll("button")).find((btn) =>
      /^\\s*reload\\s*$/i.test(btn.textContent || ""),
    ) ?? null;
  };
  let reloadBtn = findReload();
  let badgeLabel = null;
  if (!reloadBtn) {
    let badge = document.querySelector('[data-testid="daemon-update-badge"]');
    for (let i = 0; i < 20 && !badge; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      badge = document.querySelector('[data-testid="daemon-update-badge"]');
    }
    if (badge) {
      badgeLabel = badge.getAttribute("aria-label") || (badge.textContent || "").trim();
      badge.click();
      for (let i = 0; i < 20 && !reloadBtn; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        reloadBtn = findReload();
      }
    }
  }
  if (reloadBtn) {
    const reloadText = (reloadBtn.textContent || "").trim();
    reloadBtn.click();
    await fetch("/__smoke/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "probe",
        probeId: "action:click-app-update-reload",
        mode: "legacy-app-update-panel",
        badgeLabel,
        reloadText,
      }),
    });
    return;
  }
  // Phase 2 PrevRelease removed AppUpdatePanel; trigger the real zero-click resume/reopen path.
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("online"));
  await fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe",
      probeId: "action:click-app-update-reload",
      mode: "phase2-resume-reopen",
      badgeLabel,
      reloadText: null,
    }),
  });
})().catch((err) => {
  fetch("/__smoke/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event: "probe-error",
      probeId: "action:click-app-update-reload",
      message: String(err),
    }),
  }).catch(() => {});
});`;
}

export function buildArmTrapFragmentScript(reportId, stepTimeoutMs = 4_000) {
  const encodedId = JSON.stringify(reportId);
  const timeoutMs = Number(stepTimeoutMs) > 0 ? Number(stepTimeoutMs) : 4_000;
  return `(async () => {
  let stage = "init";
  const stepTimeout = (promise, ms = ${timeoutMs}) => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timed out at stage=" + stage + " after " + ms + "ms"));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        if (typeof clearTimeout === "function") clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (typeof clearTimeout === "function") clearTimeout(timer);
        reject(err);
      },
    );
  });
  const waitWorkerActivated = (reg, ms = ${timeoutMs}) => new Promise((resolve, reject) => {
    if (!reg) { resolve(); return; }
    const pending = reg.installing || reg.waiting;
    if (!pending) {
      if (!reg.active || reg.active.state === "activated") { resolve(); return; }
      if (reg.active.state === "redundant") { reject(new Error("trap worker became redundant")); return; }
    }
    const target = pending || reg.active;
    if (!target || target.state === "activated") { resolve(); return; }
    if (target.state === "redundant") { reject(new Error("trap worker became redundant")); return; }
    let settled = false;
    const cleanup = () => {
      if (typeof clearTimeout === "function") clearTimeout(timer);
      if (typeof target.removeEventListener === "function") target.removeEventListener("statechange", onStateChange);
    };
    const onStateChange = () => {
      if (settled) return;
      if (target.state === "activated") {
        settled = true; cleanup(); resolve();
      } else if (target.state === "redundant") {
        settled = true; cleanup(); reject(new Error("trap worker became redundant"));
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true; cleanup();
      reject(new Error("timed out at stage=" + stage + " after " + ms + "ms"));
    }, ms);
    if (typeof target.addEventListener === "function") {
      target.addEventListener("statechange", onStateChange);
      onStateChange();
    } else {
      settled = true; cleanup(); resolve();
    }
  });
  try {
    if (!("serviceWorker" in navigator)) throw new Error("serviceWorker unavailable");
    const existingCtrl = navigator.serviceWorker.controller;
    if (!(existingCtrl && existingCtrl.scriptURL && existingCtrl.scriptURL.endsWith("/trap-sw.js"))) {
      stage = "register";
      const reg = await stepTimeout(navigator.serviceWorker.register("/trap-sw.js", { scope: "/", updateViaCache: "none" }));
      stage = "activate";
      await waitWorkerActivated(reg);
      for (let i = 0; i < 60; i += 1) {
        const ctrl = navigator.serviceWorker.controller;
        if (ctrl && ctrl.scriptURL && ctrl.scriptURL.endsWith("/trap-sw.js")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    stage = "cache-open";
    const cache = await stepTimeout(caches.open(${JSON.stringify(TRAP_CACHE)}));
    stage = "cache-put";
    await stepTimeout(cache.put("/c/me/bots", new Response(${JSON.stringify(TRAPPED_SHELL_HTML)}, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })));
    stage = "report";
    const reportRes = await stepTimeout(fetch("/__smoke/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "probe", probeId: ${encodedId} }),
    }));
    if (reportRes && reportRes.ok === false) {
      throw new Error("report HTTP " + reportRes.status);
    }
    location.assign("/c/me/bots?trap=1${FRAGMENT}");
  } catch (err) {
    fetch("/__smoke/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "probe-error", probeId: ${encodedId}, stage, message: String(err) }),
    }).catch(() => {});
  }
})();`;
}
