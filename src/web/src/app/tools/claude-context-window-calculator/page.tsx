import Link from "next/link"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import {
  tools_context_guide_comparison_heading,
} from "#paraglide/messages/tools_context_guide_comparison_heading"
import {
  tools_context_guide_editorial_heading,
} from "#paraglide/messages/tools_context_guide_editorial_heading"
import { tools_context_guide_twocol_heading } from "#paraglide/messages/tools_context_guide_twocol_heading"
import { tools_guide_link_ai_agent_cost_calc } from "#paraglide/messages/tools_guide_link_ai_agent_cost_calc"
import {
  tools_guide_link_claude_code_guardrails_builder,
} from "#paraglide/messages/tools_guide_link_claude_code_guardrails_builder"
import { tools_guide_link_claude_code_memory } from "#paraglide/messages/tools_guide_link_claude_code_memory"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import {
  tools_guide_link_keeping_context_sessions,
} from "#paraglide/messages/tools_guide_link_keeping_context_sessions"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import { tools_guide_link_session_viewer } from "#paraglide/messages/tools_guide_link_session_viewer"
import { tools_guide_link_shared_context_agents } from "#paraglide/messages/tools_guide_link_shared_context_agents"
import { tools_guide_link_sharing_context_agents } from "#paraglide/messages/tools_guide_link_sharing_context_agents"
import { tools_guide_link_try_alook_free } from "#paraglide/messages/tools_guide_link_try_alook_free"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { ClaudeContextCalculatorWorkbench } from "@/components/tools/claude-context-calculator-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { CONTEXT_BLOAT_SOURCES, CONTEXT_CALCULATOR_FAQS, CONTEXT_MODEL_ROWS, CONTEXT_REDUCTION_PLAYBOOK } from "@/lib/tools/claude-context-guide"

const PAGE_TITLE = "Claude Code Context Window & Token Calculator — Alook"
const PAGE_DESCRIPTION = "Count tokens and visualize Claude Code, Codex, and Gemini context window usage locally. Audit CLAUDE.md and MCP overhead, prompt caching, and context bloat."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/claude-context-window-calculator" })

export default function ClaudeContextWindowCalculatorPage() {
  return (
    <ToolRoutePage
      slug="claude-context-window-calculator"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="Claude Context Window Calculator"
      breadcrumbLabel="Context window calculator"
      eyebrow="Developer tool · Zero upload"
      heading={<>Claude Code context window &amp; token <HandAccent>calculator</HandAccent></>}
      subtitle="Count tokens and visualize Claude Code, Codex, and Gemini context budgets locally—audit CLAUDE.md and MCP schema overhead, 5m vs 1h prompt caching, and .claudeignore bloat."
      embedTitle="Claude Code Context Window & Token Calculator"
      embedSubtitle="100% browser-local token counter & context waterfall"
      embedPoweredBy="Powered by Alook Context Window Calculator"
      workbench={<ClaudeContextCalculatorWorkbench />}
      comparison={{
        headingId: "context-models-heading",
        eyebrow: "Window & tokenizer comparison",
        heading: tools_context_guide_comparison_heading(),
        intro: "Raw context limits tell only half the story. Coding agents start every turn with system prompts, instruction files, and MCP tool schemas already occupying the window—and Anthropic vs. OpenAI tokenizers split punctuation-heavy TypeScript and JSON differently.",
        columns: ["Model family", "Context window & compaction", "Practical coding impact"],
        rows: CONTEXT_MODEL_ROWS.map((r) => [r.model, r.window, r.notes] as const),
        monoMiddle: true,
        footnote: (
          <>
            Planning team-wide monthly agent spend rather than single-session context? Pair this tool with our{" "}
            <Link href="/tools/ai-agent-cost-calculator" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_ai_agent_cost_calc()}
            </Link>
            , inspect finished transcripts in the{" "}
            <Link href="/tools/claude-code-session-viewer" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_session_viewer()}
            </Link>
            , or tighten tool permissions with the{" "}
            <Link href="/tools/claude-code-guardrails-builder" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_claude_code_guardrails_builder()}
            </Link>
            .
          </>
        ),
      }}
      twoColumn={{
        headingId: "context-bloat-heading",
        eyebrow: "Context rot & optimization",
        heading: tools_context_guide_twocol_heading(),
        intro: "Most auto-compaction surprises come from invisible baseline overhead rather than your actual prompt. Auditing MCP schemas, CLAUDE.md size, and ignored files restores tens of thousands of tokens of working room.",
        leftTitle: "What quietly drains your window",
        leftItems: CONTEXT_BLOAT_SOURCES,
        rightTitle: "Practical ways to reclaim tokens",
        rightItems: CONTEXT_REDUCTION_PLAYBOOK,
      }}
      editorial={{
        headingId: "context-multi-agent-heading",
        eyebrow: "Scaling past one window",
        heading: tools_context_guide_editorial_heading(),
        paragraphs: [
          <>Once a coding session crosses roughly 80% of a 200K context window, auto-compaction (<code>/compact</code>) condenses earlier turns so the loop can continue. Compaction keeps sessions alive, yet every summary rounds off exact line numbers, subtle API constraints, and earlier test findings—producing context rot right when you are polishing the hardest edge cases. Measuring fixed baseline overhead before a big refactor shows immediately whether your MCP servers and root instruction files leave enough headroom for multi-turn verification.</>,
          <>Keeping a tight baseline starts with separating always-loaded rules from on-demand workflows: trim root <code>CLAUDE.md</code> or <code>AGENTS.md</code> down to deterministic build and test commands, offload niche playbooks into <code>SKILL.md</code> folders, exclude lockfiles and build directories in <code>.claudeignore</code>, and prune global MCP servers you are not calling in the current repository. Even removing 25 idle MCP tools reclaims more than 15,000 tokens on every turn.</>,
          <>
            Prompt caching dramatically lowers the dollar cost of repeating a large shared prefix across turns: a
            5-minute ephemeral cache breaks even by turn 2, while a 1-hour extended cache protects teams that pause
            between CI runs and human reviews. Still, caching reduces cost without expanding model attention;
            {" "}keeping
            each window focused remains essential for accuracy. Read our deep dives on{" "}
            <ZoneLink href="/blog/claude-code-memory" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_claude_code_memory()}
            </ZoneLink>
            ,{" "}
            <ZoneLink
              href="/blog/keep-context-across-coding-agent-sessions"
              zone="main"
              className={TOOL_GUIDE_LINK_CLASS}
            >
              {tools_guide_link_keeping_context_sessions()}
            </ZoneLink>
            , and{" "}
            <ZoneLink href="/blog/shared-context-between-agents" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_sharing_context_agents()}
            </ZoneLink>
            .
          </>,
          <>
            One overloaded agent window hits compaction fast. Split frontend, backend, and review across separate
            local agents—Claude Code, OpenAI Codex, and OpenCode—inside one shared Alook room so each agent keeps a
            clean context window while teammates collaborate with zero per-seat human fees. Explore{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            , compare{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            , or{" "}
            <Link href="/" className={TOOL_GUIDE_LINK_CLASS}>{tools_guide_link_try_alook_free()}</Link>.
          </>,
        ],
        extraLinks: [
          {
            href: "/blog/shared-context-between-agents",
            label: tools_guide_link_shared_context_agents(),
            isBlog: true,
          },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/blog/claude-code-memory", label: tools_guide_link_claude_code_memory(), isBlog: true },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="context-calculator-faq-heading"
      faqHeading={<>Context window &amp; token calculator <HandAccent>FAQ</HandAccent></>}
      faqs={CONTEXT_CALCULATOR_FAQS}
    />
  )
}
