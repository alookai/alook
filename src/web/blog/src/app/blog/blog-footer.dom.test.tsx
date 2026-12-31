import { render } from "@/test/react-dom-harness";
import { describe, expect, it, vi } from "vitest";
import { BlogFooter } from "./blog-footer";
import { PublicLayout } from "@/components/layout/public-layout";

vi.mock("@/components/layout/github-outbound-link", () => ({
  GithubOutboundLink: ({ children }: { children: React.ReactNode }) => <a href="https://github.com/alookai/alook">{children}</a>,
}));

describe("Blog footer", () => {
  it("keeps footer navigation outside main and preserves document links across Workers", () => {
    const { container: doc } = render(<PublicLayout zone="blog" footer={<BlogFooter />}>Article</PublicLayout>);
    expect(doc.querySelectorAll("footer")).toHaveLength(1);
    expect(doc.querySelector("main footer")).toBeNull();
    expect(doc.querySelector("main")?.nextElementSibling?.tagName).toBe("FOOTER");
    expect([...doc.querySelectorAll("footer nav [role=group] > p")].map((p) => p.textContent)).toEqual([
      "Product",
      "Solutions",
      "Resources",
      "Company",
    ]);
    expect([...doc.querySelectorAll("footer nav a")].map((a) => a.getAttribute("href"))).toEqual([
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
    const statusLink = doc.querySelector('footer nav a[href="https://status.alook.ai"]');
    expect(statusLink?.getAttribute("target")).toBe("_blank");
    expect(statusLink?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(doc.querySelector("footer")?.textContent).toContain("MEMODB PTE. LTD.");
    expect(doc.querySelector("a[aria-label=Discord]")?.getAttribute("href")).toBe("https://discord.com/invite/24PHyEHU3M");
    expect(doc.querySelectorAll('[aria-label="Alook social links"] a')).toHaveLength(3);
    expect(doc.querySelector('[data-testid="landing-footer-slogan"]')?.textContent).toContain("Multi-Agent Collaboration for Team and Friends");
  });
});
