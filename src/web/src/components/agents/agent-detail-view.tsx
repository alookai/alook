import Link from "next/link"
import { ArrowRight, ArrowUpRight } from "@/components/icons/lucide"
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
      badge: "Group chat",
      title: "Claude group chat for teams",
      description: "Put teammates and your local Claude Code in one shared room without sharing your Anthropic login or pasting transcripts.",
    },
    {
      href: "/tools/claude-code-session-viewer",
      badge: "Free tool",
      title: "Claude Code session viewer",
      description: "Inspect local JSONL sessions, scrub keys, and export handoffs offline.",
    },
    {
      href: "/tools/codex-config-generator",
      badge: "Free tool",
      title: "Codex CLI config.toml generator",
      description: "Build and validate Codex CLI config.toml files, custom providers, and CLI -c overrides offline.",
    },
    {
      href: "/tools/agents-md-generator",
      badge: "Free tool",
      title: "AGENTS.md & CLAUDE.md generator",
      description: "Generate and audit shared repo instruction files locally in your browser.",
    },
    {
      href: "/tools/claude-code-guardrails-builder",
      badge: "Free tool",
      title: "Claude Code guardrails & hooks builder",
      description: "Build settings.json permissions, PreToolUse hooks, and simulate deny > ask > allow locally.",
    },
    {
      href: "/tools/claude-context-window-calculator",
      badge: "Free tool",
      title: "Claude Code context window calculator",
      description: "Audit CLAUDE.md and MCP token overhead, prompt caching, and auto-compaction headroom offline.",
    },
    {
      href: "/blog/remote-control-claude-code-and-codex-from-phone",
      badge: "Guide",
      title: "Remote control Claude Code from phone",
      description: "Steer local Claude Code sessions from mobile and fix Remote Control errors.",
    },
  ],
  codex: [
    {
      href: "/chatgpt-group-chat",
      badge: "Group chat",
      title: "ChatGPT & Codex group chat",
      description: "Collaborate with teammates and your local OpenAI Codex agent in one shared group chat instead of copying terminal output.",
    },
    {
      href: "/tools/codex-config-generator",
      badge: "Free tool",
      title: "Codex CLI config.toml generator",
      description: "Build and validate Codex CLI config.toml files, custom providers, and CLI -c overrides offline.",
    },
    {
      href: "/tools/agents-md-generator",
      badge: "Free tool",
      title: "AGENTS.md generator",
      description: "Generate and audit AGENTS.md repo rules for Codex locally offline.",
    },
    {
      href: "/tools/mcp-config-converter",
      badge: "Free tool",
      title: "MCP config converter",
      description: "Convert Codex config.toml MCP servers to Claude Code, Cursor, or OpenCode.",
    },
    {
      href: "/blog/remote-control-claude-code-and-codex-from-phone",
      badge: "Guide",
      title: "Remote control Codex CLI from phone",
      description: "Steer local Codex CLI sessions from your phone without SSH or port forwarding.",
    },
  ],
  cursor: [
    {
      href: "/tools/codex-config-generator",
      badge: "Free tool",
      title: "Codex CLI config.toml generator",
      description: "Build and validate Codex CLI config.toml files, custom providers, and CLI -c overrides offline.",
    },
    {
      href: "/tools/agents-md-generator",
      badge: "Free tool",
      title: "AGENTS.md & rules generator",
      description: "Generate and audit shared AGENTS.md and Cursor rules files offline.",
    },
    {
      href: "/tools/mcp-config-converter",
      badge: "Free tool",
      title: "MCP config converter",
      description: "Convert Cursor MCP JSON configs to Codex TOML, Claude Code, or OpenCode.",
    },
    {
      href: "/tools/skill-md-generator",
      badge: "Free tool",
      title: "SKILL.md generator & linter",
      description: "Build and validate reusable agent skill files offline in your browser.",
    },
  ],
  opencode: [
    {
      href: "/tools/opencode-config-generator",
      badge: "Free tool",
      title: "OpenCode opencode.json config builder",
      description: "Build, lint, and convert opencode.json and opencode.jsonc files with providers, agents, and MCP servers offline.",
    },
    {
      href: "/tools/skill-md-generator",
      badge: "Free tool",
      title: "SKILL.md generator & linter",
      description: "Build and validate reusable SKILL.md instruction files offline in your browser.",
    },
  ],
  grok: [
    {
      href: "/blog/grok-bot-alternatives",
      badge: "Alternatives",
      title: "7 Best Grok Bot alternatives",
      description: "Compare local, open-source, and team-ready Grok Bot alternatives in 2026.",
    },
  ],
}

function buildAgentSchema(agent: AgentRuntimePage) {
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: `${agent.name} in Alook — Local Multi-Agent Collaboration`,
        url: `https://alook.ai/agents/${agent.slug}`,
        description: agent.heroDescription,
      },
      buildBreadcrumbSchema([
        { name: "Home", item: "https://alook.ai/" },
        { name: "Agents", item: "https://alook.ai/agents" },
        { name: agent.name, item: `https://alook.ai/agents/${agent.slug}` },
      ]),
      {
        "@type": "HowTo",
        name: `How to connect ${agent.name} to Alook`,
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
      <DirectoryBreadcrumb sectionLabel="Agents" sectionHref="/agents" currentLabel={agent.name} />

      <section className={`${shared.container} ${styles.hero} ${styles.heroDetail}`} aria-labelledby="agent-hero-heading">
        <div className={shared.heroCopy}>
          <p className={shared.eyebrow}>
            <ProviderLogo provider={agent.providerId} className="h-3.5 w-3.5" />
            <span>{agent.vendor} · {agent.category}</span>
          </p>
          <h1 id="agent-hero-heading">
            Bring <HandAccent>{agent.name.replaceAll(" ", "\u00A0")}</HandAccent> into team chat
          </h1>
          <p className={shared.heroLead}>{agent.heroDescription}</p>
          <div className={shared.heroActions}>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              Connect {agent.name} <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <Link
              href="/agents"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              All supported agents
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

        <div className={styles.appPreviewFrame} role="img" aria-label={`Alook channel conversation with ${agent.name}`}>
          <AgentChannelPreview agent={agent} />
        </div>
      </section>

      <section className={`${shared.band} ${shared.bandMuted}`} aria-labelledby="agent-values-heading">
        <div className={shared.container}>
          <div className={shared.sectionIntro}>
            <p className={shared.eyebrow}>Why run {agent.name} in Alook</p>
            <h2 id="agent-values-heading">
              Give {agent.name} a room. Get real work <HandAccent>done</HandAccent>.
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
            <p className={shared.eyebrow}>Setup &amp; capabilities</p>
            <h2 id="agent-spec-heading">
              How {agent.name} works in <HandAccent>Alook</HandAccent>
            </h2>
            <p>{agent.prerequisite}</p>
          </div>

          <div className={styles.specSplit}>
            <Card className={styles.specCard}>
              <h3>What {agent.name} can do in Alook</h3>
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
              <p className={shared.eyebrow}>Pair &amp; compare</p>
              <h2 id="agent-related-heading">
                Go further with <HandAccent>{agent.name}</HandAccent>
              </h2>
              <p>
                {tutorials.length > 0
                  ? `Pair ${agent.name} with other AI tools in step-by-step tutorials, or compare Alook with cloud-hosted alternatives.`
                  : `Compare running ${agent.name} on your own computer in Alook against cloud-hosted alternatives.`}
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
                      <Badge variant="secondary" className="mb-2 h-auto px-2 py-0.5 text-xs">Tutorial</Badge>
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
                      <Badge variant="outline" className="mb-2 h-auto px-2 py-0.5 text-xs">Compare</Badge>
                      <h3>Alook vs {comparison.competitorName}</h3>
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
        heading={<>{agent.name} on Alook, <HandAccent>answered</HandAccent></>}
        faqs={allFaqs}
        afterCard={(
          <div className={shared.siblingStrip} aria-label="Other supported agents">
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
        ariaLabel={`Start with ${agent.name}`}
        badge="Local machine · Shared rooms"
        heading={<>Put {agent.name} in the room with your <HandAccent>team</HandAccent></>}
        description="Open a room in 30 seconds on the laptop you already use, keep your local files private, and invite teammates or clients by link."
        actions={(
          <>
            <DocumentNavigationLink
              href="/sign-in"
              data-variant="default"
              className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
            >
              Connect {agent.name} <ArrowRight size={16} aria-hidden="true" />
            </DocumentNavigationLink>
            <DocumentNavigationLink
              href="/usecases"
              data-variant="secondary"
              className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
            >
              See use cases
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
