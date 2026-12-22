#!/usr/bin/env node
import { fileURLToPath } from "node:url";

const DEFAULT_BASE_URL = "http://127.0.0.1:8791";
const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "staging.alook.ai"]);
const FORBIDDEN_PROD_HOSTS = new Set(["alook.ai", "www.alook.ai", "api.alook.ai"]);

export function assertSafeSimulationBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol for simulation target: ${parsed.protocol}`);
  }
  let host = parsed.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (FORBIDDEN_PROD_HOSTS.has(host) || !ALLOWED_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run client-error simulation against non-allowed or production host "${host}". Target local workerd (http://127.0.0.1:8791) or https://staging.alook.ai only.`,
    );
  }
  return parsed.origin;
}

export function parseSimulateCliArgs(argv) {
  let baseUrl = DEFAULT_BASE_URL;
  let burst = 35;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-url") baseUrl = argv[++i];
    else if (arg === "--burst") burst = Number(argv[++i]);
    else if (arg === "--json") json = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (!Number.isInteger(burst) || burst < 1 || burst > 100) {
    throw new Error("burst must be an integer between 1 and 100");
  }
  return { baseUrl: assertSafeSimulationBaseUrl(baseUrl), burst, json };
}

async function postClientErrors(fetchImpl, origin, bodyString, extraHeaders = {}) {
  const res = await fetchImpl(`${origin}/api/client-errors`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: bodyString,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control") ?? "",
    retryAfter: res.headers.get("retry-after") ?? null,
    bodyLength: text.length,
    bodyText: text,
  };
}

async function postRawClientErrors(fetchImpl, origin, bodyString, headers) {
  const res = await fetchImpl(`${origin}/api/client-errors`, {
    method: "POST",
    headers,
    body: bodyString,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control") ?? "",
    retryAfter: res.headers.get("retry-after") ?? null,
    bodyLength: text.length,
    bodyText: text,
  };
}

export async function runClientErrorSimulation(
  { baseUrl = DEFAULT_BASE_URL, burst = 35 } = {},
  fetchImpl = fetch,
) {
  const origin = assertSafeSimulationBaseUrl(baseUrl);
  const scenarios = {};

  // (a) Valid error payload -> 204
  const validRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [
        {
          platform: "web",
          kind: "js_error",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/channel",
          boundary: "window_error",
          name: "TypeError",
          code: "sim_valid",
          message: "Simulated valid client error",
          stack: ["at render (/_next/static/chunks/app.js:10:2)"],
          breadcrumbs: ["route:/c/channel", "vis:visible"],
          state: { swState: "activated", online: true, visibilityState: "visible" },
        },
      ],
    }),
  );
  scenarios.validError = {
    passed: validRes.status === 204 && validRes.cacheControl.includes("no-store") && validRes.bodyLength === 0,
    status: validRes.status,
    cacheControl: validRes.cacheControl,
  };

  // (b) Update-failed & boot_stall payload -> 204
  const updateRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [
        {
          platform: "web",
          kind: "sw_update_failed",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/me",
          boundary: "business_schema_lifecycle",
          name: "Error",
          code: "navigation_stall",
          message: "Business schema update navigation_stall",
          breadcrumbs: ["route:/c/me", "sw:schema_update_start", "sw:navigation_stall"],
          state: {
            swState: "activated",
            online: true,
            visibilityState: "visible",
            recoveryAttempt: 2,
            expectedSchemaVersion: 4,
            availableBuildId: "sim-build-2",
            elapsedMs: 15_000,
            probeReason: "http_error",
            httpStatus: 503,
          },
        },
        {
          platform: "web",
          kind: "boot_stall",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c",
          boundary: "community_boot_stall",
          name: "Error",
          code: "boot_stall",
          message: "Community boot stalled at profile_bootstrap",
          breadcrumbs: ["boot:hydration", "boot:session_check", "boot:profile_bootstrap"],
          state: {
            swState: "activated",
            online: true,
            visibilityState: "visible",
            stallStage: "profile_bootstrap",
            elapsedMs: 10_000,
          },
        },
      ],
    }),
  );
  scenarios.updateFailed = {
    passed: updateRes.status === 204 && updateRes.cacheControl.includes("no-store") && updateRes.bodyLength === 0,
    status: updateRes.status,
    cacheControl: updateRes.cacheControl,
  };

  // (c) >8 KiB oversize -> 413
  const oversizeRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "web", kind: "js_error", message: "x".repeat(9_000) }],
    }),
  );
  scenarios.oversize413 = {
    passed: oversizeRes.status === 413 && oversizeRes.bodyLength === 0,
    status: oversizeRes.status,
  };

  // (e) Zero-leak redaction + unknown-key rejection (run before burst so rate limit does not mask it)
  const rawSecrets = [
    "alice.secret@example.com",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfMSJ9.sig12345678",
    "#target=https://alook.ai/c/channels/s1/c1",
    "#access_token=tok_secret_99",
    "/c/invite/invSecretToken99",
    "/p/pageSecretToken99",
    "/Users/alice/private/app.ts",
    "alook_secret_key_99",
    "192.168.1.42",
    "anon_sim_secret_99",
  ];
  const redactRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [
        {
          platform: "web",
          kind: "react_boundary",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/channels/srv_secret/ch_secret?token=abc#target=https://alook.ai/c/me",
          boundary: "community_chunk_boundary",
          name: "Error",
          message: `Secrets: ${rawSecrets.join(" ")}`,
          stack: ["at render (https://alook.ai/_next/static/chunks/app.js?token=abc#target=1:12:4)"],
          breadcrumbs: ["route:/c/invite/invSecretToken99", "mail:alice.secret@example.com"],
        },
      ],
    }),
  );
  const unknownKeyRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "web", kind: "js_error", userId: "usr_must_reject" }],
    }),
  );
  const leaked = rawSecrets.filter((s) => redactRes.bodyText.includes(s));
  scenarios.redactionZeroLeak = {
    passed: redactRes.status === 204 && unknownKeyRes.status === 400 && leaked.length === 0 && redactRes.bodyLength === 0,
    redactionStatus: redactRes.status,
    unknownKeyStatus: unknownKeyRes.status,
    leakedInResponse: leaked,
  };

  // (f) Phase 1.1 diagnostic payload (UA/browser+os, assetPath, componentStack, digest, cause, ui_load_failed) + strict rejections
  const simUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
  const diagRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [
        {
          platform: "web",
          kind: "chunk_load",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/channel",
          boundary: "window_error",
          name: "ChunkLoadError",
          code: "chunk_resource_error",
          message: "Chunk load (SCRIPT): /_next/static/chunks/app-sim123.js",
          stack: [],
          state: {
            assetPath: "/_next/static/chunks/app-sim123.js",
            online: true,
          },
        },
        {
          platform: "web",
          kind: "react_boundary",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/channel",
          boundary: "community_chunk_boundary",
          name: "TypeError",
          code: "render_crash",
          message: "Cannot read properties of undefined",
          stack: ["at MessageRow (/_next/static/chunks/app.js:42:7)"],
          componentStack: ["at MessageRow", "at MessageList", "at ChannelRoute"],
          state: {
            digest: "NEXT_DIGEST_SIM_1",
            cause: "ApiError(502): upstream gateway error",
          },
        },
        {
          platform: "web",
          kind: "ui_load_failed",
          appVersion: "0.1.110",
          webBuildId: "sim-build-1",
          schemaVersion: 3,
          surface: "/c/channel",
          boundary: "conversation_resolution_error:channel_metadata",
          name: "ApiError",
          code: "load_failed",
          message: "Something went wrong",
          stack: [],
          state: {
            httpStatus: 503,
            endpoint: "/api/community/channels/:id",
            online: true,
          },
        },
      ],
    }),
    {
      "User-Agent": simUserAgent,
      "Sec-CH-UA": '"Google Chrome";v="134", "Chromium";v="134"',
      "Sec-CH-UA-Platform": '"macOS"',
    },
  );
  const spoofBrowserRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "web", kind: "js_error", browser: "chrome/134" }],
    }),
  );
  const badAssetPathRes = await postClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "web", kind: "chunk_load", state: { assetPath: "https://evil.example/evil.js" } }],
    }),
  );
  scenarios.diagnosticPhase11 = {
    passed: diagRes.status === 204
      && diagRes.bodyLength === 0
      && spoofBrowserRes.status === 400
      && badAssetPathRes.status === 400
      && !diagRes.bodyText.includes(simUserAgent),
    diagStatus: diagRes.status,
    spoofBrowserStatus: spoofBrowserRes.status,
    badAssetPathStatus: badAssetPathRes.status,
  };

  // (g) Phase 2A controlled native ingestion + CSRF/cookie/platform rejection
  const nativeHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Alook-Client": "native",
    "User-Agent": "AlookNative/0.1.113 (macOS 15)",
  };
  const nativeOkRes = await postRawClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [
        {
          platform: "desktop_macos",
          kind: "rust_panic",
          appVersion: "0.1.113",
          surface: "/other",
          boundary: "rust_panic",
          name: "RustPanic",
          code: "panic_hook",
          message: "Simulated panic at src/desktop/src-tauri/src/lib.rs:42",
          stack: ["alook_desktop_lib::run (src/desktop/src-tauri/src/lib.rs:42)"],
        },
        {
          platform: "desktop_macos",
          kind: "native_boot_failed",
          appVersion: "0.1.113",
          surface: "/other",
          boundary: "cache_reset",
          name: "NativeBootError",
          code: "cache_reset_timeout",
          message: "Simulated cache reset timeout",
        },
        {
          platform: "desktop_macos",
          kind: "updater_failed",
          appVersion: "0.1.113",
          surface: "/other",
          boundary: "updater",
          name: "UpdaterError",
          code: "updater_install_failed",
          message: "Simulated updater install failed",
        },
      ],
    }),
    nativeHeaders,
  );
  const nativeCsrfRes = await postRawClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113" }],
    }),
    { ...nativeHeaders, Origin: "https://evil.example" },
  );
  const nativeCookieRes = await postRawClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113" }],
    }),
    { ...nativeHeaders, Cookie: "session=forbidden" },
  );
  const nativeWebPlatformRes = await postRawClientErrors(
    fetchImpl,
    origin,
    JSON.stringify({
      events: [{ platform: "web", kind: "rust_panic", appVersion: "0.1.113" }],
    }),
    nativeHeaders,
  );
  scenarios.nativePhase2A = {
    passed: nativeOkRes.status === 204
      && nativeOkRes.bodyLength === 0
      && nativeCsrfRes.status === 403
      && nativeCookieRes.status === 403
      && nativeWebPlatformRes.status === 400,
    nativeOkStatus: nativeOkRes.status,
    nativeCsrfStatus: nativeCsrfRes.status,
    nativeCookieStatus: nativeCookieRes.status,
    nativeWebPlatformStatus: nativeWebPlatformRes.status,
  };

  // (d) Burst rate-limit + fail-open 204 verification
  const burstBody = JSON.stringify({
    events: [
      {
        platform: "web",
        kind: "js_error",
        appVersion: "0.1.110",
        webBuildId: "sim-build-1",
        schemaVersion: 3,
        surface: "/c",
        boundary: "sim_burst",
        fingerprint: "fp_sim_burst_0001",
        message: "Simulated burst event",
      },
    ],
  });
  let status204 = 0;
  let status429 = 0;
  let unexpectedStatuses = [];
  const retryAfterSamples = [];
  for (let i = 0; i < burst; i += 1) {
    const r = await postClientErrors(fetchImpl, origin, burstBody);
    if (r.status === 204) status204 += 1;
    else if (r.status === 429) {
      status429 += 1;
      if (r.retryAfter && retryAfterSamples.length < 3) retryAfterSamples.push(r.retryAfter);
    } else {
      unexpectedStatuses.push(r.status);
    }
  }
  scenarios.burstRateLimit = {
    passed: unexpectedStatuses.length === 0 && status204 + status429 === burst && (status429 > 0 || status204 === burst),
    total: burst,
    status204,
    status429,
    failOpenOnly: status429 === 0 && status204 === burst,
    retryAfterSamples,
    unexpectedStatuses,
  };

  const allPassed = Object.values(scenarios).every((s) => s.passed);
  return { origin, allPassed, scenarios };
}

async function main() {
  const opts = parseSimulateCliArgs(process.argv.slice(2));
  const result = await runClientErrorSimulation(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`# Client Errors Simulation Receipt (${result.origin})`);
    for (const [name, details] of Object.entries(result.scenarios)) {
      console.log(`- [${details.passed ? "PASS" : "FAIL"}] ${name}: ${JSON.stringify(details)}`);
    }
  }
  if (!result.allPassed) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
