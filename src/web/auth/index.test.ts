import rawContractInput0 from "../public/alook.svg?raw"
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { renderFaceSvg } from "../src/lib/avatar/face";
import handler, {
  ANDROID_ASSET_LINKS,
  APPLE_APP_SITE_ASSOCIATION,
  AUTH_STATUS_PAGE_CSP,
  AUTH_RETURN_AVATAR_SEEDS,
  AUTH_WORKER_AASA_PATH,
  AUTH_WORKER_ASSET_LINKS_PATH,
  AUTH_WORKER_HEALTH_PATH,
  AUTH_WORKER_RETURN_PATH,
  renderAuthStatusPage,
} from "./index";

const ATTEMPT = "attempt_1234567890123456";
const CODE = "c".repeat(32);
const CANONICAL_LOGO = rawContractInput0.trim();
const DM_SANS_WOFF2 = readFileSync(
  new URL("../src/app/fonts/dm-sans-latin.woff2", import.meta.url),
).toString("base64");
const CAVEAT_WOFF2 = readFileSync(
  new URL("../src/app/fonts/caveat-latin.woff2", import.meta.url),
).toString("base64");

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://auth.alook.ai${path}`, init);
}

async function fetch(path: string, init?: RequestInit): Promise<Response> {
  return handler.fetch(request(path, init));
}

function expectBaseSecurityHeaders(response: Response): void {
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  expect(response.headers.get("Permissions-Policy")).toBe(
    "camera=(), microphone=(), geolocation=()",
  );
}

function expectPrivate(response: Response): void {
  expect(response.headers.get("Cache-Control")).toBe("no-store, max-age=0");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expectBaseSecurityHeaders(response);
}

function expectCacheableAssociation(response: Response): void {
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
  expect(response.headers.get("Pragma")).toBeNull();
  expectBaseSecurityHeaders(response);
}

function extractInlineScript(body: string): string | undefined {
  const openTag = "<script>";
  const closeTag = "</script>";
  const scriptStart = body.indexOf(openTag);
  const scriptEnd = scriptStart === -1 ? -1 : body.indexOf(closeTag, scriptStart + openTag.length);
  return scriptStart === -1 || scriptEnd === -1
    ? undefined
    : body.slice(scriptStart + openTag.length, scriptEnd);
}

describe("alook-auth Worker", () => {
  it("serves non-cacheable 200 { ok: true } on GET and HEAD /health", async () => {
    const getRes = await fetch(AUTH_WORKER_HEALTH_PATH);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expectPrivate(getRes);
    const body = (await getRes.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true });
    expect(Object.keys(body)).toEqual(["ok"]);

    const headRes = await fetch(AUTH_WORKER_HEALTH_PATH, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expectPrivate(headRes);
    expect(await headRes.text()).toBe("");
  });

  it.each([
    [AUTH_WORKER_AASA_PATH, APPLE_APP_SITE_ASSOCIATION],
    [AUTH_WORKER_ASSET_LINKS_PATH, ANDROID_ASSET_LINKS],
  ])("serves the exact cacheable association payload at %s", async (path, expected) => {
    const response = await fetch(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expectCacheableAssociation(response);
    await expect(response.json()).resolves.toEqual(expected);
  });

  it("serves cacheable association HEAD responses without a body", async () => {
    for (const path of [AUTH_WORKER_AASA_PATH, AUTH_WORKER_ASSET_LINKS_PATH]) {
      const response = await fetch(path, { method: "HEAD" });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      expectCacheableAssociation(response);
      expect(await response.text()).toBe("");
    }
  });

  it.each([
    `?attempt=${ATTEMPT}&code=${CODE}`,
    `?attempt=${ATTEMPT}&status=access_denied`,
  ])("renders a static launch control without serializing return values for %s", async (query) => {
    const response = await fetch(`${AUTH_WORKER_RETURN_PATH}${query}`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expectPrivate(response);
    expect(body).toContain("data-open-alook");
    expect(body).toContain("Open Alook");
    expect(body).not.toContain(ATTEMPT);
    expect(body).not.toContain(CODE);
    expect(body).not.toContain("access_denied");
    expect(body).not.toMatch(/href=["']ai\.alook:/);

    const script = extractInlineScript(body);
    expect(script).toBeDefined();
    const digest = createHash("sha256").update(script!).digest("base64");
    expect(response.headers.get("Content-Security-Policy"))
      .toContain(`script-src 'sha256-${digest}'`);
    expect(response.headers.get("Content-Security-Policy"))
      .toContain("script-src 'sha256-I+LKwmPon2WQdDESfQJ8xmbE0QlTqe9wqlQgMC0qvZU='");
  });

  it("routes Android (incl. Desktop Site) to intent:// on click and auto-launches ai.alook:// on iOS", async () => {
    const query = `?attempt=${ATTEMPT}&code=${CODE}`;
    const response = await fetch(`${AUTH_WORKER_RETURN_PATH}${query}`);
    const script = extractInlineScript(await response.text());
    expect(script).toBeDefined();

    const runScript = (nav: {
      userAgent: string;
      platform?: string;
      maxTouchPoints?: number;
      userAgentData?: { platform?: string };
    }) => {
      const assigned: string[] = [];
      let clickHandler: (() => void) | null = null;
      const sandbox = {
        navigator: nav,
        window: {
          location: {
            search: query,
            assign: (href: string) => assigned.push(href),
          },
        },
        document: {
          querySelector: (selector: string) => (
            selector === "[data-open-alook]"
              ? {
                  addEventListener: (event: string, fn: () => void) => {
                    if (event === "click") clickHandler = fn;
                  },
                }
              : null
          ),
        },
      };
      vm.runInNewContext(script!, sandbox);
      return { assigned, click: () => clickHandler?.() };
    };

    const expectedIntent =
      `intent://auth/native/return${query}#Intent;scheme=ai.alook;package=ai.alook.android;end`;
    const expectedCustom = `ai.alook://auth/native/return${query}`;

    // Standard Android mobile UA: no auto-fire, click triggers intent://
    const androidMobile = runScript({
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/135.0.0.0 Mobile",
      maxTouchPoints: 5,
    });
    expect(androidMobile.assigned).toEqual([]);
    androidMobile.click();
    expect(androidMobile.assigned).toEqual([expectedIntent]);

    // Android Chrome Desktop Site mode (X11; Linux x86_64 with touch): intent://, no auto-fire
    const androidDesktopTouch = runScript({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      maxTouchPoints: 5,
    });
    expect(androidDesktopTouch.assigned).toEqual([]);
    androidDesktopTouch.click();
    expect(androidDesktopTouch.assigned).toEqual([expectedIntent]);

    // Android Chrome Desktop Site via userAgentData.platform
    const androidUaData = runScript({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      maxTouchPoints: 0,
      userAgentData: { platform: "Android" },
    });
    expect(androidUaData.assigned).toEqual([]);
    androidUaData.click();
    expect(androidUaData.assigned).toEqual([expectedIntent]);

    // iPhone Safari: auto-fires ai.alook:// once on load + manual fallback click
    const iphone = runScript({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    expect(iphone.assigned).toEqual([expectedCustom]);
    iphone.click();
    expect(iphone.assigned).toEqual([expectedCustom, expectedCustom]);

    // iPadOS Desktop mode (MacIntel + maxTouchPoints > 1): auto-fires ai.alook:// once
    const ipadDesktop = runScript({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    expect(ipadDesktop.assigned).toEqual([expectedCustom]);

    // Desktop macOS & non-touch Linux: no auto-fire, click triggers ai.alook://
    const desktopMac = runScript({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    expect(desktopMac.assigned).toEqual([]);
    desktopMac.click();
    expect(desktopMac.assigned).toEqual([expectedCustom]);

    const desktopLinux = runScript({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      platform: "Linux x86_64",
      maxTouchPoints: 0,
    });
    expect(desktopLinux.assigned).toEqual([]);
    desktopLinux.click();
    expect(desktopLinux.assigned).toEqual([expectedCustom]);
  });

  it("reuses canonical Alook branding and disables ambient motion on request", async () => {
    const response = await fetch(`${AUTH_WORKER_RETURN_PATH}?attempt=${ATTEMPT}&code=${CODE}`);
    const body = await response.text();
    const csp = response.headers.get("Content-Security-Policy")!;

    expect(body).toContain(CANONICAL_LOGO);
    expect(body).toContain(`src: url("data:font/woff2;base64,${DM_SANS_WOFF2}")`);
    expect(body).toContain(`src: url("data:font/woff2;base64,${CAVEAT_WOFF2}")`);
    expect(body.match(/data:font\/woff2;base64,/g)).toHaveLength(2);
    expect(body).toContain('font-family: "DM Sans", ui-sans-serif');
    expect(body).toContain('font-family: "Caveat", cursive; font-size: 30px; font-weight: 700;');
    expect(body).toContain("button {\n    width: 100%;");
    expect(body).toContain("font: inherit;");
    expect(csp.split("; ")).toContain("font-src data:");
    expect(body).toContain('<meta name="color-scheme" content="light dark">');
    expect(body).toContain('class="avatar-field" aria-hidden="true"');
    expect(body.match(/class="avatar avatar-\d"/g)).toHaveLength(
      AUTH_RETURN_AVATAR_SEEDS.length,
    );
    for (const seed of AUTH_RETURN_AVATAR_SEEDS) {
      expect(body).toContain(renderFaceSvg(seed));
      expect(body).not.toContain(seed);
    }
    expect(body).toContain("@media (prefers-color-scheme: dark)");
    expect(body).toContain("@media (prefers-reduced-motion: reduce)");
    expect(body).toMatch(/\.avatar-field \{[\s\S]*?pointer-events: none;[\s\S]*?\}/);
    expect(body).toMatch(/\.avatar \{ animation: none; transform: none; will-change: auto; \}/);
    expect(body).toContain("min-height: 48px");
    expect(body).toContain("button:focus-visible");
    expect(body.toLowerCase().split("<script").length - 1).toBe(1);
    expect(body).not.toMatch(/<(?:img|link)\b/i);
  });

  it("shares the static no-action visual for unavailable native sign-in", () => {
    const body = renderAuthStatusPage("unavailable");

    expect(AUTH_STATUS_PAGE_CSP.split("; ")).toContain("script-src 'none'");
    expect(AUTH_STATUS_PAGE_CSP.split("; ")).toContain("font-src data:");
    expect(body).toContain(CANONICAL_LOGO);
    expect(body).toContain('<div class="avatar-field" aria-hidden="true">');
    expect(body.match(/class="avatar avatar-\d"/g)).toHaveLength(
      AUTH_RETURN_AVATAR_SEEDS.length,
    );
    expect(body).toContain('<h1 id="return-title">Sign-in unavailable</h1>');
    expect(body).toContain("Close this page and return to Alook to try again.");
    expect(body).not.toMatch(
      /(?:href|src)\s*=|<(?:script|form|img|link|iframe|object|embed)\b|data-open-alook|http-equiv=["']?refresh/i,
    );
  });

  it.each([
    "",
    `?attempt=bad&code=${CODE}`,
    `?attempt=${ATTEMPT}&code=bad`,
    `?attempt=${ATTEMPT}&status=not-a-status`,
    `?attempt=${ATTEMPT}&code=${CODE}&status=access_denied`,
    `?attempt=${ATTEMPT}&code=${CODE}&extra=1`,
    `?attempt=${ATTEMPT}&attempt=${ATTEMPT}&code=${CODE}`,
  ])("renders no launch control for invalid return query %s", async (query) => {
    const response = await fetch(`${AUTH_WORKER_RETURN_PATH}${query}`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toBe(AUTH_STATUS_PAGE_CSP);
    expectPrivate(response);
    expect(body).toContain(CANONICAL_LOGO);
    expect(body).toContain('class="avatar-field" aria-hidden="true"');
    expect(body).toContain("This sign-in link is invalid.");
    expect(body).not.toContain("expired");
    expect(body).not.toContain("data-open-alook");
    expect(body).not.toContain("<script>");
    expect(body).not.toContain(CODE);
  });

  it.each([
    ["GET", "https://alook.ai/auth/native/return"],
    ["GET", "http://auth.alook.ai/auth/native/return"],
    ["GET", "https://auth.alook.ai:444/auth/native/return"],
    ["GET", "https://auth.alook.ai/"],
    ["GET", "https://auth.alook.ai/sign-in"],
    ["GET", `https://auth.alook.ai${AUTH_WORKER_AASA_PATH}?query=1`],
    ["GET", `https://auth.alook.ai${AUTH_WORKER_HEALTH_PATH}?query=1`],
    ["GET", `https://alook.ai${AUTH_WORKER_HEALTH_PATH}`],
    ["POST", `https://auth.alook.ai${AUTH_WORKER_HEALTH_PATH}`],
    ["POST", `https://auth.alook.ai${AUTH_WORKER_RETURN_PATH}`],
    ["OPTIONS", `https://auth.alook.ai${AUTH_WORKER_ASSET_LINKS_PATH}`],
  ])("returns private 404 for %s %s", async (method, url) => {
    const response = await handler.fetch(new Request(url, { method }));
    expect(response.status).toBe(404);
    expect(response.headers.get("Location")).toBeNull();
    expectPrivate(response);
  });

  it("does not call console APIs while handling a handoff URL", async () => {
    const spies = ["debug", "info", "log", "warn", "error"].map((method) => (
      vi.spyOn(console, method as "log").mockImplementation(() => undefined)
    ));
    try {
      await fetch(`${AUTH_WORKER_RETURN_PATH}?attempt=${ATTEMPT}&code=${CODE}`);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
