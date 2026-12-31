import Link from "next/link"
import { agents_res_claude_context_title } from "#paraglide/messages/agents_res_claude_context_title"
import { nav_security } from "#paraglide/messages/nav_security"
import {
  tools_cost_guide_comparison_heading,
} from "#paraglide/messages/tools_cost_guide_comparison_heading"
import {
  tools_cost_guide_editorial_heading,
} from "#paraglide/messages/tools_cost_guide_editorial_heading"
import { tools_cost_guide_twocol_heading } from "#paraglide/messages/tools_cost_guide_twocol_heading"
import { tools_guide_link_alook_pricing } from "#paraglide/messages/tools_guide_link_alook_pricing"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import { tools_guide_link_download_alook } from "#paraglide/messages/tools_guide_link_download_alook"
import {
  tools_guide_link_human_agent_collab_rooms,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_rooms"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import { tools_guide_link_openai_codex } from "#paraglide/messages/tools_guide_link_openai_codex"
import {
  tools_guide_link_plans_free_studio_house_selfhost,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house_selfhost"
import { tools_guide_link_security_overview } from "#paraglide/messages/tools_guide_link_security_overview"
import * as m from "#paraglide/messages"
import { ArrowRight, BarChart3 } from "@/components/icons/lucide"
import { HandAccent } from "@/components/brand/hand-accent"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ZoneLink } from "@/components/layout/public-layout"
import { AiAgentCostCalculatorWorkbench } from "@/components/tools/ai-agent-cost-calculator-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { TOOL_CONTAINER_CLASS } from "@/lib/tools/tool-shared"
import { COST_CALCULATOR_FAQS, COST_MODEL_COMPARISON_ROWS, COST_OPTIMIZATION_PRACTICES, COST_OVERPAY_TRAPS } from "@/lib/tools/ai-agent-cost-guide"

const PAGE_TITLE = "AI Agent Cost Calculator: Claude, Codex & Teams — Alook"
const PAGE_DESCRIPTION = "Estimate monthly and annual AI coding agent costs for Claude Code, Codex, Cursor, and API teams. Compare cloud seat markup vs zero-markup Alook plans."
const USAGE_KPIS = [
  ["Total tokens", "42.8M", "72% cached"],
  ["Est. API value", "~$318", "on $20/mo Studio"],
  ["Active agent time", "64h\u00A020m", "5\u00A0bots · 3\u00A0machines"],
] as const
const USAGE_MIX = [["Output 5.1M", "bg-primary"], ["New input 6.9M", "bg-primary/55"], ["Cached 30.8M", "bg-foreground/25"]] as const
const USAGE_ROWS = [
  {
    rank: "1st",
    variant: "default" as const,
    provider: "claude",
    name: "Claude Code",
    meta: "MacBook Pro · 2\u00A0bots · Opus & Sonnet",
    filled: 10,
    fillClass: "bg-primary",
    tokens: "24.6M",
    est: "~$194 est.",
  },
  {
    rank: "2nd",
    variant: "secondary" as const,
    provider: "codex",
    name: "Codex CLI",
    meta: "Studio box · 2\u00A0bots · GPT-5.4",
    filled: 6,
    fillClass: "bg-primary/65",
    tokens: "12.4M",
    est: "~$86 est.",
  },
  {
    rank: "3rd",
    variant: "outline" as const,
    provider: "cursor",
    name: "Cursor CLI",
    meta: "MacBook Pro · 1\u00A0bot · Composer",
    filled: 3,
    fillClass: "bg-primary/65",
    tokens: "5.8M",
    est: "~$38 est.",
  },
] as const

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/ai-agent-cost-calculator" })

function UsageTrackingClosingCta() {
  return (
    <section className="py-16" aria-labelledby="usage-tracking-cta-heading" data-testid="usage-tracking-cta">
      <div className={TOOL_CONTAINER_CLASS}>
        <div className="grid grid-cols-1 items-center gap-7 rounded-2xl bg-primary/6 p-5 sm:p-8 lg:grid-cols-12">
          <div className="flex min-w-0 flex-col gap-3 lg:col-span-5">
            <p className="m-0 font-mono text-xs font-medium text-muted-foreground">
              {m.tools_cost_usage_eyebrow()}
            </p>
            <h2
              id="usage-tracking-cta-heading"
              className="m-0 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl"
            >
              {m.tools_cost_usage_heading()}
            </h2>
            <p className="m-0 text-sm leading-relaxed text-muted-foreground">
              {m.tools_cost_usage_body()}
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link href="/download" className={buttonVariants({ size: "lg", className: "px-4" })}>
                {m.tools_cost_usage_cta_start()}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
              <Link
                href="/pricing"
                className={buttonVariants({ variant: "outline", size: "lg", className: "px-4" })}
              >
                {m.security_self_host_compare_link()}
              </Link>
            </div>
          </div>

          <Card
            className="min-w-0 gap-4 rounded-2xl bg-card p-4 shadow-xs sm:p-5 lg:col-span-7"
            aria-label={m.tools_cost_usage_card_aria()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 font-heading text-sm font-semibold">
                <BarChart3 className="size-4 text-primary" aria-hidden="true" />
                {m.tools_cost_usage_card_title()}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary" className="font-mono text-xs">
                  {m.tools_cost_usage_badge_days()}
                </Badge>
                <Badge variant="outline" className="font-mono text-xs">
                  {m.tools_cost_usage_badge_auto()}
                </Badge>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {USAGE_KPIS.map(([label, val, sub]) => (
                <div key={label} className="rounded-xl bg-muted/45 px-3 py-2.5">
                  <span className="block text-xs text-muted-foreground">{label}</span>
                  <span className="mt-0.5 block font-heading text-lg font-semibold tabular-nums">{val}</span>
                  <span className="block font-mono text-xs tabular-nums text-muted-foreground">{sub}</span>
                </div>
              ))}
            </div>
            <div className="flex flex-col gap-1.5">
              <div aria-hidden="true" className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
                <span className="h-full w-[12%] bg-primary" />
                <span className="h-full w-[16%] bg-primary/55" />
                <span className="h-full w-[72%] bg-foreground/20" />
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground tabular-nums">
                {USAGE_MIX.map(([label, dot]) => (
                  <span key={label} className="inline-flex items-center gap-1.5">
                    <span className={`size-2 rounded-full ${dot}`} aria-hidden="true" />
                    {label}
                  </span>
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-3 pb-1 text-xs font-medium text-muted-foreground sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6rem]">
                <span>{m.tools_cost_usage_col_rank()}</span>
                <span>{m.tools_cost_usage_col_agent()}</span>
                <span className="hidden text-right sm:block">{m.tools_cost_usage_col_share()}</span>
                <span className="text-right">{m.tools_cost_usage_col_tokens()}</span>
              </div>
              <div className="flex flex-col gap-1.5">
                {USAGE_ROWS.map((row) => (
                  <div
                    key={row.name}
                    className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-3 py-1.5 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6rem]"
                  >
                    <Badge variant={row.variant} className="w-10 justify-center px-1.5 font-mono text-xs tabular-nums">
                      {row.rank}
                    </Badge>
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
                        <ProviderLogo provider={row.provider} className="size-4" />
                      </span>
                      <div className="min-w-0">
                        <span className="block truncate text-sm font-medium leading-snug text-foreground">
                          {row.name}
                        </span>
                        <span className="block truncate text-xs leading-snug text-muted-foreground">
                          {row.meta}
                        </span>
                      </div>
                    </div>
                    <span aria-hidden="true" className="hidden items-center gap-0.5 sm:inline-flex">
                      {Array.from({ length: 10 }, (_, i) => (
                        <span
                          key={i}
                          className={`h-2.5 w-2 rounded-xs ${i < row.filled ? row.fillClass : "bg-muted"}`}
                        />
                      ))}
                    </span>
                    <div className="text-right font-mono tabular-nums">
                      <span className="block text-sm font-semibold text-foreground">{row.tokens}</span>
                      <span className="block text-xs text-muted-foreground">{row.est}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <p className="m-0 pt-1 text-xs text-muted-foreground">
              {m.tools_cost_usage_footnote()}
            </p>
          </Card>
        </div>
      </div>
    </section>
  )
}

export default function AiAgentCostCalculatorPage() {
  return (
    <ToolRoutePage
      slug="ai-agent-cost-calculator" title={PAGE_TITLE} description={PAGE_DESCRIPTION}
      breadcrumbName="AI Agent Cost Calculator" breadcrumbLabel="AI Agent Cost Calculator"
      eyebrow="Developer tool · Zero login" heading={<>AI agent cost <HandAccent>calculator</HandAccent></>}
      subtitle="Model monthly and annual AI coding agent spend for Claude Code, Codex CLI, Cursor, and direct API teams—and compare cloud seat markup against zero-markup Alook plans."
      embedTitle="AI Agent Cost Calculator" embedSubtitle="100% browser-local AI coding agent budget estimator" embedPoweredBy="Powered by Alook AI Agent Cost Calculator"
      workbench={<AiAgentCostCalculatorWorkbench />}
      comparison={{
        headingId: "agent-pricing-models-heading",
        eyebrow: "Pricing comparison",
        heading: tools_cost_guide_comparison_heading(),
        intro: "Most engineering teams already pay for Claude Code, Codex CLI, Cursor, or direct provider APIs. The real budget divergence happens in the collaboration layer: per-seat cloud wrappers multiply cost by every human reviewer and add token markup, while Alook keeps human seats at $0 and scales only by active bots and online machines.",
        columns: ["Plan or model", "Billing unit & limits", "Best fit for engineering teams"],
        rows: COST_MODEL_COMPARISON_ROWS.map((r) => [r.model, r.billingUnit, r.bestFor] as const),
      }}
      twoColumn={{
        headingId: "agent-cost-discipline-heading",
        eyebrow: "Budget discipline",
        heading: tools_cost_guide_twocol_heading(),
        intro: "Before approving another cloud agent workspace invoice, separate what you pay model providers from what you pay for team rooms, idle containers, and seat licenses.",
        leftTitle: "Common budget traps",
        leftItems: COST_OVERPAY_TRAPS,
        rightTitle: "Cost-saving team practices",
        rightItems: COST_OPTIMIZATION_PRACTICES,
      }}
      editorial={{
        headingId: "agent-team-economics-heading",
        eyebrow: "Multi-agent economics",
        heading: tools_cost_guide_editorial_heading(),
        paragraphs: [
          <>
            When an engineering team moves from solo terminal sessions to shared human-agent collaboration, the
            workspace bill should not grow every time a designer, founder, QA engineer, or client joins a channel to
            review progress. With Alook,{" "}
            <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> and{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_openai_codex()}
            </Link>{" "}
            stay on the developer laptops and build machines you already own, reusing your existing AI subscriptions
            with zero token markup.
          </>,
          <>
            Human teammates and external clients join invite-only channels free in any browser or mobile app—and bots
            connected by teammates never count against your personal quota. Local files and credentials remain on your
            hardware, protected by built-in local PII filters before messages leave your machine;
            {" "}review our{" "}
            <Link href="/security" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_security_overview()}
            </Link>{" "}
            or read our engineering breakdown on{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_rooms()}
            </ZoneLink>
            .
          </>,
          <>
            Compare full limits across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house_selfhost()}
            </Link>
            , measure single-session prompt caching and MCP token tax in our{" "}
            <Link href="/tools/claude-context-window-calculator" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_claude_context_title()}
            </Link>
            , or{" "}
            <Link href="/download" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_download_alook()}
            </Link>{" "}
            to pair your first local machine in minutes.
          </>,
        ],
        extraLinks: [
          { href: "/pricing", label: tools_guide_link_alook_pricing() },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
          { href: "/security", label: nav_security() },
        ],
      }}
      faqHeadingId="cost-calculator-faq-heading" faqHeading={<>AI agent cost calculator <HandAccent>FAQ</HandAccent></>} faqs={COST_CALCULATOR_FAQS}
      closingCta={<UsageTrackingClosingCta />}
    />
  )
}
