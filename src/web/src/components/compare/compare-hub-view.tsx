import Image from "next/image"
import Link from "next/link"
import { ArrowRight } from "@/components/icons/lucide"
import { HandAccent } from "@/components/brand/hand-accent"
import { CdPlayer, Mac } from "@/components/brand/retro-objects"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import {
  buildBreadcrumbSchema,
  DirectoryClosingCta,
  DirectoryPageShell,
  serializeJsonLd,
} from "@/components/marketing/directory-shell"
import shared from "@/components/marketing/directory-pages.module.css"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { COMPARE_PAGES } from "@/lib/compare"
import { cn } from "@/lib/utils"
import { CompetitorMark } from "./competitor-mark"
import styles from "./compare-pages.module.css"

const HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: "Alook vs. Other AI Agent Platforms",
      url: "https://alook.ai/compare",
      description: "Compare Alook with MyClaw, OpenClaw, Grok Bot, Slack AI Agents, Buzz, and Paperclip across runtime location, billing, privacy, and team collaboration.",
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
      <section className={`${shared.container} ${styles.hubHero}`} aria-labelledby="compare-hub-heading">
        <p className={shared.eyebrow}>Compare · Honest fit guide</p>
        <h1 id="compare-hub-heading">
          Alook vs. other <HandAccent>AI agents</HandAccent>
        </h1>
        <p>
          See how running AI agents on your own computer in shared rooms compares with cloud-hosted assistants and chat-app plugins, including when the other tool fits better. Teammates and clients always join free in any browser.
        </p>
      </section>

      <section className={`${shared.container} ${styles.hubGridSection}`} aria-label="Comparison guides">
        <figure className={styles.roomProof}>
          <Image
            src="/landing/posters/server.webp"
            alt="Alook shared team workspace showing humans and local AI agents collaborating in one channel"
            width={1600}
            height={1000}
            className={`${styles.roomProofImg} ${styles.roomProofLight}`}
          />
          <Image
            src="/landing/posters/server-dark.webp"
            alt="Alook shared team workspace in dark mode showing humans and local AI agents collaborating in one channel"
            width={1600}
            height={1000}
            className={`${styles.roomProofImg} ${styles.roomProofDark}`}
          />
          <figcaption className={styles.roomProofCaption}>
            One shared room for teammates, external clients, and local AI agents. Free to use, no credit card needed, and no per-seat fees.
          </figcaption>
        </figure>

        <div className={shared.directoryGrid}>
          {COMPARE_PAGES.map((item) => (
            <Link key={item.slug} href={`/compare/${item.slug}`} className={shared.cardLink}>
              <Card className={shared.directoryCard}>
                <div className={shared.directoryCardHead}>
                  <span className={shared.iconTile}>
                    <CompetitorMark mark={item.competitorMark} />
                  </span>
                  <Badge variant="secondary" className="h-auto px-2.5 py-0.5 text-xs">
                    {item.category}
                  </Badge>
                </div>
                <h2>vs {item.competitorName}</h2>
                <p>{item.cardSummary}</p>
                <div className={shared.directoryCardFooter}>
                  <span>Read comparison</span>
                  <ArrowRight size={16} aria-hidden="true" />
                </div>
              </Card>
            </Link>
          ))}
        </div>

        <nav className={shared.siblingStrip} aria-label="Related Alook solutions">
          {COMPARE_SOLUTION_LINKS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "sm" }), shared.siblingPill)}
            >
              <span>{item.label}</span>
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          ))}
        </nav>
      </section>

      <DirectoryClosingCta
        ariaLabel="Get started with Alook"
        badge="Local-first · Open source"
        heading={<>Bring the agents you already run into one <HandAccent>room</HandAccent></>}
        description="Open a room in 30 seconds and invite teammates or clients by link in any browser. Only the person hosting an AI installs the lightweight desktop app."
        actions={(
          <>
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
          </>
        )}
        art={(
          <>
            <Mac label="Alook" labelFont="var(--font-brand)" className="w-28 -rotate-3" />
            <CdPlayer className="-ml-8 mb-1 w-16 rotate-8" />
          </>
        )}
      />
    </DirectoryPageShell>
  )
}
