import { describe, expect, it, vi } from "vitest";
import { issuePublicPageViewer } from "./page-viewer";
import {
  LIVE_PREVIEW_DEFAULT_TTL_MS,
  LIVE_PREVIEW_WS_CHUNK_B64_CHARS,
  LivePreviewHostCommandSchema,
  LivePreviewHttpResFrameSchema,
  isBlockedLivePreviewPath,
  isLivePreviewPageRecord,
  parseLivePreviewTtlMs,
  validateLivePreviewTarget,
} from "./live-preview";

describe("live-preview shared guards", () => {
  it("accepts valid loopback 127.0.0.1 dev ports and rejects non-loopback hosts", () => {
    expect(validateLivePreviewTarget({ port: 3000 })).toEqual({ ok: true, host: "127.0.0.1", port: 3000 });
    expect(validateLivePreviewTarget({ host: "127.0.0.1", port: 5173 })).toEqual({ ok: true, host: "127.0.0.1", port: 5173 });
    for (const host of ["0.0.0.0", "localhost", "192.168.1.20", "169.254.169.254", "::1", "example.com"]) {
      const res = validateLivePreviewTarget({ host, port: 3000 });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("NON_LOOPBACK_HOST");
    }
  });

  it("blocks privileged, debugger, K8s/secrets, DB/broker/admin, local AI, Alook dev/self-hosted, and dynamic ports", () => {
    const blockedPorts = [
      22, 80, 443, 1234, 2375, 2379, 2380, 3306, 3389, 4222, 4646, 5005, 5432, 5858, 5900, 5984,
      6080, 6333, 6379, 7474, 8001, 8123, 8188, 8200, 8500, 8787, 8789, 8790, 8791, 8795, 9001,
      9092, 9222, 9229, 9230, 9233, 9239, 10250, 10255, 11434, 11435, 15210, 15214, 15672, 27017,
    ];
    for (const port of blockedPorts) {
      const res = validateLivePreviewTarget({ port });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("BLOCKED_PORT");
    }
    const dyn = validateLivePreviewTarget({ port: 43123, dynamicBlockedPorts: [43123] });
    expect(dyn.ok).toBe(false);
    if (!dyn.ok) expect(dyn.code).toBe("BLOCKED_PORT");
  });

  it("blocks dev-server editor-launch paths including percent-encoded query and fragment bypasses", () => {
    for (const path of [
      "/__open-in-editor?file=/etc/passwd",
      "/__open-in-editor.js?file=/etc/passwd",
      "/__open-in-editor;foo",
      "/__open-in-editor%3ffile=/etc/passwd",
      "/__open-in-editor%23x",
      "/__open-in-editor%253ffile=/etc/passwd",
      "/__open-stack-frame-in-editor",
      "/__open-stack-frame-in-editor.js?fileName=/etc/passwd",
      "/%5f%5fopen-in-editor?file=a",
      "/%5f%5fopen-in-editor.js?file=a",
      "/%255f%255fopen-in-editor",
      "/__nextjs_launch-editor?file=app.tsx",
      "/nested/__launch_editor/open",
      "//__open-in-editor",
    ]) {
      expect(isBlockedLivePreviewPath(path), path).toBe(true);
    }
    for (const safe of ["/", "/api/counter", "/_next/static/chunk.js", "/editor/open"]) {
      expect(isBlockedLivePreviewPath(safe), safe).toBe(false);
    }
  });

  it("identifies live preview page records across live-preview type and lp_* IDs and blocks issuePublicPageViewer", async () => {
    expect(isLivePreviewPageRecord({ type: "live-preview", artifactId: "art_1234567890" })).toBe(true);
    expect(isLivePreviewPageRecord({ type: "live_preview", artifactId: "art_1234567890" })).toBe(false);
    expect(isLivePreviewPageRecord({ type: "page", artifactId: "lp_0123456789abcdef01234567" })).toBe(true);
    expect(isLivePreviewPageRecord({ type: "page", artifactId: "art_0123456789abcdef" })).toBe(false);

    const pageHostFetch = vi.fn(async () => Response.json({ shouldNotCall: true }));
    const blocked = await issuePublicPageViewer(
      {} as never,
      "P".repeat(43),
      "https://page.alook.ai",
      Date.now(),
      {
        serviceKey: "service-key-at-least-32-bytes-long-ok",
        pageHost: { fetch: pageHostFetch },
        page: {
          id: "page_live_1",
          artifactId: "lp_0123456789abcdef01234567",
          ownerUserId: "owner_1",
          publicShareToken: "P".repeat(43),
          type: "live-preview",
          title: "Local App",
          createdAt: "2026-12-21T00:00:00.000Z",
        } as never,
      },
    );
    expect(blocked).toBeNull();
    expect(pageHostFetch).not.toHaveBeenCalled();
  });

  it("parses TTL durations in linear time and enforces length and 1m..4h bounds", () => {
    expect(parseLivePreviewTtlMs()).toBe(LIVE_PREVIEW_DEFAULT_TTL_MS);
    expect(parseLivePreviewTtlMs("15m")).toBe(15 * 60_000);
    expect(parseLivePreviewTtlMs(" 15 m ")).toBe(15 * 60_000);
    expect(parseLivePreviewTtlMs("2h")).toBe(2 * 3_600_000);
    expect(parseLivePreviewTtlMs("90s")).toBe(90_000);
    expect(() => parseLivePreviewTtlMs("30s")).toThrow();
    expect(() => parseLivePreviewTtlMs("5h")).toThrow();
    expect(() => parseLivePreviewTtlMs("abc")).toThrow();
    expect(() => parseLivePreviewTtlMs(`${" ".repeat(40)}15m`)).toThrow();
  });

  it("validates host command and response schemas including status 200..599 and 64 KiB total header cap", () => {
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:http_req",
      requestId: "lpr_1",
      previewId: "lp_0123456789abcdef01234567",
      method: "POST",
      path: "/upload",
      headers: [],
      bodyBase64: "AAAA",
      done: false,
    }).success).toBe(true);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:http_req_chunk",
      requestId: "lpr_1",
      seq: 1,
      bodyBase64: "BBBB",
      done: true,
    }).success).toBe(true);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:http_cancel",
      requestId: "lpr_1",
    }).success).toBe(true);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:register_result",
      previewId: "lp_0123456789abcdef01234567",
      ok: true,
    }).success).toBe(true);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:register_result",
      previewId: "lp_0123456789abcdef01234567",
      ok: false,
      status: 409,
      code: "PAGE_LIMIT_REACHED",
      error: "Page limit reached (8/8).",
    }).success).toBe(true);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:register_result",
      previewId: "lp_0123456789abcdef01234567",
      ok: false,
      status: 200,
    }).success).toBe(false);
    expect(LivePreviewHostCommandSchema.safeParse({
      type: "live_preview:http_req",
      requestId: "lpr_1",
      previewId: "lp_0123456789abcdef01234567",
      method: "POST",
      path: "/upload",
      headers: [],
      bodyBase64: "A".repeat(LIVE_PREVIEW_WS_CHUNK_B64_CHARS + 100),
    }).success).toBe(false);

    expect(LivePreviewHttpResFrameSchema.safeParse({
      type: "live_preview:http_res",
      requestId: "lpr_1",
      status: 205,
      headers: [],
      done: true,
    }).success).toBe(true);
    expect(LivePreviewHttpResFrameSchema.safeParse({
      type: "live_preview:http_res",
      requestId: "lpr_1",
      status: 103,
      headers: [],
      done: true,
    }).success).toBe(false);

    const oversizedHeaders: Array<[string, string]> = Array.from({ length: 10 }, (_, idx) => [
      `x-big-${idx}`,
      "a".repeat(7000),
    ]);
    expect(LivePreviewHttpResFrameSchema.safeParse({
      type: "live_preview:http_res",
      requestId: "lpr_1",
      status: 200,
      headers: oversizedHeaders,
      done: true,
    }).success).toBe(false);
  });
});
