import Link from "next/link"
import { HandAccent } from "@/components/brand/hand-accent"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { ZoneLink } from "@/components/layout/public-layout"
import { DirectoryFaqSection } from "@/components/marketing/directory-shell"
import { AgentsMdGeneratorPageShell } from "@/components/tools/agents-md-generator-tool"
import { ToolLocalFreeStamp } from "@/components/tools/tool-local-free-stamp"
import { Card } from "@/components/ui/card"
import { buildBreadcrumbSchema, buildFaqSchema, serializeJsonLd } from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { AGENTS_MD_TOOL_URL } from "@/lib/tools/agents-md-generator"
import {
  AGENTS_MD_COMPARISON_ROWS,
  AGENTS_MD_GENERATOR_FAQS,
  AGENTS_MD_WHAT_BELONGS,
  AGENTS_MD_WHAT_BREAKS,
} from "@/lib/tools/agents-md-guide"
import styles from "@/components/tools/agents-md-generator.module.css"

const PAGE_TITLE = "Free AGENTS.md & CLAUDE.md Generator for AI Coding Teams"
const PAGE_DESCRIPTION =
  "Generate a clean AGENTS.md or CLAUDE.md file for Claude Code, Codex, Cursor, and multi-agent teams. Free, no login, instant Markdown export and embed code."

export const metadata = buildPublicPageMetadata({
  title: PAGE_TITLE,
  description: PAGE_DESCRIPTION,
  path: "/tools/agents-md-generator",
})

const AGENTS_MD_TOOL_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebApplication",
      name: PAGE_TITLE,
      url: AGENTS_MD_TOOL_URL,
      description: PAGE_DESCRIPTION,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Any",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      publisher: { "@type": "Organization", name: "Alook", url: "https://alook.ai" },
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "AGENTS.md Generator", item: AGENTS_MD_TOOL_URL },
    ]),
    buildFaqSchema(AGENTS_MD_GENERATOR_FAQS),
  ],
})

const CONTAINER_CLASS = "mx-auto w-[calc(100%-32px)] max-w-295 sm:w-[calc(100%-48px)]"
const LINK_CLASS = "font-medium text-foreground underline underline-offset-4 transition-opacity hover:opacity-75"

function AgentsMdPracticalGuide() {
  return (
    <>
      <section className="border-t border-border py-14" aria-labelledby="agents-vs-claude-heading">
        <div className={CONTAINER_CLASS}>
          <div className="mb-7 max-w-180">
            <p className="m-0 font-mono text-xs font-medium text-muted-foreground">File standards</p>
            <h2 id="agents-vs-claude-heading" className="mt-2 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl">
              AGENTS.md vs CLAUDE.md: which file should live in your repo?
            </h2>
            <p className="mt-3 text-base leading-relaxed text-muted-foreground">
              Most engineering teams run more than one local coding agent across the week. Pick one
              primary instruction file so commands, guardrails, and review rules stay consistent
              whether a task runs in Claude Code, OpenAI Codex, Cursor CLI, or OpenCode.
            </p>
          </div>

          <Card className={`${styles.panelCard} gap-0 overflow-hidden p-0`}>
            <table className={styles.comparisonTable}>
              <thead>
                <tr>
                  <th scope="col">Dimension</th>
                  <th scope="col">AGENTS.md</th>
                  <th scope="col">CLAUDE.md</th>
                </tr>
              </thead>
              <tbody>
                {AGENTS_MD_COMPARISON_ROWS.map((row) => (
                  <tr key={row.dimension}>
                    <td className={styles.dimensionCell}>{row.dimension}</td>
                    <td data-label="AGENTS.md">{row.agentsMd}</td>
                    <td data-label="CLAUDE.md">{row.claudeMd}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <p className="mt-4 max-w-[72ch] text-sm leading-relaxed text-muted-foreground">
            When Claude Code, Codex, Cursor, and Copilot all edit the same repository, choose the{" "}
            <strong className="font-semibold text-foreground">Multi-tool bundle</strong> format
            above—or start from one of the 8 ready-made stack templates. Commit your real rules in{" "}
            <code>AGENTS.md</code> and keep <code>CLAUDE.md</code> as a two-line pointer starting
            with <code>@AGENTS.md</code>. Already have a file? Switch to the{" "}
            <strong className="font-semibold text-foreground">Audit Existing</strong> tab to score
            token efficiency, secret leaks, and shell guardrails locally in your browser.
          </p>
        </div>
      </section>

      <section className="border-t border-border py-14" aria-labelledby="what-belongs-heading">
        <div className={CONTAINER_CLASS}>
          <div className="mb-7 max-w-180">
            <p className="m-0 font-mono text-xs font-medium text-muted-foreground">Practical rules</p>
            <h2 id="what-belongs-heading" className="mt-2 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl">
              What belongs in AGENTS.md—and what quietly breaks coding agents
            </h2>
            <p className="mt-3 text-base leading-relaxed text-muted-foreground">
              An effective repository guide reads like a checklist you would hand a senior engineer
              on day one. Every line consumes prompt budget on every turn, so cut narrative history
              and keep rules concrete, testable, and up to date.
            </p>
          </div>

          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
            <Card className={`${styles.panelCard} gap-4 p-4 sm:p-6`}>
              <h3 className="m-0 font-heading text-lg font-semibold">What earns its lines</h3>
              <ul className="m-0 flex list-none flex-col gap-4 p-0">
                {AGENTS_MD_WHAT_BELONGS.map((item) => (
                  <li key={item.title}>
                    <h4 className="m-0 text-base font-semibold text-foreground">{item.title}</h4>
                    <p className="mt-1 mb-0 text-sm leading-relaxed text-muted-foreground">{item.body}</p>
                  </li>
                ))}
              </ul>
            </Card>

            <Card className={`${styles.panelCard} gap-4 p-4 sm:p-6`}>
              <h3 className="m-0 font-heading text-lg font-semibold">What bloats context and causes mistakes</h3>
              <ul className="m-0 flex list-none flex-col gap-4 p-0">
                {AGENTS_MD_WHAT_BREAKS.map((item) => (
                  <li key={item.title}>
                    <h4 className="m-0 text-base font-semibold text-foreground">{item.title}</h4>
                    <p className="mt-1 mb-0 text-sm leading-relaxed text-muted-foreground">{item.body}</p>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        </div>
      </section>

      <section className="border-t border-border py-14" aria-labelledby="scaling-team-heading">
        <div className={CONTAINER_CLASS}>
          <div className="mb-7 max-w-180">
            <p className="m-0 font-mono text-xs font-medium text-muted-foreground">Beyond one terminal</p>
            <h2 id="scaling-team-heading" className="mt-2 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl">
              Scaling from a solo AGENTS.md to shared human-agent collaboration
            </h2>
          </div>

          <div className="flex max-w-[72ch] flex-col gap-4 text-base leading-relaxed text-muted-foreground">
            <p className="m-0">
              A strong <code>AGENTS.md</code> answers <strong className="font-semibold text-foreground">how</strong> an agent edits code inside
              a repository: which test suite to run, how to isolate branches in git worktrees, and
              where to pause before touching production data. That covers a single developer working
              with one terminal. Once two engineers and two coding agents work on the same product
              simultaneously, the bottleneck shifts from syntax rules to live coordination: who owns
              which branch, which agent reviews whose diff, and where humans approve releases.
            </p>
            <p className="m-0">
              Without a shared room, engineers turn into copy-paste bridges—forwarding terminal
              output from{" "}
              <Link href="/agents/claude-code" className={LINK_CLASS}>Claude Code</Link> to{" "}
              <Link href="/agents/codex" className={LINK_CLASS}>OpenAI Codex</Link>, pasting logs
              into chat, and losing context whenever a session closes. Running{" "}
              <ZoneLink href="/blog/claude-code-and-codex-same-team" zone="main" className={LINK_CLASS}>
                Claude Code and Codex on the same team
              </ZoneLink>{" "}
              works much better when both local agents join the same channel as your engineers,
              follow the same <code>AGENTS.md</code> gates, and post commit SHAs plus test evidence
              directly into the thread.
            </p>
            <p className="m-0">
              That is the exact split Alook builds around for{" "}
              <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={LINK_CLASS}>
                human-agent collaboration
              </ZoneLink>
              . Your code, local folders, and CLI credentials stay on your own computer—Alook never
              auto-syncs your local disk. Teammates and clients join invite-only rooms free in any
              browser, local PII privacy filters scrub passwords, API keys, and emails before
              messages leave your machine, and sensitive operations wait for explicit approval cards.
              You bring the AI subscriptions you already pay for with zero token markup across{" "}
              <Link href="/pricing" className={LINK_CLASS}>
                Free ($0), Studio ($20/mo), and House ($40/mo) plans
              </Link>
              .
            </p>
          </div>

          <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-5 text-sm text-muted-foreground">
            <span>Read next:</span>
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={LINK_CLASS}>Human-agent collaboration guide</ZoneLink>
            <span aria-hidden="true">·</span>
            <ZoneLink href="/blog/claude-code-and-codex-same-team" zone="main" className={LINK_CLASS}>Claude Code &amp; Codex on the same team</ZoneLink>
            <span aria-hidden="true">·</span>
            <Link href="/agents/claude-code" className={LINK_CLASS}>Claude Code in Alook</Link>
            <span aria-hidden="true">·</span>
            <Link href="/agents/codex" className={LINK_CLASS}>Codex in Alook</Link>
            <span aria-hidden="true">·</span>
            <Link href="/pricing" className={LINK_CLASS}>Pricing</Link>
          </div>
        </div>
      </section>

      <DirectoryFaqSection
        headingId="agents-md-faq-heading"
        heading={<>AGENTS.md &amp; CLAUDE.md <HandAccent>FAQ</HandAccent></>}
        faqs={AGENTS_MD_GENERATOR_FAQS}
        muted
      />
    </>
  )
}

export default function AgentsMdGeneratorPage() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: AGENTS_MD_TOOL_SCHEMA_JSON }} />
      <AgentsMdGeneratorPageShell
        header={<PublicSiteHeader currentPath="/tools/agents-md-generator" />}
        hero={
          <div className={`${CONTAINER_CLASS} relative`}>
            <header className={`${styles.hero} mx-auto max-w-190 pt-6 pb-5 text-center sm:pt-9 sm:pb-7`}>
              <div className="mb-3 flex justify-end pr-1.5 lg:mb-0 lg:block lg:pr-0">
                <ToolLocalFreeStamp className="lg:absolute lg:top-8 lg:right-2" />
              </div>
              <p className="m-0 font-mono text-xs font-medium text-muted-foreground">Developer tool · Zero login</p>
              <h1 className="mx-auto mt-3">
                AGENTS.md &amp; CLAUDE.md <HandAccent>generator</HandAccent>
              </h1>
              <p className="mx-auto mt-3 max-w-[58ch] text-base leading-relaxed text-muted-foreground text-balance">
                Generate clean multi-agent instructions from stack presets, or audit an existing
                file locally in seconds.
              </p>
            </header>
          </div>
        }
        guide={<AgentsMdPracticalGuide />}
        footer={<LandingFooter />}
      />
    </>
  )
}
