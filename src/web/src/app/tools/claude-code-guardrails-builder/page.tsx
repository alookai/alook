import Link from "next/link"
import { agents_res_agents_md_claude_title } from "#paraglide/messages/agents_res_agents_md_claude_title"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import { nav_security } from "#paraglide/messages/nav_security"
import {
  tools_guardrails_guide_comparison_heading,
} from "#paraglide/messages/tools_guardrails_guide_comparison_heading"
import {
  tools_guardrails_guide_editorial_heading,
} from "#paraglide/messages/tools_guardrails_guide_editorial_heading"
import {
  tools_guardrails_guide_twocol_heading,
} from "#paraglide/messages/tools_guardrails_guide_twocol_heading"
import {
  tools_guide_link_agent_teams_vs_subagents,
} from "#paraglide/messages/tools_guide_link_agent_teams_vs_subagents"
import {
  tools_guide_link_claude_code_agent_teams_vs_subagents,
} from "#paraglide/messages/tools_guide_link_claude_code_agent_teams_vs_subagents"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_context_window_calc } from "#paraglide/messages/tools_guide_link_context_window_calc"
import { tools_guide_link_explore_alook } from "#paraglide/messages/tools_guide_link_explore_alook"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import { tools_guide_link_security_overview } from "#paraglide/messages/tools_guide_link_security_overview"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { ClaudeGuardrailsWorkbench } from "@/components/tools/claude-guardrails-builder-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { GUARDRAILS_BEST_PRACTICES, GUARDRAILS_FAILURE_MODES, GUARDRAILS_FAQS, GUARDRAILS_SCOPE_ROWS } from "@/lib/tools/claude-guardrails-guide"

const PAGE_TITLE = "Claude Code Hooks & Permissions Builder (JSON) — Alook"
const PAGE_DESCRIPTION = "Build and validate Claude Code settings.json permissions, PreToolUse hooks, and subagent roles locally. Simulate bash commands against deny, ask, and allow."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/claude-code-guardrails-builder" })

export default function ClaudeCodeGuardrailsBuilderPage() {
  return (
    <ToolRoutePage
      slug="claude-code-guardrails-builder"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="Claude Code Guardrails Builder"
      breadcrumbLabel="Claude Code guardrails builder"
      eyebrow="Developer tool · Zero upload"
      heading={<>Claude Code guardrails &amp; hooks <HandAccent>builder</HandAccent></>}
      subtitle="Build and validate Claude Code settings.json permissions, PreToolUse hooks, and subagent templates locally—and simulate bash commands against deny, ask, and allow."
      embedTitle="Claude Code Guardrails & Hooks Builder"
      embedSubtitle="100% browser-local settings.json permissions & hooks simulator"
      embedPoweredBy="Powered by Alook Guardrails Builder"
      workbench={<ClaudeGuardrailsWorkbench />}
      comparison={{
        headingId: "guardrails-scope-heading",
        eyebrow: "Settings layering",
        heading: tools_guardrails_guide_comparison_heading(),
        intro: "Claude Code merges permissions and lifecycle hooks from your home directory, committed repository settings, and gitignored local overrides. Knowing which file owns each guardrail keeps team secrets locked without breaking personal developer workflows.",
        columns: ["Layer", "File path", "When to use it"],
        rows: GUARDRAILS_SCOPE_ROWS.map((r) => [r.scope, r.path, r.behavior] as const),
        monoMiddle: true,
        footnote: (
          <>
            Need reusable prose conventions alongside hard JSON guardrails? Pair{" "}
            <code>.claude/settings.json</code> with a clean root file from our{" "}
            <Link href="/tools/agents-md-generator" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_agents_md_claude_title()}
            </Link>{" "}
            and measure its prompt footprint in the{" "}
            <Link href="/tools/claude-context-window-calculator" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_context_window_calc()}
            </Link>
            .
          </>
        ),
      }}
      twoColumn={{
        headingId: "guardrails-patterns-heading",
        eyebrow: "Permissions & hooks playbook",
        heading: tools_guardrails_guide_twocol_heading(),
        intro: "Well-structured guardrails separate deterministic tool enforcement from natural-language guidelines. Build your baseline around explicit deny patterns, targeted PreToolUse checks, and least-privilege subagent roles.",
        leftTitle: "Guardrail patterns that hold up",
        leftItems: GUARDRAILS_BEST_PRACTICES,
        rightTitle: "Mistakes that silently weaken safety",
        rightItems: GUARDRAILS_FAILURE_MODES,
      }}
      editorial={{
        headingId: "guardrails-team-heading",
        eyebrow: "Beyond one laptop",
        heading: tools_guardrails_guide_editorial_heading(),
        paragraphs: [
          <>Inside a single terminal, <code>permissions.deny</code> and <code>PreToolUse</code> hooks enforce strict boundaries before any shell command or file edit executes. Because evaluation runs strictly in <code>deny &gt; ask &gt; allow</code> order, an explicit block on <code>Read(.env*)</code> or <code>Bash(git push --force:*)</code> overrides every downstream allow rule, and a <code>PreToolUse</code> hook returning exit code <code>2</code> stops unsafe actions while feeding corrective stderr context back to <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link>. Combining a committed <code>.claude/settings.json</code> baseline with scoped <code>.claude/agents/*.md</code> subagent roles gives teams deterministic safety without slowing down daily test runs or code reviews.</>,
          <>Choosing the right <code>permissions.defaultMode</code> depends on the task: <code>plan</code> keeps exploratory PR reviews read-only, <code>default</code> prompts before edits and shell commands unless matched by an allow prefix, <code>acceptEdits</code> speeds up routine refactors while gating bash commands, and <code>dontAsk</code> turns non-interactive CI runners into strict allow-list environments where every unmatched tool call is rejected automatically.</>,
          <>
            Local hooks guard one machine at a time. When multiple teammates and local agents—such as Claude Code,
            OpenAI Codex, and OpenCode—work on the same release, coordinating approvals and reviews across disconnected
            terminals quickly turns developers into copy-paste bridges. Compare how delegated subagents differ from
            independent teammates in our breakdown of{" "}
            <ZoneLink
              href="/blog/claude-code-agent-teams-vs-subagents"
              zone="main"
              className={TOOL_GUIDE_LINK_CLASS}
            >
              {tools_guide_link_claude_code_agent_teams_vs_subagents()}
            </ZoneLink>{" "}
            and{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            .
          </>,
          <>
            Alook keeps every local agent inside invite-only shared rooms with built-in local privacy filters and no
            automatic disk sync—while your repository, local hooks, and credentials remain on your own hardware.
            Unlimited human members join free in any browser across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            ; read our{" "}
            <Link href="/security" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_security_overview()}
            </Link>{" "}
            or{" "}
            <Link href="/" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_explore_alook()}
            </Link>
            .
          </>,
        ],
        extraLinks: [
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          {
            href: "/blog/claude-code-agent-teams-vs-subagents",
            label: tools_guide_link_agent_teams_vs_subagents(),
            isBlog: true,
          },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/security", label: nav_security() },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="guardrails-faq-heading"
      faqHeading={<>Claude Code guardrails &amp; hooks <HandAccent>FAQ</HandAccent></>}
      faqs={GUARDRAILS_FAQS}
    />
  )
}
