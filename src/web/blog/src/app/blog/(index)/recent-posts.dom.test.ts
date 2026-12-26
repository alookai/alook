import { createElement, type PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  mockElementGeometry,
  render,
  screen,
  setupUser,
  within,
} from "@/test/react-dom-harness";

import technostalgia from "@/components/brand/technostalgia";
import type { BlogPostCard } from "@blog/lib/blog/post-cards";
import {
  RecentPosts,
  replaceRecentPostsTopicUrl,
  subscribeToRecentPostsTopicHash,
} from "./recent-posts";

const inputCapability = vi.hoisted(() => ({
  breakpoint: "desktop" as "desktop" | "mobile" | "unknown",
  hoverCapable: true,
}));

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => inputCapability.breakpoint,
}));

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => inputCapability.hoverCapable,
}));

vi.mock("next/image", () => ({
  default: ({ fill: _fill, ...props }: Record<string, unknown>) =>
    createElement("img", props),
}));

vi.mock("next/link", () => ({
  default: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) =>
    createElement("a", props, children),
}));

function recentPost(
  slug: string,
  topicId: string,
  topicLabel: string,
): BlogPostCard {
  return {
    slug,
    title: slug,
    date: "2026-08-20",
    author: "Alook",
    excerpt: `${slug} excerpt`,
    readingTime: "5 min read",
    imageUrl: `/blog/${slug}/hero.webp`,
    imageSrcSet: `/blog/_generated/${slug}-480.webp 480w, /blog/_generated/${slug}-720.webp 720w, /blog/${slug}/hero.webp 1200w`,
    topicId,
    topicLabel,
  };
}

function renderedTitles(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-columns="1"] h3'), (heading) =>
    heading.textContent ?? "");
}

describe("RecentPosts", () => {
  beforeEach(() => {
    inputCapability.breakpoint = "desktop";
    inputCapability.hoverCapable = true;
  });

  it("keeps browser-only synchronization inert when window is unavailable", () => {
    const browserWindow = window;
    const selectTopic = vi.fn();
    vi.stubGlobal("window", undefined);
    try {
      expect(subscribeToRecentPostsTopicHash(
        new Set(["foundations"]),
        selectTopic,
      )).toBeUndefined();
      expect(() => replaceRecentPostsTopicUrl("foundations")).not.toThrow();
    } finally {
      vi.stubGlobal("window", browserWindow);
    }
    expect(selectTopic).not.toHaveBeenCalled();
  });

  it("filters Recent cards, renders the empty state, and returns to All", async () => {
    const user = setupUser();
    const posts = [
      recentPost("newest", "foundations", "Foundations"),
      recentPost("middle", "coding", "Coding"),
      recentPost("oldest", "foundations", "Foundations"),
    ];
    const topics = [
      { id: "foundations", label: "Foundations" },
      { id: "coding", label: "Coding" },
      { id: "empty", label: "Empty" },
    ];
    const rendered = render(createElement(RecentPosts, { posts, topics }));

    expect(renderedTitles(rendered.container)).toEqual(["newest", "middle", "oldest"]);

    const codingButton = screen.getByRole("tab", { name: "Coding" });
    await user.click(codingButton);
    expect(codingButton).toHaveAttribute("aria-selected", "true");
    expect(renderedTitles(rendered.container)).toEqual(["middle"]);

    const emptyButton = screen.getByRole("tab", { name: "Empty" });
    await user.click(emptyButton);
    expect(emptyButton).toHaveAttribute("aria-selected", "true");
    expect(renderedTitles(rendered.container)).toEqual([]);
    expect(screen.getByText("No recent stories in this topic yet.")).toBeVisible();

    const allButton = screen.getByRole("tab", { name: "All" });
    await user.click(allButton);
    expect(allButton).toHaveAttribute("aria-selected", "true");
    expect(renderedTitles(rendered.container)).toEqual(["newest", "middle", "oldest"]);
  });

  it("deals posts left to right into each masonry column count", () => {
    const posts = ["a", "b", "c", "d", "e"].map((slug) => recentPost(slug, "foundations", "Foundations"));
    const rendered = render(createElement(RecentPosts, { posts, topics: [{ id: "foundations", label: "Foundations" }] }));
    const columns = (count: number) => Array.from(
      rendered.container.querySelectorAll(`[data-columns="${count}"] > div`),
      (column) => Array.from(column.querySelectorAll("h3"), (heading) => heading.textContent),
    );
    expect(columns(2)).toEqual([["a", "c", "e"], ["b", "d"]]);
    expect(columns(3)).toEqual([["a", "d"], ["b", "e"], ["c"]]);
    expect(rendered.container.querySelector('[data-columns="1"] a')).toHaveAttribute("href", "/blog/a");
  });

  it("syncs the selected topic with the URL hash and browser history", async () => {
    const user = setupUser();
    const posts = [
      recentPost("newest", "foundations", "Foundations"),
      recentPost("middle", "coding", "Coding"),
      recentPost("oldest", "foundations", "Foundations"),
    ];
    const topics = [
      { id: "foundations", label: "Foundations" },
      { id: "coding", label: "Coding" },
    ];
    const previousUrl = window.location.href;
    window.history.replaceState(null, "", "/blog?source=qa#%63oding");
    const replaceState = vi.spyOn(window.history, "replaceState");
    const removeEventListener = vi.spyOn(window, "removeEventListener");

    try {
      const rendered = render(createElement(RecentPosts, { posts, topics }));
      const codingButton = screen.getByRole("tab", { name: "Coding" });
      expect(codingButton).toHaveAttribute("aria-selected", "true");
      expect(renderedTitles(rendered.container)).toEqual(["middle"]);

      await user.click(screen.getByRole("tab", { name: "Foundations" }));
      expect(replaceState).toHaveBeenLastCalledWith(
        null,
        "",
        "/blog?source=qa#foundations",
      );

      await user.click(screen.getByRole("tab", { name: "All" }));
      expect(replaceState).toHaveBeenLastCalledWith(null, "", "/blog?source=qa");

      window.history.replaceState(null, "", "/blog?source=qa#not-a-topic");
      fireEvent(window, new HashChangeEvent("hashchange"));
      expect(renderedTitles(rendered.container)).toEqual(["newest", "middle", "oldest"]);

      rendered.unmount();
      expect(removeEventListener).toHaveBeenCalledWith("hashchange", expect.any(Function));
    } finally {
      replaceState.mockRestore();
      removeEventListener.mockRestore();
      window.history.replaceState(null, "", previousUrl);
    }
  });

  it("keeps the canonical single-row Technostalgia pill-tray rail and lazy responsive card images", () => {
    const { container } = render(createElement(RecentPosts, {
      posts: [recentPost("newest", "foundations", "Foundations")],
      topics: [
        { id: "foundations", label: "Foundations" },
        { id: "coding", label: "Coding" },
      ],
    }));

    const scroller = screen.getByTestId("blog-topic-scroller");
    expect(scroller.parentElement).toHaveClass("relative", "mt-3", "sm:mt-6");
    expect(scroller).toHaveClass(
      "thin-scrollbar",
      "scrollbar-none",
      "overflow-x-auto",
      "scroll-fade-x",
      "scroll-fade-6",
      "scroll-px-4",
    );
    expect(scroller).not.toHaveClass("lg:overflow-visible", "lg:mask-none", "px-4");

    const topicList = within(scroller).getByRole("tablist", {
      name: "Filter recent posts",
    });
    expect(topicList).toHaveAttribute("data-size", "default");
    expect(topicList).not.toHaveAttribute("data-variant");
    expect(topicList).toHaveClass("overflow-visible", "w-max", "max-w-none");
    expect(topicList).not.toHaveClass("lg:flex-wrap", "lg:rounded-2xl!");

    const tabsRoot = topicList.closest('[data-slot="tabs"]');
    expect(tabsRoot).toHaveClass(technostalgia.theme, "w-max", "py-1");
    expect(tabsRoot).not.toHaveClass("min-w-full", "lg:w-full");
    for (const tab of within(topicList).getAllByRole("tab")) {
      expect(tab).toHaveClass("shrink-0");
    }

    const cardImg = container.querySelector('[data-columns="1"] img');
    expect(cardImg).toHaveAttribute("loading", "lazy");
    expect(cardImg).toHaveAttribute("decoding", "async");
    expect(cardImg?.getAttribute("srcset")).toContain("480w");
    expect(cardImg?.getAttribute("srcset")).toContain("720w");
    expect(cardImg?.getAttribute("sizes")).toBeTruthy();
  });

  it("uses the shared rail owner for desktop wheel ownership", () => {
    const posts = [recentPost("newest", "foundations", "Foundations")];
    const topics = [
      { id: "foundations", label: "Foundations" },
      { id: "coding", label: "Coding" },
    ];
    render(createElement(RecentPosts, { posts, topics }));
    const scroller = screen.getByTestId("blog-topic-scroller");
    mockElementGeometry(scroller, {
      scrollLeft: 0,
      scrollWidth: 300,
      clientWidth: 100,
      left: 0,
      right: 100,
    });
    mockElementGeometry(screen.getByRole("tab", { name: "All" }), {
      left: 0,
      right: 44,
    });
    fireEvent.scroll(scroller);


    const translated = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 40,
    });
    fireEvent(scroller, translated);
    expect(scroller.scrollLeft).toBe(40);
    expect(translated.defaultPrevented).toBe(true);

    scroller.scrollLeft = 200;
    const boundary = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 40,
    });
    fireEvent(scroller, boundary);
    expect(scroller.scrollLeft).toBe(200);
    expect(boundary.defaultPrevented).toBe(false);
  });

  it.each([
    { breakpoint: "mobile" as const, hoverCapable: true },
    { breakpoint: "desktop" as const, hoverCapable: false },
  ])("does not translate the Blog wheel with $breakpoint/$hoverCapable input", ({
    breakpoint,
    hoverCapable,
  }) => {
    inputCapability.breakpoint = breakpoint;
    inputCapability.hoverCapable = hoverCapable;
    render(createElement(RecentPosts, {
      posts: [recentPost("newest", "foundations", "Foundations")],
      topics: [{ id: "foundations", label: "Foundations" }],
    }));
    const scroller = screen.getByTestId("blog-topic-scroller");
    mockElementGeometry(scroller, {
      scrollLeft: 0,
      scrollWidth: 300,
      clientWidth: 100,
      left: 0,
      right: 100,
    });

    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 40,
    });
    fireEvent(scroller, wheel);

    expect(scroller.scrollLeft).toBe(0);
    expect(wheel.defaultPrevented).toBe(false);
  });
});
