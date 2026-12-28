import Link from "next/link"
import { ArrowRight } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { CdPlayer, Mac } from "@/components/brand/retro-objects"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import { EmbeddedMockShell } from "@/components/home/embedded-mock-shell"
import {
  buildBreadcrumbSchema,
  DirectoryPageShell,
  serializeJsonLd,
} from "@/components/marketing/directory-shell"
import { buttonVariants } from "@/components/ui/button"
import { COMPARE_PAGES } from "@/lib/compare"
import { cn } from "@/lib/utils"
import { CompetitorMark } from "./competitor-mark"
import editorial from "@/styles/public-editorial.module.css"
import styles from "./compare-pages.module.css"

const HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: "Alook vs. Other AI Agent Platforms",
      url: "https://alook.ai/compare",
      description:
        "Compare Alook with MyClaw, OpenClaw, Grok Bot, Meta Muse, Slack AI Agents, Buzz, and Paperclip across runtime location, billing, privacy, and team collaboration.",
    },
    {
      "@type": "ItemList",
      itemListElement: COMPARE_PAGES.map((item, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: `Alook vs ${item.competitorName}`,
        url: `https://alook.ai/compare/${item.slug}`,
      })),
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Compare", item: "https://alook.ai/compare" },
    ]),
  ],
})

const COMPARE_SOLUTION_LINKS = [
  { href: "/discord-alternative", label: "Discord alternative" },
  { href: "/multiplayer-ai", label: "Multiplayer AI workspace" },
  { href: "/chatgpt-group-chat", label: "ChatGPT group chat" },
  { href: "/claude-group-chat", label: "Claude group chat" },
] as const

export function CompareHubView() {
  return (
    <DirectoryPageShell currentPath="/compare" schemaJson={HUB_SCHEMA_JSON}>
      <div className={styles.heroBand}>
        <section className={`${styles.inner} ${styles.hubHero}`} aria-labelledby="compare-hub-heading">
          <p className={editorial.eyebrow}>Compare · Honest fit guide</p>
          <h1 id="compare-hub-heading">
            <HandAccent>Alook</HandAccent> vs other agent workspaces
          </h1>
          <p className={styles.hubLead}>
            See how local agents in shared rooms compare with cloud-hosted bots and chat plugins — including honest tradeoffs.
          </p>
        </section>
      </div>

      <div className={editorial.editorialBody}>
        <div className={styles.bodyInner}>
          <section className={editorial.section} aria-label="Interactive workspace preview">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>Interactive preview</p>
              <h2 className={styles.sectionHeadingSpaced}>One shared room for teammates, clients, and local AI</h2>
              <p className={editorial.sectionLead}>
                Try the live workspace below — click channels, inspect Alli&apos;s profile and Bot
                activity, or message the room directly.
              </p>
            </div>
            <EmbeddedMockShell
              className={styles.mockShellWrap}
              title="Alook shared team workspace preview"
              caption="One shared room for teammates, external clients, and local AI agents — no per-seat fees."
            />
          </section>

          <section className={editorial.section} aria-labelledby="compare-index-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>Side-by-side guides</p>
              <h2 id="compare-index-heading" className={styles.sectionHeadingSpaced}>Pick a comparison</h2>
              <p className={editorial.sectionLead}>
                Every guide breaks down where agents run, who holds your keys, how teammates join, and when another tool is the better fit.
              </p>
            </div>

            <div className={styles.compareIndex}>
              {COMPARE_PAGES.map((item) => (
                <Link
                  key={item.slug}
                  href={`/compare/${item.slug}`}
                  className={`${styles.indexLink} stagger-enter`}
                >
                  <div className={styles.indexHead}>
                    <div className={styles.indexTitleRow}>
                      <span className={styles.indexMark}>
                        <CompetitorMark mark={item.competitorMark} />
                      </span>
                      <h2>vs {item.competitorName}</h2>
                    </div>
                    <span className={styles.indexCategory}>{item.category}</span>
                  </div>
                  <p className={styles.indexSummary}>{item.cardSummary}</p>
                  <span className={styles.indexCta}>
                    Read comparison <ArrowRight size={15} aria-hidden="true" />
                  </span>
                </Link>
              ))}
            </div>

            <nav className={styles.siblingStrip} aria-label="Related Alook solutions">
              <span className={styles.siblingLabel}>Explore also</span>
              {COMPARE_SOLUTION_LINKS.map((item) => (
                <Link key={item.href} href={item.href} className={styles.siblingLink}>
                  <span>{item.label}</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
              ))}
            </nav>
          </section>

          <section className={`${editorial.section} ${styles.closingSection}`} aria-label="Get started with Alook">
            <div className={styles.closingCopy}>
              <p className={editorial.eyebrow}>Local-first · Open source</p>
              <h2>
                Bring the agents you already run into one <HandAccent>room</HandAccent>
              </h2>
              <p>
                Open a room in 30 seconds and invite teammates or clients by link in any browser. Only the person hosting an AI installs the lightweight desktop app.
              </p>
              <div className={styles.heroActions}>
                <DocumentNavigationLink
                  href="/sign-in"
                  data-variant="default"
                  className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
                >
                  Get started <ArrowRight size={16} aria-hidden="true" />
                </DocumentNavigationLink>
                <Link
                  href="/agents"
                  data-variant="secondary"
                  className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
                >
                  Explore supported agents
                </Link>
              </div>
            </div>
            <div className={styles.closingArt} aria-hidden="true">
              <Mac label="Alook" labelFont="var(--font-brand)" className="w-28 -rotate-3" />
              <CdPlayer className="-ml-8 mb-1 w-16 rotate-8" />
            </div>
          </section>
        </div>
      </div>
    </DirectoryPageShell>
  )
}
