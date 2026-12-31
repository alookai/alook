import Link from "next/link"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import {
  tools_agents_md_guide_comparison_heading,
} from "#paraglide/messages/tools_agents_md_guide_comparison_heading"
import {
  tools_agents_md_guide_editorial_heading,
} from "#paraglide/messages/tools_agents_md_guide_editorial_heading"
import {
  tools_agents_md_guide_twocol_heading,
} from "#paraglide/messages/tools_agents_md_guide_twocol_heading"
import { tools_agents_md_mode_audit } from "#paraglide/messages/tools_agents_md_mode_audit"
import {
  tools_guide_link_claude_code_and_codex_team,
} from "#paraglide/messages/tools_guide_link_claude_code_and_codex_team"
import {
  tools_guide_link_claude_code_and_codex_team_amp,
} from "#paraglide/messages/tools_guide_link_claude_code_and_codex_team_amp"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import {
  tools_guide_link_human_agent_collab_guide,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_guide"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import { tools_guide_link_multi_tool_bundle } from "#paraglide/messages/tools_guide_link_multi_tool_bundle"
import { tools_guide_link_openai_codex } from "#paraglide/messages/tools_guide_link_openai_codex"
import {
  tools_guide_link_plans_free_studio_house_plans,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house_plans"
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
        heading: tools_agents_md_guide_comparison_heading(),
        intro: "Most engineering teams run more than one local coding agent across the week. Pick one primary instruction file so commands, guardrails, and review rules stay consistent whether a task runs in Claude Code, OpenAI Codex, Cursor CLI, or OpenCode.",
        columns: ["Dimension", "AGENTS.md", "CLAUDE.md"],
        rows: AGENTS_MD_COMPARISON_ROWS.map((r) => [r.dimension, r.agentsMd, r.claudeMd] as const),
        footnote: (
          <>
            When Claude Code, Codex, Cursor, and Copilot all edit the same repository, choose the{" "}
            <strong className="font-semibold text-foreground">{tools_guide_link_multi_tool_bundle()}</strong>{" "}
            format above—or start from one of the 8 ready-made stack templates. Commit your real rules in{" "}
            <code>AGENTS.md</code> and keep <code>CLAUDE.md</code> as a two-line pointer starting with{" "}
            <code>@AGENTS.md</code>. Already have a file? Switch to the{" "}
            <strong className="font-semibold text-foreground">{tools_agents_md_mode_audit()}</strong>{" "}
            tab to score token efficiency, secret leaks, and shell guardrails locally in your browser.
          </>
        ),
      }}
      twoColumn={{
        headingId: "what-belongs-heading",
        eyebrow: "Practical rules",
        heading: tools_agents_md_guide_twocol_heading(),
        intro: "An effective repository guide reads like a checklist you would hand a senior engineer on day one. Every line consumes prompt budget on every turn, so cut narrative history and keep rules concrete, testable, and up to date.",
        leftTitle: "What earns its lines",
        leftItems: AGENTS_MD_WHAT_BELONGS,
        rightTitle: "What bloats context and causes mistakes",
        rightItems: AGENTS_MD_WHAT_BREAKS,
      }}
      editorial={{
        headingId: "scaling-team-heading",
        eyebrow: "Beyond one terminal",
        heading: tools_agents_md_guide_editorial_heading(),
        paragraphs: [
          <>A strong <code>AGENTS.md</code> answers <strong className="font-semibold text-foreground">how</strong> an agent edits code inside a repository: which test suite to run, how to isolate branches in git worktrees, and where to pause before touching production data. Once two engineers and two coding agents work on the same product simultaneously, the bottleneck shifts from syntax rules to live coordination: who owns which branch, which agent reviews whose diff, and where humans approve releases.</>,
          <>
            Without a shared room, engineers turn into copy-paste bridges—forwarding terminal output from{" "}
            <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> to{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_openai_codex()}
            </Link>
            , pasting logs into chat, and losing context whenever a session closes. Running{" "}
            <ZoneLink
              href="/blog/claude-code-and-codex-same-team"
              zone="main"
              className={TOOL_GUIDE_LINK_CLASS}
            >
              {tools_guide_link_claude_code_and_codex_team()}
            </ZoneLink>{" "}
            works much better when both local agents join the same channel as your engineers, follow the same{" "}
            <code>AGENTS.md</code> gates, and post commit SHAs plus test evidence directly into the thread.
          </>,
          <>
            That is the exact split Alook builds around for{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            . Your code, local folders, and CLI credentials stay on your own computer—Alook never auto-syncs your
            local disk. Teammates and clients join invite-only rooms free in any browser, local privacy filters block
            messages containing passwords, API keys, or emails before they leave your computer, and sensitive
            operations wait for explicit approval cards across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house_plans()}
            </Link>
            .
          </>,
        ],
        extraLinks: [
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_guide(),
            isBlog: true,
          },
          {
            href: "/blog/claude-code-and-codex-same-team",
            label: tools_guide_link_claude_code_and_codex_team_amp(),
            isBlog: true,
          },
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="agents-md-faq-heading"
      faqHeading={<>AGENTS.md &amp; CLAUDE.md <HandAccent>FAQ</HandAccent></>}
      faqs={AGENTS_MD_GENERATOR_FAQS}
    />
  )
}
