import { fireEvent, render } from "@/test/react-dom-harness";
import type { DownloadEnvironment } from "@/lib/download-platforms";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
  trackDesktopDownloadClicked: vi.fn(),
  trackGithubOutboundClicked: vi.fn(),
  downloadEnvironment: { platform: "macos", architecture: "arm64" } as DownloadEnvironment,
  installers: [
    {
      id: "mac-arm" as const,
      version: "0.2.0",
      url: "https://github.com/alookai/alook/releases/download/v0.2.0/Alook_0.2.0_aarch64.dmg",
      bytes: 42_000_000,
    },
  ],
}));

vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: mocks.trackLandingCtaClicked,
  trackDesktopDownloadClicked: mocks.trackDesktopDownloadClicked,
  trackGithubOutboundClicked: mocks.trackGithubOutboundClicked,
}));

vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => mocks.downloadEnvironment,
}));

vi.mock("@/hooks/use-download-catalog", () => ({
  useDownloadCatalog: (enabled = true) => ({
    catalog: { installers: enabled ? mocks.installers : [], unavailable: false },
    loading: false,
  }),
}));

vi.mock("@/components/theme/theme-toggle", () => ({
  ThemeToggle: () => <button type="button" data-testid="mock-theme-toggle" />,
}));

import { BlogEndCta } from "./blog-end-cta";
import { BlogNavCenter, BlogNavRight } from "./blog-nav-actions";
import { getBlogConversionCopy } from "@blog/lib/blog/conversion-copy";

describe("Blog desktop download CTA surfaces", () => {
  beforeEach(() => {
    mocks.trackLandingCtaClicked.mockReset();
    mocks.trackDesktopDownloadClicked.mockReset();
    mocks.trackGithubOutboundClicked.mockReset();
    mocks.downloadEnvironment = { platform: "macos", architecture: "arm64" };
  });

  it("lazy-loads direct installer on pointerEnter in BlogEndCta and tracks download/web/use-cases exclusively", () => {
    const copy = getBlogConversionCopy("coding-agents").end;
    const { container } = render(
      <div onClick={(event) => event.preventDefault()}>
        <BlogEndCta copy={copy} />
      </div>,
    );

    const downloadBtn = container.querySelector('[data-testid="blog-end-download-cta"]') as HTMLAnchorElement;
    expect(downloadBtn.textContent).toContain("Download for Mac");
    expect(downloadBtn.querySelector('[data-testid="hero-download-size"]')?.textContent).toBe("~10\u00A0MB");
    expect(downloadBtn.getAttribute("href")).toBe("/download#macos");
    fireEvent.click(downloadBtn);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledTimes(1);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenLastCalledWith({
      surface: "blog_end",
      platform: "macos",
      delivery: "download_page",
    });
    expect(mocks.trackLandingCtaClicked).not.toHaveBeenCalled();

    fireEvent.pointerEnter(downloadBtn);
    expect(downloadBtn.getAttribute("href")).toBe(mocks.installers[0]!.url);
    expect(downloadBtn.querySelector('[data-testid="hero-download-size"]')?.textContent).toBe("~10\u00A0MB");
    fireEvent.click(downloadBtn);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledTimes(2);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenLastCalledWith({
      surface: "blog_end",
      platform: "macos",
      delivery: "direct_installer",
    });
    expect(mocks.trackLandingCtaClicked).not.toHaveBeenCalled();

    const webBtn = container.querySelector('a[href="/sign-in?cta_placement=blog-end"]') as HTMLAnchorElement;
    expect(webBtn.textContent).toContain("Use Web");
    fireEvent.click(webBtn);
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledTimes(1);
    expect(mocks.trackLandingCtaClicked).toHaveBeenLastCalledWith(
      { cta_name: "blog_end_get_started" },
      expect.objectContaining({ type: "click" }),
    );
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledTimes(2);

    const useCasesLink = container.querySelector('a[href="/usecases"]') as HTMLAnchorElement;
    expect(useCasesLink.textContent).toContain("See use cases");
    fireEvent.click(useCasesLink);
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledTimes(2);
    expect(mocks.trackLandingCtaClicked).toHaveBeenLastCalledWith(
      { cta_name: "blog_end_use_cases" },
      expect.objectContaining({ type: "click" }),
    );
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledTimes(2);
  });

  it.each(["ios", "unknown"] as const)("falls back to Download Desktop -> /download on %s platform", (platform) => {
    mocks.downloadEnvironment = { platform, architecture: "unknown" };
    const copy = getBlogConversionCopy("coding-agents").end;
    const { container } = render(
      <div onClick={(event) => event.preventDefault()}>
        <BlogEndCta copy={copy} />
      </div>,
    );

    const downloadBtn = container.querySelector('[data-testid="blog-end-download-cta"]') as HTMLAnchorElement;
    expect(downloadBtn.textContent).toContain("Download Desktop");
    expect(downloadBtn.getAttribute("href")).toBe("/download");
    fireEvent.pointerEnter(downloadBtn);
    expect(downloadBtn.getAttribute("href")).toBe("/download");

    fireEvent.click(downloadBtn);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledTimes(1);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "blog_end",
      platform,
      delivery: "download_page",
    });
    expect(mocks.trackLandingCtaClicked).not.toHaveBeenCalled();
  });

  it("renders Download in BlogNavCenter and keeps Start free in BlogNavRight", () => {
    const { container } = render(
      <div onClick={(event) => event.preventDefault()}>
        <BlogNavCenter />
        <BlogNavRight />
      </div>,
    );

    const navHrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(navHrefs).toContain("/usecases");
    expect(navHrefs).toContain("/download");
    expect(navHrefs).toContain("/pricing");
    expect(navHrefs).toContain("https://github.com/alookai/alook");

    const startFree = container.querySelector('[data-testid="blog-nav-start-free"]') as HTMLAnchorElement;
    expect(startFree.getAttribute("href")).toBe("/sign-in?cta_placement=blog-topbar");
    fireEvent.click(startFree);
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledTimes(1);
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledWith(
      { cta_name: "blog_topbar_get_started" },
      expect.objectContaining({ type: "click" }),
    );
    expect(mocks.trackDesktopDownloadClicked).not.toHaveBeenCalled();
  });
});
