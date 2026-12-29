import Link from "next/link"
import * as m from "#paraglide/messages"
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
      name: m.seo_compare_hub_schema_name(),
      url: "https://alook.ai/compare",
      description: m.seo_compare_hub_schema_desc(),
    },
    {
      "@type": "ItemList",
      itemListElement: COMPARE_PAGES.map((item, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: m.agents_detail_compare_title({ name: item.competitorName }),
        url: `https://alook.ai/compare/${item.slug}`,
      })),
    },
    buildBreadcrumbSchema([
      { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
      { name: m.nav_compare(), item: "https://alook.ai/compare" },
    ]),
  ],
})

const COMPARE_SOLUTION_LINKS = [
  { href: "/discord-alternative", label: m.campaign_discord_hero_accent() },
  { href: "/multiplayer-ai", label: m.seo_compare_sol_multiplayer() },
  { href: "/chatgpt-group-chat", label: m.campaign_chatgpt_hero_accent() },
  { href: "/claude-group-chat", label: m.campaign_claude_hero_accent() },
] as const

export function CompareHubView() {
  return (
    <DirectoryPageShell currentPath="/compare" schemaJson={HUB_SCHEMA_JSON}>
      <div className={styles.heroBand}>
        <section className={`${styles.inner} ${styles.hubHero}`} aria-labelledby="compare-hub-heading">
          <p className={editorial.eyebrow}>{m.seo_compare_hub_eyebrow()}</p>
          <h1 id="compare-hub-heading">
            <HandAccent>{m.brand_name()}</HandAccent>
            {m.seo_compare_hub_heading_suffix()}
          </h1>
          <p className={styles.hubLead}>{m.seo_compare_hub_lead()}</p>
        </section>
      </div>

      <div className={editorial.editorialBody}>
        <div className={styles.bodyInner}>
          <section className={editorial.section} aria-label={m.seo_compare_hub_preview_aria()}>
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{m.seo_compare_hub_preview_eyebrow()}</p>
              <h2 className={styles.sectionHeadingSpaced}>{m.seo_compare_hub_preview_heading()}</h2>
              <p className={editorial.sectionLead}>{m.seo_compare_hub_preview_lead()}</p>
            </div>
            <EmbeddedMockShell
              className={styles.mockShellWrap}
              title={m.seo_compare_hub_mock_title()}
              caption={m.seo_compare_hub_mock_caption()}
            />
          </section>

          <section className={editorial.section} aria-labelledby="compare-index-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{m.seo_compare_hub_index_eyebrow()}</p>
              <h2 id="compare-index-heading" className={styles.sectionHeadingSpaced}>
                {m.seo_compare_hub_index_heading()}
              </h2>
              <p className={editorial.sectionLead}>{m.seo_compare_hub_index_lead()}</p>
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
                      <h2>{m.seo_compare_vs_short({ name: item.competitorName })}</h2>
                    </div>
                    <span className={styles.indexCategory}>{item.category}</span>
                  </div>
                  <p className={styles.indexSummary}>{item.cardSummary}</p>
                  <span className={styles.indexCta}>
                    {m.seo_compare_read_comparison()} <ArrowRight size={15} aria-hidden="true" />
                  </span>
                </Link>
              ))}
            </div>

            <nav className={styles.siblingStrip} aria-label={m.seo_compare_hub_solutions_aria()}>
              <span className={styles.siblingLabel}>{m.seo_compare_hub_explore_also()}</span>
              {COMPARE_SOLUTION_LINKS.map((item) => (
                <Link key={item.href} href={item.href} className={styles.siblingLink}>
                  <span>{item.label}</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
              ))}
            </nav>
          </section>

          <section
            className={`${editorial.section} ${styles.closingSection}`}
            aria-label={m.seo_compare_hub_closing_aria()}
          >
            <div className={styles.closingCopy}>
              <p className={editorial.eyebrow}>{m.seo_compare_hub_closing_eyebrow()}</p>
              <h2>
                {m.seo_compare_hub_closing_heading_prefix()}
                <HandAccent>{m.seo_compare_hub_closing_heading_accent()}</HandAccent>
              </h2>
              <p>{m.seo_compare_hub_closing_desc()}</p>
              <div className={styles.heroActions}>
                <DocumentNavigationLink
                  href="/sign-in"
                  data-variant="default"
                  className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
                >
                  {m.common_action_get_started()} <ArrowRight size={16} aria-hidden="true" />
                </DocumentNavigationLink>
                <Link
                  href="/agents"
                  data-variant="secondary"
                  className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
                >
                  {m.seo_compare_hub_closing_agents()}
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
