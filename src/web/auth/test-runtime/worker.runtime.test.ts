/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const worker = (exports as unknown as {
  default: { fetch(request: Request): Promise<Response> };
}).default;

const ATTEMPT = "attempt_1234567890123456";
const CODE = "c".repeat(32);

describe("alook-auth workerd runtime", () => {
  it("serves non-cacheable GET and HEAD /health without bindings", async () => {
    const getRes = await worker.fetch(new Request("https://auth.alook.ai/health"));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(getRes.headers.get("Pragma")).toBe("no-cache");
    const body = (await getRes.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true });
    expect(Object.keys(body)).toEqual(["ok"]);

    const headRes = await worker.fetch(new Request("https://auth.alook.ai/health", { method: "HEAD" }));
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(await headRes.text()).toBe("");
  });

  it("serves exact cacheable association resources without bindings", async () => {
    const aasa = await worker.fetch(new Request(
      "https://auth.alook.ai/.well-known/apple-app-site-association",
    ));
    expect(aasa.status).toBe(200);
    expect(aasa.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(aasa.headers.get("Pragma")).toBeNull();
    await expect(aasa.json()).resolves.toMatchObject({
      applinks: { details: [{ appID: "5RF24VHDQB.ai.alook.ios" }] },
    });

    const assetLinks = await worker.fetch(new Request(
      "https://auth.alook.ai/.well-known/assetlinks.json",
    ));
    expect(assetLinks.status).toBe(200);
    expect(assetLinks.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(assetLinks.headers.get("Pragma")).toBeNull();
    await expect(assetLinks.json()).resolves.toMatchObject([
      { target: { package_name: "ai.alook.android" } },
    ]);
  });

  it("keeps a real handoff code out of the rendered fallback DOM source", async () => {
    const response = await worker.fetch(new Request(
      `https://auth.alook.ai/auth/native/return?attempt=${ATTEMPT}&code=${CODE}`,
    ));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(body).toContain("data-open-alook");
    expect(body).toContain('data-state="default"');
    expect(body).toContain('class="avatar-field" aria-hidden="true"');
    expect(body.match(/class="avatar avatar-\d"/g)).toHaveLength(7);
    expect(body).toContain('font-family: "DM Sans", ui-sans-serif');
    expect(body).toContain('font-family: "Caveat", cursive; font-size: 30px; font-weight: 700;');
    expect(body.match(/data:font\/woff2;base64,/g)).toHaveLength(2);
    expect(response.headers.get("Content-Security-Policy")?.split("; "))
      .toContain("font-src data:");
    expect(body).toContain("@media (prefers-color-scheme: dark)");
    expect(body).toContain("@media (prefers-reduced-motion: reduce)");
    expect(body).not.toMatch(/<(?:img|link)\b/i);
    expect(body).not.toContain(ATTEMPT);
    expect(body).not.toContain(CODE);
    expect(body).not.toMatch(/href=["']ai\.alook:/);
  });

  it("keeps the branded frame but no control for an invalid return", async () => {
    const response = await worker.fetch(new Request(
      "https://auth.alook.ai/auth/native/return",
    ));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")?.split("; "))
      .toContain("script-src 'none'");
    expect(body).toContain('data-state="default"');
    expect(body).toContain('class="avatar-field" aria-hidden="true"');
    expect(body).toContain("This sign-in link is invalid.");
    expect(body).not.toContain("expired");
    expect(body).not.toContain("data-open-alook");
    expect(body).not.toContain("<script>");
  });

  it("returns a bodyless private 404 before any other runtime for a disallowed request", async () => {
    const response = await worker.fetch(new Request(
      "https://auth.alook.ai/sign-in?code=secret",
      { method: "HEAD" },
    ));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(await response.text()).toBe("");
  });
});
