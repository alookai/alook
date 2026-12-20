import Link from "next/link"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { AgentsMdGeneratorWorkbench } from "@/components/tools/agents-md-generator-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { AGENTS_MD_COMPARISON_ROWS, AGENTS_MD_GENERATOR_FAQS, AGENTS_MD_WHAT_BELONGS, AGENTS_MD_WHAT_BREAKS } from "@/lib/tools/agents-md-guide"

const PAGE_TITLE = "Free AGENTS.md & CLAUDE.md Generator for AI Coding Teams"
const PAGE_DESCRIPTION = "Generate a clean AGENTS.md or CLAUDE.md file for Claude Code, Codex, Cursor, and multi-agent teams. Free, no login, instant Markdown export and embed code."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/agents-md-generator" })

export default function AgentsMdGeneratorPage() {
  return (
    <ToolRoutePage
      slug="agents-md-generator"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="AGENTS.md Generator"
      breadcrumbLabel="AGENTS.md Generator"
      eyebrow="Developer tool · Zero login"
      heading={<>AGENTS.md &amp; CLAUDE.md <HandAccent>generator</HandAccent></>}
      subtitle="Generate clean multi-agent instructions from stack presets, or audit an existing file locally in seconds."
      embedTitle="AGENTS.md & CLAUDE.md Generator"
      embedSubtitle="Zero-login Markdown export"
      embedPoweredBy="Powered by Alook AGENTS.md Generator"
      workbench={<AgentsMdGeneratorWorkbench />}
      comparison={{
        headingId: "agents-vs-claude-heading",
        eyebrow: "File standards",
        heading: "AGENTS.md vs CLAUDE.md: which file should live in your repo?",
        intro: "Most engineering teams run more than one local coding agent across the week. Pick one primary instruction file so commands, guardrails, and review rules stay consistent whether a task runs in Claude Code, OpenAI Codex, Cursor CLI, or OpenCode.",
        columns: ["Dimension", "AGENTS.md", "CLAUDE.md"],
        rows: AGENTS_MD_COMPARISON_ROWS.map((r) => [r.dimension, r.agentsMd, r.claudeMd] as const),
        footnote: <>When Claude Code, Codex, Cursor, and Copilot all edit the same repository, choose the <strong className="font-semibold text-foreground">Multi-tool bundle</strong> format above—or start from one of the 8 ready-made stack templates. Commit your real rules in <code>AGENTS.md</code> and keep <code>CLAUDE.md</code> as a two-line pointer starting with <code>@AGENTS.md</code>. Already have a file? Switch to the <strong className="font-semibold text-foreground">Audit Existing</strong> tab to score token efficiency, secret leaks, and shell guardrails locally in your browser.</>,
      }}
      twoColumn={{
        headingId: "what-belongs-heading",
        eyebrow: "Practical rules",
        heading: "What belongs in AGENTS.md—and what quietly breaks coding agents",
        intro: "An effective repository guide reads like a checklist you would hand a senior engineer on day one. Every line consumes prompt budget on every turn, so cut narrative history and keep rules concrete, testable, and up to date.",
        leftTitle: "What earns its lines",
        leftItems: AGENTS_MD_WHAT_BELONGS,
        rightTitle: "What bloats context and causes mistakes",
        rightItems: AGENTS_MD_WHAT_BREAKS,
      }}
      editorial={{
        headingId: "scaling-team-heading",
        eyebrow: "Beyond one terminal",
        heading: "Scaling from a solo AGENTS.md to shared human-agent collaboration",
        paragraphs: [
          <>A strong <code>AGENTS.md</code> answers <strong className="font-semibold text-foreground">how</strong> an agent edits code inside a repository: which test suite to run, how to isolate branches in git worktrees, and where to pause before touching production data. Once two engineers and two coding agents work on the same product simultaneously, the bottleneck shifts from syntax rules to live coordination: who owns which branch, which agent reviews whose diff, and where humans approve releases.</>,
          <>Without a shared room, engineers turn into copy-paste bridges—forwarding terminal output from <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> to <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>OpenAI Codex</Link>, pasting logs into chat, and losing context whenever a session closes. Running <ZoneLink href="/blog/claude-code-and-codex-same-team" zone="main" className={TOOL_GUIDE_LINK_CLASS}>Claude Code and Codex on the same team</ZoneLink> works much better when both local agents join the same channel as your engineers, follow the same <code>AGENTS.md</code> gates, and post commit SHAs plus test evidence directly into the thread.</>,
          <>That is the exact split Alook builds around for <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>human-agent collaboration</ZoneLink>. Your code, local folders, and CLI credentials stay on your own computer—Alook never auto-syncs your local disk. Teammates and clients join invite-only rooms free in any browser, local privacy filters block messages containing passwords, API keys, or emails before they leave your computer, and sensitive operations wait for explicit approval cards across <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>Free ($0), Studio ($20/mo), and House ($40/mo) plans</Link>.</>,
        ],
        extraLinks: [{ href: "/blog/human-agent-collaboration", label: "Human-agent collaboration guide", isBlog: true }, { href: "/blog/claude-code-and-codex-same-team", label: "Claude Code & Codex on the same team", isBlog: true }, { href: "/agents/claude-code", label: "Claude Code in Alook" }, { href: "/agents/codex", label: "Codex in Alook" }, { href: "/pricing", label: "Pricing" }],
      }}
      faqHeadingId="agents-md-faq-heading"
      faqHeading={<>AGENTS.md &amp; CLAUDE.md <HandAccent>FAQ</HandAccent></>}
      faqs={AGENTS_MD_GENERATOR_FAQS}
    />
  )
}
