import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test/react-dom-harness";
import { CHANGELOG_ENTRIES, parseChangelogInlineCode } from "@/lib/changelog";
import ChangelogPage, { metadata } from "./page";

vi.mock("./changelog.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}));

describe("ChangelogPage", () => {
  it("exports canonical metadata with Alook siteName", () => {
    expect(metadata.title).toEqual({ absolute: "Alook Changelog — Product Updates & Release History" });
    const titleText =
      typeof metadata.title === "object" && metadata.title !== null && "absolute" in metadata.title
        ? metadata.title.absolute
        : "";
    expect(titleText.length).toBeGreaterThanOrEqual(50);
    expect(titleText.length).toBeLessThanOrEqual(58);
    expect(typeof metadata.description).toBe("string");
    expect(metadata.description!.length).toBeGreaterThanOrEqual(140);
    expect(metadata.description!.length).toBeLessThanOrEqual(160);
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/changelog");
    expect(metadata.openGraph).toMatchObject({
      siteName: "Alook",
      url: "https://alook.ai/changelog",
      type: "website",
    });
  });

  it("renders real release entries with concise hero copy and GitHub release links", () => {
    const { container } = render(<ChangelogPage />);
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("Product changelog");
    expect(heading.textContent?.trim()).not.toMatch(/\.$/);
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("changelog");

    const sublineWords = (container.querySelector("header p:nth-of-type(2)")?.textContent ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    expect(sublineWords.length).toBeLessThanOrEqual(20);
    expect(container.querySelector(".uppercase")).toBeNull();

    for (const entry of CHANGELOG_ENTRIES) {
      expect(screen.getByText(entry.version)).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: entry.summary })).toBeInTheDocument();
      const link = container.querySelector(`a[href="${entry.releaseUrl}"]`);
      expect(link).not.toBeNull();
    }

    expect(screen.getByRole("link", { name: /All releases on GitHub/i })).toHaveAttribute(
      "href",
      "https://github.com/alookai/alook/releases",
    );
    expect(screen.getByRole("link", { name: /Download latest/i })).toHaveAttribute("href", "/download");

    const footerStrip = container.querySelector(".footerStrip");
    expect(footerStrip).not.toBeNull();
    expect(footerStrip?.textContent).not.toContain("·");

    const codeNodes = Array.from(container.querySelectorAll("code.inlineCode")).map((el) => el.textContent);
    expect(codeNodes.length).toBeGreaterThan(0);
    for (const li of Array.from(container.querySelectorAll("ul.highlights li"))) {
      expect(li.textContent).not.toMatch(/`[^`]+`/);
      expect(li.textContent).not.toContain("**");
    }
    const strongNodes = Array.from(container.querySelectorAll("ul.highlights strong")).map((el) => el.textContent);
    expect(strongNodes.length).toBeGreaterThan(0);
  });

  it("parses inline backtick code spans without regex and preserves unmatched or empty backticks safely", () => {
    expect(parseChangelogInlineCode("Plain text")).toEqual([{ text: "Plain text", code: false }]);
    expect(parseChangelogInlineCode("Moved `/c/work` to `/c/me/bots` cleanly.")).toEqual([
      { text: "Moved ", code: false },
      { text: "/c/work", code: true },
      { text: " to ", code: false },
      { text: "/c/me/bots", code: true },
      { text: " cleanly.", code: false },
    ]);
    expect(parseChangelogInlineCode("Unmatched `backtick stays plain")).toEqual([
      { text: "Unmatched `backtick stays plain", code: false },
    ]);
    expect(parseChangelogInlineCode("Empty `` pair stays plain and `ok` parses")).toEqual([
      { text: "Empty `` pair stays plain and ", code: false },
      { text: "ok", code: true },
      { text: " parses", code: false },
    ]);
  });

  it("parses inline **bold** and mixed `code` spans safely without leaking raw asterisks", () => {
    expect(parseChangelogInlineCode("**Lead**: added `New chat` cleanly.")).toEqual([
      { text: "Lead", code: false, strong: true },
      { text: ": added ", code: false },
      { text: "New chat", code: true },
      { text: " cleanly.", code: false },
    ]);
    expect(parseChangelogInlineCode("Code `**literal**` stays code, **bold** parses.")).toEqual([
      { text: "Code ", code: false },
      { text: "**literal**", code: true },
      { text: " stays code, ", code: false },
      { text: "bold", code: false, strong: true },
      { text: " parses.", code: false },
    ]);
    expect(parseChangelogInlineCode("Unclosed **bold stays plain")).toEqual([
      { text: "Unclosed **bold stays plain", code: false },
    ]);
    expect(parseChangelogInlineCode("Empty **** stays plain and **ok** parses")).toEqual([
      { text: "Empty **** stays plain and ", code: false },
      { text: "ok", code: false, strong: true },
      { text: " parses", code: false },
    ]);
  });
});
