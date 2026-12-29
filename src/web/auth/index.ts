import {
  AUTH_RETURN_AVATAR_SEEDS,
  AUTH_STATUS_PAGE_CSP,
  AUTH_STATUS_PAGE_CSP_BASE,
  renderAuthStatusPage as renderSharedAuthStatusPage,
  type AuthStatusPageVariant,
} from "@alook/shared/auth-status-page";

export {
  AUTH_RETURN_AVATAR_SEEDS,
  AUTH_STATUS_PAGE_CSP,
  type AuthStatusPageVariant,
};

export const AUTH_WORKER_HOST = "auth.alook.ai";
export const AUTH_WORKER_HEALTH_PATH = "/health";
export const AUTH_WORKER_RETURN_PATH = "/auth/native/return";
export const AUTH_WORKER_AASA_PATH = "/.well-known/apple-app-site-association";
export const AUTH_WORKER_ASSET_LINKS_PATH = "/.well-known/assetlinks.json";

export const APPLE_APP_SITE_ASSOCIATION = {
  applinks: {
    apps: [],
    details: [
      {
        appID: "5RF24VHDQB.ai.alook.ios",
        components: [
          {
            "/": AUTH_WORKER_RETURN_PATH,
            comment: "Native OAuth handoff return",
          },
        ],
      },
    ],
  },
  webcredentials: {
    apps: ["5RF24VHDQB.ai.alook.ios"],
  },
} as const;

export const ANDROID_ASSET_LINKS = [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "ai.alook.android",
      sha256_cert_fingerprints: [
        "9D:C6:ED:E9:4B:A6:63:EE:C9:EC:98:FF:7B:AF:D5:5E:24:8B:6C:4B:C2:15:7F:CF:04:2D:F5:9B:0E:41:08:06",
      ],
    },
  },
] as const;

const ATTEMPT_ID = /^[A-Za-z0-9_-]{22,64}$/;
const HANDOFF_CODE = /^[A-Za-z0-9_-]{32,128}$/;
const FAILURE_CODES = new Set([
  "access_denied",
  "provider_error",
  "oauth_callback_failed",
  "start_failed",
  "invalid_handoff",
]);
const RETURN_QUERY_KEYS = new Set(["attempt", "code", "status"]);
const RETURN_SCRIPT = [
  "(()=>{",
  'const ua=navigator.userAgent||"";',
  'const isAndroid=/Android/i.test(ua)||navigator.userAgentData?.platform==="Android"||(navigator.maxTouchPoints>0&&/Linux/i.test(ua));',
  'const isIos=/iPhone|iPad|iPod/i.test(ua)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);',
  "const target=isAndroid",
  '?"intent://auth/native/return"+window.location.search+"#Intent;scheme=ai.alook;package=ai.alook.android;end"',
  ':"ai.alook://auth/native/return"+window.location.search;',
  "const open=()=>{window.location.assign(target)};",
  'document.querySelector("[data-open-alook]")?.addEventListener("click",open);',
  "if(isIos)open()",
  "})();",
].join("");
const RETURN_SCRIPT_SHA256 = "I+LKwmPon2WQdDESfQJ8xmbE0QlTqe9wqlQgMC0qvZU=";
const RETURN_CSP = [
  ...AUTH_STATUS_PAGE_CSP_BASE,
  `script-src 'sha256-${RETURN_SCRIPT_SHA256}'`,
  "style-src 'unsafe-inline'",
  "font-src data:",
].join("; ");
const BASE_SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
} as const;
const PRIVATE_CACHE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
} as const;
const ASSOCIATION_CACHE_HEADERS = {
  "Cache-Control": "public, max-age=3600",
} as const;

export function renderAuthStatusPage(variant: AuthStatusPageVariant): string {
  const control = variant === "return"
    ? `<button type="button" data-open-alook>Open Alook</button><script>${RETURN_SCRIPT}</script>`
    : "";
  return renderSharedAuthStatusPage(variant, control);
}

function returnPage(valid: boolean): string {
  return renderAuthStatusPage(valid ? "return" : "invalid");
}

function response(
  request: Request,
  body: BodyInit | null,
  init: ResponseInit,
  cacheHeaders: Record<string, string> = PRIVATE_CACHE_HEADERS,
): Response {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  for (const [name, value] of Object.entries(cacheHeaders)) {
    headers.set(name, value);
  }
  return new Response(request.method === "HEAD" ? null : body, {
    ...init,
    headers,
  });
}

function notFound(request: Request): Response {
  return response(request, "Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function associationJson(request: Request, value: unknown): Response {
  return response(
    request,
    JSON.stringify(value),
    {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    },
    ASSOCIATION_CACHE_HEADERS,
  );
}

function hasValidReturnQuery(url: URL): boolean {
  if (url.search.length > 512) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => !RETURN_QUERY_KEYS.has(key))) return false;

  const attempts = url.searchParams.getAll("attempt");
  const codes = url.searchParams.getAll("code");
  const statuses = url.searchParams.getAll("status");
  if (attempts.length !== 1 || !ATTEMPT_ID.test(attempts[0]!)) return false;

  const validCode = codes.length === 1
    && statuses.length === 0
    && HANDOFF_CODE.test(codes[0]!);
  const validStatus = statuses.length === 1
    && codes.length === 0
    && FAILURE_CODES.has(statuses[0]!);
  return validCode || validStatus;
}

function html(request: Request, valid: boolean): Response {
  return response(request, returnPage(valid), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": valid ? RETURN_CSP : AUTH_STATUS_PAGE_CSP,
    },
  });
}

export function handleRequest(request: Request): Response {
  const url = new URL(request.url);
  if (
    url.protocol !== "https:"
    || url.hostname !== AUTH_WORKER_HOST
    || url.port !== ""
    || (request.method !== "GET" && request.method !== "HEAD")
  ) {
    return notFound(request);
  }

  if (url.pathname === AUTH_WORKER_HEALTH_PATH && url.search === "") {
    return response(request, JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  if (url.pathname === AUTH_WORKER_AASA_PATH && url.search === "") {
    return associationJson(request, APPLE_APP_SITE_ASSOCIATION);
  }
  if (url.pathname === AUTH_WORKER_ASSET_LINKS_PATH && url.search === "") {
    return associationJson(request, ANDROID_ASSET_LINKS);
  }
  if (url.pathname === AUTH_WORKER_RETURN_PATH) {
    return html(request, hasValidReturnQuery(url));
  }
  return notFound(request);
}

const authWorker = {
  fetch(request: Request): Response {
    return handleRequest(request);
  },
};

export default authWorker;
