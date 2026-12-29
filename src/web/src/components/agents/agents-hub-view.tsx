import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight } from "lucide-react"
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
    title: m.agents_hub_step_1_title(),
    description: m.agents_hub_step_1_desc(),
  },
  {
    step: "02",
    title: m.agents_hub_step_2_title(),
    description: m.agents_hub_step_2_desc(),
  },
  {
    step: "03",
    title: m.agents_hub_step_3_title(),
    description: m.agents_hub_step_3_desc(),
  },
] as const

const HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: m.agents_hub_schema_name(),
      url: "https://alook.ai/agents",
      description: m.agents_hub_schema_description(),
    },
    {
      "@type": "ItemList",
      itemListElement: AGENT_RUNTIME_PAGES.map((agent, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: m.agents_name_in_alook({ name: agent.name }),
        url: `https://alook.ai/agents/${agent.slug}`,
      })),
    },
    buildBreadcrumbSchema([
      { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
      { name: m.nav_agents(), item: "https://alook.ai/agents" },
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
          <p className={shared.eyebrow}>{m.agents_hub_eyebrow()}</p>
          <h1 id="agents-hub-heading">
            {m.agents_hub_heading_prefix()}
            <HandAccent>{m.agents_hub_heading_accent()}</HandAccent>
            {m.agents_hub_heading_suffix()}
          </h1>
          <p className={shared.heroLead}>{m.agents_hub_lead()}</p>
          <div className={shared.heroActions}>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              <span>{m.agents_hub_cta_connect()}</span>{" "}
              <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/download"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              {m.agents_hub_cta_download()}
            </Link>
          </div>
        </div>

        <div
          className={styles.appPreviewFrame}
          role="img"
          aria-label={m.agents_hub_preview_aria()}
        >
          <AgentsHubPreview />
        </div>
      </section>

      <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agents-directory-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>{m.agents_hub_dir_eyebrow()}</p>
            <h2 id="agents-directory-heading">
              {m.agents_hub_dir_heading_prefix()}
              <HandAccent>{m.agents_hub_dir_heading_accent()}</HandAccent>
            </h2>
            <p>{m.agents_hub_dir_desc()}</p>
          </div>

          <div className={shared.directoryGrid}>
            {AGENT_RUNTIME_PAGES.map((agent) => (
              <Link key={agent.slug} href={`/agents/${agent.slug}`} className={`${shared.cardLink} stagger-enter`}>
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
                      <Badge key={cap} variant="secondary" className="h-auto px-2 py-0.5 text-2xs">
                        {cap}
                      </Badge>
                    ))}
                  </div>
                  <div className={shared.directoryCardFooter}>
                    <span>{m.agents_hub_card_setup({ name: agent.name })}</span>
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
            <p className={shared.eyebrow}>{m.agents_hub_steps_eyebrow()}</p>
            <h2 id="agents-steps-heading">
              {m.agents_hub_steps_heading_prefix()}
              <HandAccent>{m.agents_hub_steps_heading_accent()}</HandAccent>
            </h2>
            <p>{m.agents_hub_steps_desc()}</p>
          </div>

          <div className={shared.numberedGrid}>
            {HOW_IT_WORKS.map((item) => (
              <Card key={item.step} className={`${shared.numberedCard} stagger-enter`}>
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
            <p className={shared.eyebrow}>{m.agents_hub_pairings_eyebrow()}</p>
            <h2 id="agents-pairings-heading">
              {m.agents_hub_pairings_heading_prefix()}
              <HandAccent>{m.agents_hub_pairings_heading_accent()}</HandAccent>
            </h2>
            <p>{m.agents_hub_pairings_desc()}</p>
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
        heading={(
          <>
            {m.agents_hub_faq_heading_prefix()}
            <HandAccent>{m.common_faq_heading_accent()}</HandAccent>
          </>
        )}
        faqs={AGENTS_HUB_FAQS}
      />

      <DirectoryClosingCta
        ariaLabel={m.home_action_connect_agent()}
        badge={m.agents_hub_closing_badge()}
        heading={(
          <>
            {m.agents_hub_closing_heading_prefix()}
            <HandAccent>{m.agents_hub_closing_heading_accent()}</HandAccent>
          </>
        )}
        description={m.agents_hub_closing_desc()}
        actions={(
          <>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              <span>{m.agents_hub_closing_cta_start()}</span>{" "}
              <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/compare"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              {m.agents_hub_closing_cta_compare()}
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
