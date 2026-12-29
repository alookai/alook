import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, ArrowUpRight } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { Cassette, Mac } from "@/components/brand/retro-objects"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import { ZoneLink } from "@/components/layout/public-layout"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  DirectoryBreadcrumb,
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
import {
  AGENT_RUNTIME_PAGES,
  getAgentDetailFaqs,
  getRelatedTutorialsForAgent,
  type AgentRuntimePage,
} from "@/lib/agents"
import { getComparisonPage } from "@/lib/compare"
import { cn } from "@/lib/utils"
import { AgentChannelPreview } from "./agent-hero-preview"
import styles from "./agents-pages.module.css"

const AGENT_RELATED_RESOURCES: Partial<Record<string, readonly {
  href: string
  badge: string
  title: string
  description: string
}[]>> = {
  "claude-code": [
    {
      href: "/claude-group-chat",
      badge: m.agents_detail_badge_group_chat(),
      title: m.agents_res_claude_group_title(),
      description: m.agents_res_claude_group_desc(),
    },
    {
      href: "/tools/claude-code-session-viewer",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_claude_session_title(),
      description: m.agents_res_claude_session_desc(),
    },
    {
      href: "/tools/codex-config-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_codex_config_title(),
      description: m.agents_res_codex_config_desc(),
    },
    {
      href: "/tools/agents-md-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_agents_md_claude_title(),
      description: m.agents_res_agents_md_claude_desc(),
    },
    {
      href: "/tools/claude-code-guardrails-builder",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_claude_guardrails_title(),
      description: m.agents_res_claude_guardrails_desc(),
    },
    {
      href: "/tools/claude-context-window-calculator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_claude_context_title(),
      description: m.agents_res_claude_context_desc(),
    },
    {
      href: "/blog/remote-control-claude-code-and-codex-from-phone",
      badge: m.agents_detail_badge_guide(),
      title: m.agents_res_claude_remote_title(),
      description: m.agents_res_claude_remote_desc(),
    },
  ],
  codex: [
    {
      href: "/chatgpt-group-chat",
      badge: m.agents_detail_badge_group_chat(),
      title: m.agents_res_codex_group_title(),
      description: m.agents_res_codex_group_desc(),
    },
    {
      href: "/tools/codex-config-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_codex_config_title(),
      description: m.agents_res_codex_config_desc(),
    },
    {
      href: "/tools/agents-md-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_agents_md_codex_title(),
      description: m.agents_res_agents_md_codex_desc(),
    },
    {
      href: "/tools/mcp-config-converter",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_mcp_title(),
      description: m.agents_res_mcp_codex_desc(),
    },
    {
      href: "/blog/remote-control-claude-code-and-codex-from-phone",
      badge: m.agents_detail_badge_guide(),
      title: m.agents_res_codex_remote_title(),
      description: m.agents_res_codex_remote_desc(),
    },
  ],
  cursor: [
    {
      href: "/tools/codex-config-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_codex_config_title(),
      description: m.agents_res_codex_config_desc(),
    },
    {
      href: "/tools/agents-md-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_agents_md_cursor_title(),
      description: m.agents_res_agents_md_cursor_desc(),
    },
    {
      href: "/tools/mcp-config-converter",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_mcp_title(),
      description: m.agents_res_mcp_cursor_desc(),
    },
    {
      href: "/tools/skill-md-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_skill_title(),
      description: m.agents_res_skill_cursor_desc(),
    },
  ],
  opencode: [
    {
      href: "/tools/opencode-config-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_opencode_config_title(),
      description: m.agents_res_opencode_config_desc(),
    },
    {
      href: "/tools/skill-md-generator",
      badge: m.agents_detail_badge_free_tool(),
      title: m.agents_res_skill_title(),
      description: m.agents_res_skill_opencode_desc(),
    },
  ],
  grok: [
    {
      href: "/blog/grok-bot-alternatives",
      badge: m.agents_detail_badge_alternatives(),
      title: m.agents_res_grok_alts_title(),
      description: m.agents_res_grok_alts_desc(),
    },
  ],
}

function buildAgentSchema(agent: AgentRuntimePage) {
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: m.agents_detail_meta_title({ name: agent.name }),
        url: `https://alook.ai/agents/${agent.slug}`,
        description: agent.heroDescription,
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
        { name: m.nav_agents(), item: "https://alook.ai/agents" },
        { name: agent.name, item: `https://alook.ai/agents/${agent.slug}` },
      ]),
      {
        "@type": "HowTo",
        name: m.agents_detail_howto_name({ name: agent.name }),
        step: agent.setupSteps.map((step, index) => ({
          "@type": "HowToStep",
          position: index + 1,
          name: step.title,
          text: step.description,
        })),
      },
      buildFaqSchema(getAgentDetailFaqs(agent)),
    ],
  })
}

export function AgentDetailView({ agent }: { agent: AgentRuntimePage }) {
  const relatedResources = AGENT_RELATED_RESOURCES[agent.slug] ?? []
  const allTutorials = getRelatedTutorialsForAgent(agent)
  const allComparisons = agent.relatedCompareSlugs
    .map((slug) => getComparisonPage(slug))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
  const resourceCount = relatedResources.length
  // Keep cross-link grids balanced (no lonely trailing orphan card in 2-col layouts)
  const totalRaw = resourceCount + allTutorials.length + allComparisons.length
  const tutorials = totalRaw % 2 === 1 && allTutorials.length > 3 ? allTutorials.slice(0, 3) : allTutorials
  const comparisons =
    (resourceCount + tutorials.length + allComparisons.length) % 2 === 1 && tutorials.length > 0 && allComparisons.length > 2
      ? allComparisons.slice(0, 2)
      : allComparisons
  const useThreeColGrid = resourceCount + tutorials.length + comparisons.length === 3
  const otherAgents = AGENT_RUNTIME_PAGES.filter((item) => item.slug !== agent.slug)
  const allFaqs = getAgentDetailFaqs(agent)

  return (
    <DirectoryPageShell currentPath="/agents" schemaJson={buildAgentSchema(agent)}>
      <DirectoryBreadcrumb
        sectionLabel={m.nav_agents()}
        sectionHref="/agents"
        currentLabel={agent.name}
      />

      <section className={`${shared.container} ${styles.hero} ${styles.heroDetail}`} aria-labelledby="agent-hero-heading">
        <div className={shared.heroCopy}>
          <p className={shared.eyebrow}>
            <ProviderLogo provider={agent.providerId} className="h-3.5 w-3.5" />
            <span>{agent.vendor} · {agent.category}</span>
          </p>
          <h1 id="agent-hero-heading">
            {m.agents_detail_hero_prefix()}
            <HandAccent>{agent.name.replaceAll(" ", "\u00A0")}</HandAccent>
            {m.agents_detail_hero_suffix()}
          </h1>
          <p className={shared.heroLead}>{agent.heroDescription}</p>
          <div className={shared.heroActions}>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              <span>{m.agents_detail_cta_connect({ name: agent.name })}</span>{" "}
              <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/agents"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              {m.agents_detail_all_agents()}
            </Link>
          </div>
          <div className={styles.chipList}>
            {agent.capabilityBadges.map((badge) => (
              <Badge key={badge} variant="secondary" className="h-auto px-2.5 py-0.5 text-xs">
                {badge}
              </Badge>
            ))}
          </div>
        </div>

        <div
          className={styles.appPreviewFrame}
          role="img"
          aria-label={m.agents_detail_preview_aria({ name: agent.name })}
        >
          <AgentChannelPreview agent={agent} />
        </div>
      </section>

      <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agent-values-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>{m.agents_detail_why_eyebrow({ name: agent.name })}</p>
            <h2 id="agent-values-heading">
              {m.agents_detail_why_heading_prefix({ name: agent.name })}
              <HandAccent>{m.agents_detail_why_heading_accent()}</HandAccent>
            </h2>
          </div>

          <div className={styles.valueGrid}>
            {agent.valueCards.map((card) => (
              <Card key={card.title} className={styles.valueCard}>
                <h3>{card.title}</h3>
                <p>{card.description}</p>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className={shared.band} aria-labelledby="agent-spec-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>{m.agents_detail_spec_eyebrow()}</p>
            <h2 id="agent-spec-heading">
              {m.agents_detail_spec_heading_prefix({ name: agent.name })}
              <HandAccent>{m.brand_name()}</HandAccent>
            </h2>
            <p>{agent.prerequisite}</p>
          </div>

          <div className={styles.specSplit}>
            <Card className={styles.specCard}>
              <h3>{m.agents_detail_spec_card_heading({ name: agent.name })}</h3>
              <dl className={styles.specList}>
                {agent.capabilities.map((cap) => (
                  <div key={cap.label} className={styles.specRow}>
                    <dt>{cap.label}</dt>
                    <dd>{cap.value}</dd>
                  </div>
                ))}
              </dl>
              {agent.officialDocsUrl.startsWith("http") ? (
                <a
                  href={agent.officialDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.prereqLink}
                >
                  {agent.officialDocsLabel} <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              ) : (
                <Link href={agent.officialDocsUrl} className={styles.prereqLink}>
                  {agent.officialDocsLabel} <ArrowRight size={15} aria-hidden="true" />
                </Link>
              )}
            </Card>

            <div className={styles.setupColumn}>
              {agent.setupSteps.map((item) => (
                <div key={item.step} className={styles.setupStepItem}>
                  <span className={shared.numberedIndex}>{item.step}</span>
                  <div>
                    <h4>{item.title}</h4>
                    <p>{item.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {(relatedResources.length > 0 || tutorials.length > 0 || comparisons.length > 0) && (
        <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agent-related-heading">
          <div className={shared.container}>
            <div className={shared.sectionIntro}>
              <p className={shared.eyebrow}>{m.agents_detail_related_eyebrow()}</p>
              <h2 id="agent-related-heading">
                {m.agents_detail_related_heading_prefix()}
                <HandAccent>{agent.name}</HandAccent>
              </h2>
              <p>
                {tutorials.length > 0
                  ? m.agents_detail_related_desc_tutorials({ name: agent.name })
                  : m.agents_detail_related_desc_compare({ name: agent.name })}
              </p>
            </div>

            <div className={useThreeColGrid ? shared.crossGridThree : shared.crossGrid}>
              {relatedResources.map((resource) => (
                <ZoneLink key={resource.href} href={resource.href} zone="main" className={shared.cardLink}>
                  <Card className={styles.crossCard}>
                    <div>
                      <Badge variant="secondary" className="mb-2 h-auto px-2 py-0.5 text-xs">
                        {resource.badge}
                      </Badge>
                      <h3>{resource.title}</h3>
                      <p>{resource.description}</p>
                    </div>
                    <ArrowRight size={18} className="shrink-0" aria-hidden="true" />
                  </Card>
                </ZoneLink>
              ))}
              {tutorials.map((guide) => (
                <DocumentNavigationLink key={guide.slug} href={`/tutorials/${guide.slug}`} className={shared.cardLink}>
                  <Card className={styles.crossCard}>
                    <div>
                      <Badge variant="secondary" className="mb-2 h-auto px-2 py-0.5 text-xs">
                        {m.agents_detail_badge_tutorial()}
                      </Badge>
                      <h3>{guide.title}</h3>
                      <p>{guide.description}</p>
                    </div>
                    <ArrowRight size={18} className="shrink-0" aria-hidden="true" />
                  </Card>
                </DocumentNavigationLink>
              ))}
              {comparisons.map((comparison) => (
                <Link key={comparison.slug} href={`/compare/${comparison.slug}`} className={shared.cardLink}>
                  <Card className={styles.crossCard}>
                    <div>
                      <Badge variant="outline" className="mb-2 h-auto px-2 py-0.5 text-xs">
                        {m.nav_compare()}
                      </Badge>
                      <h3>{m.agents_detail_compare_title({ name: comparison.competitorName })}</h3>
                      <p>{comparison.cardSummary}</p>
                    </div>
                    <ArrowRight size={18} className="shrink-0" aria-hidden="true" />
                  </Card>
                </Link>
              ))}
            </div>
          </div>
        </section>
      )}

      <DirectoryFaqSection
        headingId="agent-faq-heading"
        heading={(
          <>
            {m.agents_detail_faq_heading_prefix({ name: agent.name })}
            <HandAccent>{m.common_faq_heading_accent()}</HandAccent>
          </>
        )}
        faqs={allFaqs}
        afterCard={(
          <div className={shared.siblingStrip} aria-label={m.agents_detail_other_agents_aria()}>
            {otherAgents.map((item) => (
              <Link
                key={item.slug}
                href={`/agents/${item.slug}`}
                data-variant="secondary"
                className={cn(buttonVariants({ variant: "secondary", size: "sm" }), shared.siblingPill)}
              >
                <ProviderLogo provider={item.providerId} className="h-4 w-4" />
                <span>{item.name}</span>
              </Link>
            ))}
          </div>
        )}
      />

      <DirectoryClosingCta
        ariaLabel={m.agents_detail_closing_aria({ name: agent.name })}
        badge={m.agents_detail_closing_badge()}
        heading={(
          <>
            {m.agents_detail_closing_heading_prefix({ name: agent.name })}
            <HandAccent>{m.agents_hub_closing_heading_accent()}</HandAccent>
          </>
        )}
        description={m.agents_detail_closing_desc()}
        actions={(
          <>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              <span>{m.agents_detail_cta_connect({ name: agent.name })}</span>{" "}
              <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <DocumentNavigationLink
              href="/usecases"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              {m.agents_detail_closing_use_cases()}
            </DocumentNavigationLink>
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
