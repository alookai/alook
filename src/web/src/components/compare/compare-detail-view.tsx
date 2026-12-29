import Image from "next/image"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, ArrowUpRight, Check, ChevronRight } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { CdPlayer, Mac } from "@/components/brand/retro-objects"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import { EmbeddedMockShell } from "@/components/home/embedded-mock-shell"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  DirectoryPageShell,
  serializeJsonLd,
} from "@/components/marketing/directory-shell"
import { buttonVariants } from "@/components/ui/button"
import { getAgentRuntimePage } from "@/lib/agents"
import { COMPARE_PAGES, type ComparisonPage } from "@/lib/compare"
import { cn } from "@/lib/utils"
import { CompetitorMark } from "./competitor-mark"
import editorial from "@/styles/public-editorial.module.css"
import styles from "./compare-pages.module.css"

function buildDetailSchema(page: ComparisonPage) {
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: m.agents_detail_compare_title({ name: page.competitorName }),
        url: `https://alook.ai/compare/${page.slug}`,
        description: page.metaDescription ?? page.heroDescription,
        dateModified: page.reviewedDate,
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
        { name: m.nav_compare(), item: "https://alook.ai/compare" },
        {
          name: m.agents_detail_compare_title({ name: page.competitorName }),
          item: `https://alook.ai/compare/${page.slug}`,
        },
      ]),
      buildFaqSchema(page.faqs),
    ],
  })
}

export function CompareDetailView({ page }: { page: ComparisonPage }) {
  const featuredAgents = page.featuredAgentSlugs
    .map((slug) => getAgentRuntimePage(slug))
    .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent))
  const siblingComparisons = COMPARE_PAGES.filter((item) => item.slug !== page.slug)

  return (
    <DirectoryPageShell currentPath="/compare" schemaJson={buildDetailSchema(page)}>
      <div className={styles.heroBand}>
        <nav aria-label={m.common_breadcrumb_aria()} className={`${styles.inner} ${styles.breadcrumb}`}>
          <Link href="/">{m.seo_home_breadcrumb()}</Link>
          <ChevronRight size={14} aria-hidden="true" />
          <Link href="/compare">{m.nav_compare()}</Link>
          <ChevronRight size={14} aria-hidden="true" />
          <span aria-current="page">{m.agents_detail_compare_title({ name: page.competitorName })}</span>
        </nav>

        <section className={`${styles.inner} ${styles.detailHero}`} aria-labelledby="compare-hero-heading">
          <div className={styles.detailHeroCopy}>
            <p className={editorial.eyebrow}>{m.campaign_pillar_comparison_eyebrow_side_by_side()}</p>
            <h1 id="compare-hero-heading">
              <HandAccent>{m.brand_name()}</HandAccent>{" "}
              {m.seo_compare_vs_short({ name: page.competitorName })}
            </h1>
            <p className={styles.detailLead}>{page.heroDescription}</p>
            <div className={styles.heroActions}>
              <DocumentNavigationLink
                href="/sign-in"
                data-variant="default"
                className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
              >
                {m.agents_hub_closing_cta_start()} <ArrowRight size={16} aria-hidden="true" />
              </DocumentNavigationLink>
              <Link
                href="/pricing"
                data-variant="secondary"
                className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
              >
                {m.seo_compare_detail_see_pricing()}
              </Link>
            </div>
            <ul className={styles.factorLine}>
              {page.keyFactors.map((factor) => (
                <li key={factor}>{factor}</li>
              ))}
            </ul>
          </div>

          <div
            className={styles.vsSnapshot}
            aria-label={m.seo_compare_detail_snapshot_aria({ name: page.competitorName })}
          >
            <div className={styles.vsHeader}>
              <span className={styles.vsBrandPair}>
                <Image src="/alook.svg" alt="" width={20} height={20} />
                <span>{m.brand_name()}</span>
              </span>
              <span className={styles.vsLabel}>{m.seo_compare_vs_word()}</span>
              <span className={styles.vsBrandPair}>
                <CompetitorMark mark={page.competitorMark} className="h-4 w-4" />
                <span>{page.competitorName}</span>
              </span>
            </div>

            <div className={styles.vsColumns}>
              <div className={`${styles.vsCol} ${styles.vsColAlook}`}>
                <span className={styles.vsBadgeText}>{page.visualCompare.alookBadge}</span>
                <p className={styles.vsColTitle}>{page.visualCompare.alookTitle}</p>
                <ul className={styles.vsList}>
                  {page.visualCompare.alookBullets.map((item) => (
                    <li key={item}>
                      <span className={styles.vsDot} aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className={`${styles.vsCol} ${styles.vsColOther}`}>
                <span className={styles.vsBadgeText}>{page.visualCompare.competitorBadge}</span>
                <p className={styles.vsColTitle}>{page.visualCompare.competitorTitle}</p>
                <ul className={styles.vsList}>
                  {page.visualCompare.competitorBullets.map((item) => (
                    <li key={item}>
                      <span className={styles.vsDotMuted} aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <div className={styles.vsRuntimeStrip}>
              {featuredAgents.map((agent) => (
                <span key={agent.slug} className={styles.vsRuntimeItem}>
                  <ProviderLogo provider={agent.providerId} className="h-3.5 w-3.5" />
                  <span>{agent.name}</span>
                </span>
              ))}
            </div>
          </div>
        </section>
      </div>

      <div className={editorial.editorialBody}>
        <div className={styles.bodyInner}>
          <section className={editorial.section} aria-labelledby="compare-verdict-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{page.verdictEyebrow}</p>
              <h2 id="compare-verdict-heading" className={styles.sectionHeadingSpaced}>{page.verdictHeading}</h2>
              <p className={editorial.sectionLead}>{page.verdictSubtitle}</p>
            </div>

            <div className={styles.verdictSplit}>
              <div className={`${styles.verdictCol} ${styles.verdictColAlook}`}>
                <p className={styles.verdictTag}>{m.campaign_claude_pillar_split_right_tag()}</p>
                <h3>{page.chooseAlook.title}</h3>
                <p className={styles.verdictSummary}>{page.chooseAlook.summary}</p>
                <ul className={styles.verdictPoints}>
                  {page.chooseAlook.points.map((point) => (
                    <li key={point}>
                      <Check size={15} className={styles.checkIcon} aria-hidden="true" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className={`${styles.verdictCol} ${styles.verdictColOther}`}>
                <p className={styles.verdictTag}>
                  {m.seo_compare_detail_choose_when({ name: page.competitorName })}
                </p>
                <h3>{page.chooseCompetitor.title}</h3>
                <p className={styles.verdictSummary}>{page.chooseCompetitor.summary}</p>
                <ul className={styles.verdictPoints}>
                  {page.chooseCompetitor.points.map((point) => (
                    <li key={point}>
                      <Check size={15} className={styles.checkIcon} aria-hidden="true" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </section>

          <section className={editorial.section} aria-labelledby="compare-table-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{m.seo_compare_detail_table_eyebrow()}</p>
              <h2 id="compare-table-heading" className={styles.sectionHeadingSpaced}>{page.tableHeading}</h2>
              <p className={editorial.sectionLead}>{page.tableSubtitle}</p>
            </div>

            <EmbeddedMockShell
              className={styles.mockShellWrap}
              title={m.seo_compare_detail_mock_title({ name: page.competitorName })}
              caption={m.seo_compare_detail_mock_caption()}
            />

            <div className={styles.tableWrap}>
              <div className={`${styles.tableScroll} scrollbar-none`}>
                <table className={styles.compareTable}>
                  <thead>
                    <tr>
                      <th scope="col">{m.campaign_pillar_comparison_col_decision_factor()}</th>
                      <th scope="col" className={styles.alookCol}>
                        <span className={styles.alookColHeader}>
                          <Image src="/alook.svg" alt="" width={16} height={16} />
                          <span>{m.brand_name()}</span>
                        </span>
                      </th>
                      <th scope="col">{page.competitorName}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.rows.map((row) => (
                      <tr key={row.factor}>
                        <td className={cn(styles.factorCell, "wrap-break-word")}>{row.factor}</td>
                        <td className={cn(styles.alookCol, "wrap-break-word")} data-label={m.brand_name()}>
                          {row.alook}
                        </td>
                        <td className={cn(styles.competitorCell, "wrap-break-word")} data-label={page.competitorName}>
                          {row.competitor}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className={styles.sourceBar}>
              <span>{m.seo_compare_detail_reviewed_note({ date: page.reviewedDate })}</span>
              <div className={styles.sourceLinks}>
                {page.sources.map((source) =>
                  source.href.startsWith("http") ? (
                    <a key={source.href} href={source.href} target="_blank" rel="noopener noreferrer">
                      {source.label} <ArrowUpRight size={13} aria-hidden="true" />
                    </a>
                  ) : (
                    <DocumentNavigationLink key={source.href} href={source.href}>
                      {source.label} <ArrowRight size={13} aria-hidden="true" />
                    </DocumentNavigationLink>
                  ),
                )}
              </div>
            </div>
          </section>

          <section className={editorial.section} aria-labelledby="compare-pillars-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{page.pillarsEyebrow}</p>
              <h2 id="compare-pillars-heading" className={styles.sectionHeadingSpaced}>{page.pillarsHeading}</h2>
              <p className={editorial.sectionLead}>{page.pillarsSubtitle}</p>
            </div>

            <div className={styles.pillarsGrid}>
              {page.pillars.map((pillar) => (
                <article key={pillar.index} className={styles.pillarCol}>
                  <span className={styles.pillarIndex}>{pillar.index}</span>
                  <h3>{pillar.title}</h3>
                  <p>{pillar.description}</p>
                </article>
              ))}
            </div>
          </section>

          <section className={editorial.section} aria-labelledby="compare-agents-heading">
            <div className={editorial.sectionHeader}>
              <p className={editorial.eyebrow}>{m.agents_hub_eyebrow()}</p>
              <h2 id="compare-agents-heading" className={styles.sectionHeadingSpaced}>
                {m.seo_compare_detail_agents_heading_prefix()}
                <HandAccent>{m.seo_compare_detail_agents_heading_accent()}</HandAccent>
              </h2>
              <p className={editorial.sectionLead}>{m.seo_compare_detail_agents_lead()}</p>
            </div>

            <div className={styles.agentsGrid}>
              {featuredAgents.map((agent) => (
                <Link key={agent.slug} href={`/agents/${agent.slug}`} className={styles.agentRowLink}>
                  <span className={styles.agentLogo}>
                    <ProviderLogo provider={agent.providerId} className="h-5 w-5" />
                  </span>
                  <div className={styles.agentRowCopy}>
                    <h3>{agent.name}</h3>
                    <p>{agent.shortSummary}</p>
                    <span className={styles.agentRowCta}>
                      {m.seo_compare_detail_explore_agent({ name: agent.name })}{" "}
                      <ArrowRight size={14} aria-hidden="true" />
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          </section>

          <section className={editorial.section} aria-labelledby="compare-faq-heading">
            <div className={editorial.faqLayout}>
              <div className={editorial.faqIntro}>
                <p className={editorial.eyebrow}>{m.seo_compare_detail_faq_eyebrow()}</p>
                <h2 id="compare-faq-heading" className={styles.sectionHeadingSpaced}>
                  {m.seo_compare_detail_faq_heading_prefix({ name: page.competitorName })}
                  <HandAccent>{m.common_faq_heading_accent()}</HandAccent>
                </h2>
              </div>

              <div className={editorial.faqList}>
                {page.faqs.map((item, index) => (
                  <details key={item.question} className={editorial.faqItem} open={index < 2}>
                    <summary>
                      <span>{item.question}</span>
                      <span className={editorial.faqMarker} aria-hidden="true" />
                    </summary>
                    <p className={editorial.faqAnswer}>{item.answer}</p>
                  </details>
                ))}
              </div>
            </div>

            <nav className={styles.siblingStrip} aria-label={m.seo_compare_detail_more_comparisons()}>
              <span className={styles.siblingLabel}>{m.seo_compare_detail_more_comparisons()}</span>
              {siblingComparisons.map((item) => (
                <Link key={item.slug} href={`/compare/${item.slug}`} className={styles.siblingLink}>
                  <CompetitorMark mark={item.competitorMark} className="h-3.5 w-3.5" />
                  <span>{m.seo_compare_vs_short({ name: item.competitorName })}</span>
                </Link>
              ))}
            </nav>
          </section>

          <section
            className={`${editorial.section} ${styles.closingSection}`}
            aria-label={m.seo_compare_detail_closing_aria()}
          >
            <div className={styles.closingCopy}>
              <p className={editorial.eyebrow}>{m.seo_compare_detail_closing_eyebrow()}</p>
              <h2>
                {m.seo_compare_detail_closing_heading_prefix()}
                <HandAccent>{m.agents_hub_heading_accent()}</HandAccent>
              </h2>
              <p>{m.seo_compare_detail_closing_desc()}</p>
              <div className={styles.heroActions}>
                <DocumentNavigationLink
                  href="/sign-in"
                  data-variant="default"
                  className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
                >
                  {m.agents_hub_closing_cta_start()} <ArrowRight size={16} aria-hidden="true" />
                </DocumentNavigationLink>
                <Link
                  href="/compare"
                  data-variant="secondary"
                  className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
                >
                  {m.seo_compare_detail_all_comparisons()}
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
