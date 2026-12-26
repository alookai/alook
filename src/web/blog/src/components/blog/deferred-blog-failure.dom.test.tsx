import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test/react-dom-harness";
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors";
import BlogError from "@blog/app/error";
import { BlogFailureBoundary } from "./deferred-blog-failure";

vi.mock("@/components/layout/public-layout", () => ({ ZoneLink: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
function Broken(): React.ReactNode { throw new Error("Chunk unavailable"); }

afterEach(() => {
  resetClientErrorTelemetryForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Blog failure fallback", () => {
  it.each([[true, "Page not found"], [false, "Something went wrong"]] as const)("keeps readable recovery when a visual chunk fails (%s)", (missing, title) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<BlogFailureBoundary missing={missing}><Broken /></BlogFailureBoundary>);
      expect(screen.getByRole("heading", { name: title })).toBeVisible();
      expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/");
    } finally { log.mockRestore(); }
  });

  it("reports client error telemetry from blog/src/app/error.tsx (deduping chunk errors) and captures componentStack in BlogFailureBoundary", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true);
    const origWindow = window;
    const url = new URL("https://alook.ai/blog/introducing-alook");
    vi.stubGlobal("window", new Proxy(origWindow, {
      get(target, key) { return key === "location" ? url : Reflect.get(target, key, target); },
    }));
    vi.stubGlobal("navigator", { onLine: true, userAgent: "Mozilla/5.0", sendBeacon });
    try {
      const v1 = render(<BlogError error={new Error("blog route crash")} reset={vi.fn()} />);
      v1.unmount();
      const vChunk = render(
        <BlogError
          error={Object.assign(new Error("Loading chunk /blog-static/_next/static/chunks/post-1.js failed"), { name: "ChunkLoadError" })}
          reset={vi.fn()}
        />,
      );
      vChunk.unmount();
      const v2 = render(<BlogFailureBoundary><Broken /></BlogFailureBoundary>);
      v2.unmount();
    } finally { log.mockRestore(); }

    expect(sendBeacon).toHaveBeenCalledTimes(3);
    const events = await Promise.all(
      sendBeacon.mock.calls.map(async (call) => JSON.parse(await (call[1] as Blob).text()).events[0]),
    );
    expect(events[0]).toMatchObject({ boundary: "blog_error", surface: "/blog/:slug", kind: "react_boundary" });
    expect(events[1]).toMatchObject({
      boundary: "blog_error",
      surface: "/blog/:slug",
      kind: "chunk_load",
      state: expect.objectContaining({ assetPath: "/blog-static/_next/static/chunks/post-1.js" }),
    });
    expect(events[2]).toMatchObject({ boundary: "blog_failure_boundary", surface: "/blog/:slug", kind: "react_boundary" });
    expect(Array.isArray(events[2].componentStack)).toBe(true);
    expect(events[2].componentStack.length).toBeGreaterThan(0);
  });
});
