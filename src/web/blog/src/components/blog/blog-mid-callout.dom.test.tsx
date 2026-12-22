import { fireEvent, render, waitFor } from "@/test/react-dom-harness";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
  trackDesktopDownloadClicked: vi.fn(),
  downloadEnvironment: { platform: "windows", architecture: "x64" } as const,
}));

vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: mocks.trackLandingCtaClicked,
  trackDesktopDownloadClicked: mocks.trackDesktopDownloadClicked,
}));

vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => mocks.downloadEnvironment,
}));

vi.mock("@/hooks/use-download-catalog", () => ({
  useDownloadCatalog: () => ({
    catalog: { installers: [], unavailable: false },
    loading: false,
  }),
}));

import { BlogMidCallout } from "./blog-mid-callout";
import { getBlogConversionCopy } from "@blog/lib/blog/conversion-copy";

describe("BlogMidCallout", () => {
  const copy = getBlogConversionCopy("coding-agents").mid;

  beforeEach(() => {
    mocks.trackLandingCtaClicked.mockReset();
    mocks.trackDesktopDownloadClicked.mockReset();
  });

  it("inserts one image-free callout before the 3rd H2 for posts with >= 4 H2 headings and cleans up on unmount", async () => {
    const { container, unmount } = render(
      <>
        <div className="blog-content blog-prose" data-blog-prose>
          <h2 id="one">One</h2>
          <p>P1</p>
          <h2 id="two">Two</h2>
          <p>P2</p>
          <h2 id="three">Three</h2>
          <p>P3</p>
          <h2 id="four">Four</h2>
          <p>P4</p>
        </div>
        <BlogMidCallout copy={copy} headingCount={4} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="blog-mid-callout"]')).not.toBeNull();
    });

    const host = container.querySelector("[data-blog-callout]")!;
    expect(host.nextElementSibling?.id).toBe("three");
    expect(host.querySelectorAll("img")).toHaveLength(0);

    const downloadBtn = host.querySelector('[data-testid="blog-mid-download-cta"]') as HTMLAnchorElement;
    expect(downloadBtn.textContent).toContain("Download for Windows");
    expect(downloadBtn.getAttribute("href")).toBe("/download#windows");
    downloadBtn.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(downloadBtn);
    expect(mocks.trackDesktopDownloadClicked).toHaveBeenCalledWith({
      surface: "blog_mid",
      platform: "windows",
      delivery: "download_page",
    });

    const webLink = host.querySelector('a[href="/sign-in?cta_placement=blog-mid"]') as HTMLAnchorElement;
    expect(webLink).not.toBeNull();
    expect(webLink.textContent?.trim()).toBe("or use web");
    webLink.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(webLink);
    expect(mocks.trackLandingCtaClicked).toHaveBeenCalledWith(
      { cta_name: "blog_mid_get_started" },
      expect.objectContaining({ type: "click" }),
    );

    unmount();
    expect(document.querySelector("[data-blog-callout]")).toBeNull();
  });

  it("does not inject a callout for short posts (< 4 H2 headings)", () => {
    const { container } = render(
      <>
        <div className="blog-content blog-prose" data-blog-prose>
          <h2 id="one">One</h2>
          <h2 id="two">Two</h2>
          <h2 id="three">Three</h2>
        </div>
        <BlogMidCallout copy={copy} headingCount={3} />
      </>,
    );

    expect(container.querySelector("[data-blog-callout]")).toBeNull();
  });
});
