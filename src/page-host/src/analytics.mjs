import pageHostPkg from "../package.json" with { type: "json" };

export function recordPageHostAnalytics(
  env,
  { name, surface = "", target = "", outcome = "ok", errorCode = "", durationMs = 0, extraDoubles = [] },
) {
  try {
    const dataset = env?.ANALYTICS;
    if (!dataset || typeof dataset.writeDataPoint !== "function") return false;
    const clampedDuration = Number.isFinite(durationMs) && durationMs > 0 ? Math.min(durationMs, 86_400_000) : 0;
    const extras = extraDoubles.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
    dataset.writeDataPoint({
      indexes: [`operation:${name}:api`.slice(0, 96)],
      blobs: ["operation", name, "", "api", "server", pageHostPkg.version, surface, target, outcome, errorCode, ""],
      doubles: [clampedDuration, 1, ...extras],
    });
    return true;
  } catch {
    return false;
  }
}

export function finishPageHostAnalytics(env, startedAt, op, surface, res, extraDoubles = []) {
  const cacheTarget = (res.headers.get("x-alook-cache") ?? "").toLowerCase();
  const isError = op === "page_host.import" ? res.status >= 400 : res.status >= 500;
  recordPageHostAnalytics(env, {
    name: op,
    surface,
    target: cacheTarget,
    outcome: isError ? "error" : "ok",
    errorCode: res.status >= 400 ? `http_${res.status}` : "",
    durationMs: Date.now() - startedAt,
    extraDoubles,
  });
  return res;
}
