import Link from "next/link"
import { ArrowRight } from "@/components/icons/lucide"
import { HandAccent } from "@/components/brand/hand-accent"
import { Cassette, Mac } from "@/components/brand/retro-objects"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  DirectoryClosingCta,
  DirectoryFaqSection,
  DirectoryPageShell,
  serializeJsonLd,
} from "@/components/marketing/directory-shell"
import shared from "@/components/marketing/directory-pages.module.css"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { AGENT_RUNTIME_PAGES, AGENTS_HUB_FAQS } from "@/lib/agents"
import { stepGuides } from "@/lib/step-guides"
import { cn } from "@/lib/utils"
import { AgentsHubPreview } from "./agent-hero-preview"
import styles from "./agents-pages.module.css"

const HOW_IT_WORKS = [
  {
    step: "01",
    title: "One person pairs a computer",
    description: "Run the Alook desktop app or connector on macOS, Windows, or Linux. Your files, credentials, and AI subscriptions stay local — teammates never need to install it.",
  },
  {
    step: "02",
    title: "Connect any AI tool you already use",
    description: "Turn Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, Pi, Copilot, or Qoder into named teammates — and switch tools anytime without losing room history.",
  },
  {
    step: "03",
    title: "Collaborate with teammates & clients in browser",
    description: "Invite product, ops, designers, and external clients free in any browser. Everyone can @mention the AI, track progress, and approve work in one room.",
  },
] as const

const HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: "Supported AI Agent Runtimes — Alook",
      url: "https://alook.ai/agents",
      description: "Connect Claude Code, Codex, Cursor CLI, Antigravity, Grok Build, OpenCode, Pi, GitHub Copilot, and Qoder locally into shared Alook rooms.",
    },
    {
      "@type": "ItemList",
      itemListElement: AGENT_RUNTIME_PAGES.map((agent, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: `${agent.name} in Alook`,
        url: `https://alook.ai/agents/${agent.slug}`,
      })),
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Agents", item: "https://alook.ai/agents" },
    ]),
    buildFaqSchema(AGENTS_HUB_FAQS),
  ],
})

export function AgentsHubView() {
  const featuredGuides = stepGuides.slice(0, 4)

  return (
    <DirectoryPageShell currentPath="/agents" schemaJson={HUB_SCHEMA_JSON}>
      <section className={`${shared.container} ${styles.hero}`} aria-labelledby="agents-hub-heading">
        <div className={shared.heroCopy}>
          <p className={shared.eyebrow}>Supported AI agents</p>
          <h1 id="agents-hub-heading">
            Bring your local <HandAccent>agents</HandAccent> into one room
          </h1>
          <p className={shared.heroLead}>
            Connect Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, and more from your own computer. Keep your files local, reuse your existing subscriptions, and let non-technical teammates or clients collaborate free in any browser.
          </p>
          <div className={shared.heroActions}>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              Connect your first agent <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/download"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              Download desktop app
            </Link>
          </div>
          <p className={styles.heroNote}>Free to start · 9 supported AI agents · Teammates join free in browser</p>
        </div>

        <div className={styles.appPreviewFrame} role="img" aria-label="Alook Machines and My Bots view with connected local agent runtimes">
          <AgentsHubPreview />
        </div>
      </section>

      <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agents-directory-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>Supported agent directory</p>
            <h2 id="agents-directory-heading">
              One workspace, every local <HandAccent>AI agent</HandAccent>
            </h2>
            <p>
              Pick the AI tool already running on your computer. Only the person hosting an AI pairs a machine — non-technical teammates and clients join free in any browser.
            </p>
          </div>

          <div className={shared.directoryGrid}>
            {AGENT_RUNTIME_PAGES.map((agent) => (
              <Link key={agent.slug} href={`/agents/${agent.slug}`} className={shared.cardLink}>
                <Card className={shared.directoryCard}>
                  <div className={shared.directoryCardHead}>
                    <span className={`${shared.iconTile} ${styles.logoBox}`}>
                      <ProviderLogo provider={agent.providerId} className="h-5 w-5" />
                    </span>
                    <span className={styles.agentVendor}>{agent.vendor}</span>
                  </div>
                  <h3>{agent.name}</h3>
                  <p>{agent.shortSummary}</p>
                  <div className={styles.chipList}>
                    {agent.capabilityBadges.slice(0, 3).map((cap) => (
                      <Badge key={cap} variant="secondary" className="h-auto px-2 py-0.5 text-[11px]">
                        {cap}
                      </Badge>
                    ))}
                  </div>
                  <div className={shared.directoryCardFooter}>
                    <span>View {agent.name} setup</span>
                    <ArrowRight size={16} aria-hidden="true" />
                  </div>
                </Card>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <section className={shared.band} aria-labelledby="agents-steps-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>How it works</p>
            <h2 id="agents-steps-heading">
              From local AI tool to team room in <HandAccent>three steps</HandAccent>
            </h2>
            <p>Keep your files and logins on your computer while Alook gives your team shared rooms, threads, and mobile access.</p>
          </div>

          <div className={shared.numberedGrid}>
            {HOW_IT_WORKS.map((item) => (
              <Card key={item.step} className={shared.numberedCard}>
                <span className={shared.numberedIndex}>{item.step}</span>
                <h3>{item.title}</h3>
                <p>{item.description}</p>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agents-pairings-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>Use multiple AI tools together</p>
            <h2 id="agents-pairings-heading">
              Step-by-step team agent <HandAccent>pairings</HandAccent>
            </h2>
            <p>Put two different AI tools in one team room so one drafts while the other reviews — and teammates steer in plain English.</p>
          </div>

          <div className={shared.crossGrid}>
            {featuredGuides.map((guide) => (
              <DocumentNavigationLink key={guide.slug} href={`/tutorials/${guide.slug}`} className={shared.cardLink}>
                <Card className={styles.crossCard}>
                  <div>
                    <h3>{guide.title}</h3>
                    <p>{guide.description}</p>
                  </div>
                  <ArrowRight size={18} className="shrink-0" aria-hidden="true" />
                </Card>
              </DocumentNavigationLink>
            ))}
          </div>
        </div>
      </section>

      <DirectoryFaqSection
        headingId="agents-faq-heading"
        heading={<>Local agents, <HandAccent>answered</HandAccent></>}
        faqs={AGENTS_HUB_FAQS}
      />

      <DirectoryClosingCta
        ariaLabel="Connect your agent"
        badge="No vendor lock-in · Swap anytime"
        heading={<>Pair your computer and invite your <HandAccent>team</HandAccent></>}
        description="Start free with the AI tools already installed on your computer, or compare how Alook stacks up against cloud-hosted alternatives."
        actions={(
          <>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              Get started free <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/compare"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              Compare with other tools
            </Link>
          </>
        )}
        art={(
          <>
            <Mac label="Alook" labelFont="var(--font-brand)" className="w-28 -rotate-3" />
            <Cassette className="-ml-6 mb-1 w-20 rotate-6" />
          </>
        )}
      />
    </DirectoryPageShell>
  )
}
