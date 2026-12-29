import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, render, screen } from "@/test/react-dom-harness";
import { StoryDemo } from "./story-demo";

const originalIntersectionObserver = globalThis.IntersectionObserver;

describe("StoryDemo", () => {
  beforeEach(() => {
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      scrollMargin = "";
      thresholds = [];
    };
  });

  afterEach(() => {
    globalThis.IntersectionObserver = originalIntersectionObserver;
  });
  it("renders machines across platforms, forum posts, and interactive story channel states", () => {
    const { container } = render(
      <StoryDemo
        label="Multi-agent triage walkthrough"
        channel="triage"
        channels={["general", "triage"]}
        machines={[
          { name: "Studio Mac", hostname: "studio-mac", platform: "darwin", runtimes: ["codex", "claude"] },
          { name: "Build Box", hostname: "build-win", platform: "win32", runtimes: ["codex"] },
          { name: "CI Runner", hostname: "ci-linux", platform: "linux", runtimes: ["claude"] },
        ]}
        forumPost={{
          title: "Fix image export crash",
          author: "Mara",
          preview: "Reproduced on nested folders.",
          tags: ["bug", "export"],
        }}
        earlierPosts={[
          {
            title: "Docs cleanup",
            author: "Devon",
            preview: "Updated README badges.",
            tags: ["docs"],
          },
        ]}
        steps={[
          { send: "Mara", mentions: ["Milo"], text: "Please triage this bug." },
          {
            post: "Milo",
            mentions: ["Mara"],
            text: "Reproduced and patched.",
            image: { url: "/blog/example.webp", name: "patch-diff.png", width: 640, height: 360 },
          },
          { post: "Milo", text: "All tests pass now." },
        ]}
      />,
    );

    expect(screen.getByText("Studio Mac")).toBeVisible();
    expect(screen.getByText(/macOS · Apple Silicon/)).toBeVisible();
    expect(screen.getByText(/Windows · x64/)).toBeVisible();
    expect(screen.getByText(/Linux · x64/)).toBeVisible();

    expect(screen.getByTestId("community-forum-post-story-post-0")).toBeVisible();
    expect(screen.getByTestId("community-forum-post-story-post-1")).toBeVisible();
    expect(screen.getAllByText("bug").length).toBeGreaterThan(0);
    expect(screen.getAllByText("docs").length).toBeGreaterThan(0);
    expect(screen.getByAltText("patch-diff.png")).toHaveAttribute("src", "/blog/example.webp");

    const forumEl = container.querySelector<HTMLElement>("[data-story-forum]");
    expect(forumEl).not.toBeNull();
    act(() => {
      forumEl!.dispatchEvent(new CustomEvent("story-state", { detail: { posted: false } }));
    });
    expect(screen.queryByTestId("community-forum-post-story-post-0")).toBeNull();

    const channelEl = container.querySelector<HTMLElement>("[data-story-channel]");
    expect(channelEl).not.toBeNull();
    act(() => {
      channelEl!.dispatchEvent(
        new CustomEvent("story-state", {
          detail: { shown: 0, typing: "Milo", mentions: 1, text: "Please triage", popup: 0 },
        }),
      );
    });
    expect(screen.getByText("Milo is typing…")).toBeVisible();
    expect(screen.getByText("Please triage")).toBeVisible();
  });

  it("renders a plain text channel without forum or machine frames", () => {
    render(
      <StoryDemo
        label="Quick room chat"
        channel="general"
        steps={[
          { send: "Mara", text: "Morning team." },
          { post: "Milo", text: "Ready to review." },
        ]}
      />,
    );

    expect(screen.getByText("Morning team.")).toBeVisible();
    expect(screen.getByText("Ready to review.")).toBeVisible();
    expect(screen.getByText("Message /general")).toBeVisible();
  });
});
