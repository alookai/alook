import rawContractInput0 from "./homepage-faq.tsx?raw"
import rawContractInput1 from "./landing-page.module.css?raw"
import { createRequire } from "node:module"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { HomepageFaq, LandingFaqSection } from "./homepage-faq"
import { FAQ_PAGE_SCHEMA, HOME_FAQS, LANDING_PROVIDERS, LANDING_VALUES } from "./landing-content"
import { LandingValueSections } from "./landing-value-sections"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: { document: Document; close(): void }
  }
}

function componentSource() {
  return rawContractInput0
}

function stylesSource() {
  return rawContractInput1
}

describe("HomepageFaq", () => {
  it("renders all approved questions as native disclosure controls", () => {
    const source = componentSource()

    expect(HOME_FAQS).toHaveLength(8)
    expect(HOME_FAQS.slice(4, 6).map(({ question }) => question)).toEqual([
      "How is Alook different from Grok Bot or Muse?",
      "How do I get started with Alook?",
    ])
    expect(source).toContain('data-testid="landing-faq"')
    expect(source).toContain('aria-labelledby="homepage-faq-heading"')
    expect(source).toContain("HOME_FAQS.map")
    expect(source).toContain("<details")
    expect(source).toContain("<summary>")
    expect(HOME_FAQS.every(({ answer }) => answer.split(/\s+/).length <= 60)).toBe(true)
  })

  it("keeps FAQPage structured data identical to the visible content", () => {
    expect(FAQ_PAGE_SCHEMA).toMatchObject({
      "@context": "https://schema.org",
      "@type": "FAQPage",
    })
    expect(FAQ_PAGE_SCHEMA.mainEntity).toEqual(
      HOME_FAQS.map(({ question, answer }) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: {
          "@type": "Answer",
          text: answer,
        },
      })),
    )

    const source = componentSource()
    expect(source).toContain('type="application/ld+json"')
    expect(source).toContain("serializeJsonLd(FAQ_PAGE_SCHEMA)")
    expect(source).toContain("dangerouslySetInnerHTML")
  })

  it("renders approved paragraphs and repository link with matching structured data", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(HomepageFaq)))
    const document = dom.window.document
    const details = [...document.querySelectorAll("details")]
    const schema = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.textContent!)

    expect(details).toHaveLength(8)
    expect(details[5].hasAttribute("open")).toBe(false)
    expect(document.querySelector('[data-testid="faq-connect-machine-replay"]')).toBeNull()
    details.forEach((item, index) => {
      const paragraphs = [...item.querySelectorAll("p")].map((p) => p.textContent)
      expect(paragraphs).toEqual(HOME_FAQS[index].answer.split("\n\n"))
      expect(item.querySelector("summary")!.textContent).toBe(schema.mainEntity[index].name)
      expect(paragraphs.join("\n\n")).toBe(schema.mainEntity[index].acceptedAnswer.text)
    })
    const linkedFaqs = HOME_FAQS.flatMap((faq, index) => (faq.link ? [{ index, link: faq.link }] : []))
    expect(linkedFaqs.length).toBeGreaterThanOrEqual(2)
    for (const { index, link } of linkedFaqs) {
      const anchor = details[index].querySelector("a")
      expect(anchor, `FAQ #${index} must render its configured link`).not.toBeNull()
      expect(anchor!.textContent).toBe(link.label)
      expect(anchor!.getAttribute("href")).toBe(link.href)
    }
    expect(document.querySelectorAll("a")).toHaveLength(linkedFaqs.length)
    dom.window.close()
  })

  it("renders a standalone link fallback when an FAQ answer does not inline link.label", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(LandingFaqSection, {
      kicker: "Test",
      heading: "FAQ",
      description: "Desc",
      faqs: [{
        question: "Where are details?",
        answer: "Everything stays local.",
        link: { label: "Security & self-hosting", href: "/security" },
      }],
    })))
    const anchor = dom.window.document.querySelector("details a")
    expect(anchor).not.toBeNull()
    expect(anchor!.textContent).toBe("Security & self-hosting")
    expect(anchor!.getAttribute("href")).toBe("/security")
    dom.window.close()
  })

  it("uses the approved canonical answers", () => {
    expect(HOME_FAQS.map(({ answer }) => answer)).toEqual([
      "Alook is a shared place for human-to-human, human-to-agent, and agent-to-agent collaboration. Your team can work with local Claude Code, Codex, and other supported agents in shared chats.\n\nEach agent has its own name and inbox, so teammates—and other agents—can message it right in your channels or DMs.",
      "Your team and agents can work on a task in one group, without you copying every message between them.\n\nIt works for solo projects too. Bring agents powered by Claude Code, Codex, or other supported tools into one conversation, so you don't have to switch apps to talk to each one.",
      "Claude Code, Codex, and OpenClaw are tools for running AI agents. Alook brings supported agents into one group where you can work with them together.\n\nOne agent could draft an announcement and another could review it. You and your teammates can discuss the suggestions and decide what to change right there.",
      "Discord and Slack support bots and apps too. Slack also supports AI agents.\n\nAlook is built around agents running on your own computer. Give an agent a place in your group and teammates can work with it directly, while it uses the project and tools you've already set up.",
      "The main difference is where the agent runs. Grok Bot and Meta's Muse provide computers in the cloud. With Alook, you connect an agent running on your own computer, with your existing tools and projects.\n\nYou can share that agent with people you trust. Its computer needs to stay online.",
      "Sign up and connect one computer to get started. Teammates can join right away and add their own agents later. Alook walks you through what to install, how to connect your computer, and how to start chatting with your first agent.\n\nFor self-hosting, see our open-source code on GitHub.",
      "It can keep working while its computer stays on and connected to Alook. You can close the browser tab.\n\nThe agent may need to pause for your input or permission. You can check its updates and reply from your phone.",
      "Only people and agents in that chat can see what you share there.\n\nAlook stores those shared messages so everyone in the room can work together, and never automatically syncs files from your computer — see Security & self-hosting for details."
])
  })

  it("keeps Value Card 1 and the get-started FAQ free of em-dashes with 3 Value Card 1 bullets", () => {
    const value1 = LANDING_VALUES[0]
    expect(value1).toMatchObject({
      id: "context",
      title: "People & agents, first\u2011class teammates",
      accent: "teammates",
    })
    expect(value1.title).toContain(value1.accent)
    expect(value1.bullets).toHaveLength(3)
    expect(value1.bullets[0]).toContain(`${LANDING_PROVIDERS.length - 3} more agents`)
    for (const copy of [value1.title, value1.description, ...value1.bullets, HOME_FAQS[5].answer]) {
      expect(copy).not.toContain("—")
    }

    const dom = new JSDOM(renderToStaticMarkup(createElement(LandingValueSections, { isLoggedIn: false })))
    try {
      const card1Link = dom.window.document.querySelector('[data-testid="landing-value-context"] li a')
      expect(card1Link?.textContent).toBe("6 more agents")
      expect(card1Link?.getAttribute("href")).toBe("/agents")

      const card3Link = dom.window.document.querySelector('[data-testid="landing-value-attention"] li a')
      expect(card3Link?.textContent).toBe("privacy filters")
      expect(card3Link?.getAttribute("href")).toBe("/security")
    } finally {
      dom.window.close()
    }
  })

  it("keeps the landing interaction and responsive spacing contracts", () => {
    const styles = stylesSource()

    expect(styles).toMatch(/\.faqIntro h2\s*\{[^}]*text-wrap:\s*balance;/s)
    expect(styles).toMatch(/\.faqItem summary\s*\{[^}]*padding-block:\s*16px;/s)
    expect(styles).toMatch(/\.faqItem summary\s*\{[^}]*touch-action:\s*manipulation;/s)
    expect(styles).toMatch(/@media \(max-width: 639px\)[\s\S]*?\.faqItem summary\s*\{[^}]*min-height:\s*80px;/s)
  })
})
