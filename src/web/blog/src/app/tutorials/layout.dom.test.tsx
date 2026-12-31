import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@/test/react-dom-harness";
import TutorialsLayout from "./layout";

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-next-link="true" href={href} {...props}>{children}</a>
  ),
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));

describe("Tutorials layout", () => {
  it("renders its breadcrumb and children with navigation across the correct zone boundaries", () => {
    render(<TutorialsLayout><h1>Tutorial directory</h1></TutorialsLayout>);

    expect(within(screen.getByRole("main")).getByRole("heading", { name: "Tutorial directory" })).toBeVisible();
    const header = within(screen.getByRole("navigation", { name: /^$/ }));
    const breadcrumb = header.getByRole("link", { name: /^Tutorials$/ });
    expect(breadcrumb).toHaveAttribute("href", "/tutorials");
    expect(breadcrumb).toHaveAttribute("data-next-link", "true");
    expect(screen.getByRole("button", { name: /^Switch to (?:dark|light) theme$/ })).toBeVisible();
    const footer = within(screen.getByRole("contentinfo"));
    for (const home of [
      header.getByRole("link", { name: /^Alook(?:\s*Alook)?$/ }),
      footer.getByRole("link", { name: /^Alook home$/ }),
    ]) {
      expect(home).toHaveAttribute("href", "/");
      expect(home).not.toHaveAttribute("data-next-link");
    }

    const navigation = within(footer.getByRole("navigation", { name: "Footer navigation" }));
    expect(navigation.getAllByRole("link").map((link) => link.getAttribute("href")))
      .toEqual([
        "/download",
        "/pricing",
        "/agents",
        "/security",
        "/changelog",
        "/multiplayer-ai",
        "/ai-team-chat",
        "/chatgpt-group-chat",
        "/claude-group-chat",
        "/discord-alternative",
        "/slack-alternative",
        "/usecases",
        "/tutorials",
        "/blog",
        "/compare",
        "/tools",
        "/contact",
        "/privacy",
        "/terms",
        "/dpa",
        "https://status.alook.ai",
      ]);
    for (const name of ["Use Cases", "Tutorials", "Blog"]) {
      expect(navigation.getByRole("link", { name })).toHaveAttribute("data-next-link", "true");
    }
    for (const name of [
      "Download",
      "Pricing",
      "Agents",
      "Security",
      "Changelog",
      "Multiplayer AI",
      "AI Team Chat",
      "ChatGPT Group Chat",
      "Claude Group Chat",
      "Discord Alternative",
      "Slack Alternative",
      "Compare",
      "Free Tools",
      "Contact",
      "Privacy Policy",
      "Terms of Service",
      "Data Processing Addendum",
      "System Status",
    ]) {
      expect(navigation.getByRole("link", { name })).not.toHaveAttribute("data-next-link");
    }
    const statusLink = navigation.getByRole("link", { name: "System Status" });
    expect(statusLink).toHaveAttribute("target", "_blank");
    expect(statusLink).toHaveAttribute("rel", "noopener noreferrer");
  });
});
