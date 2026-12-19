import Link from "next/link"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { AgentRulesConverterWorkbench } from "@/components/tools/agent-rules-converter-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import {
  AGENT_RULES_FAQS,
  AGENT_RULES_FORMAT_ROWS,
  AGENT_RULES_MIGRATION_TRAPS,
  AGENT_RULES_SYNC_PRACTICES,
} from "@/lib/tools/agent-rules-guide"

const PAGE_TITLE = "CLAUDE.md, AGENTS.md & .cursorrules Converter — Alook"
const PAGE_DESCRIPTION = "Convert and validate CLAUDE.md, AGENTS.md, .cursorrules, Cursor .mdc, and Copilot rules locally. Export an @AGENTS.md single-source bundle with zero login."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/agent-rules-converter" })

export default function AgentRulesConverterPage() {
  return (
    <ToolRoutePage
      slug="agent-rules-converter"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="Agent Rules Converter"
      breadcrumbLabel="Agent Rules Converter"
      eyebrow="Developer tool · Zero upload"
      heading={<>Agent rules converter &amp; <HandAccent>linter</HandAccent></>}
      subtitle="Convert CLAUDE.md, AGENTS.md, .cursorrules, Cursor .mdc, and Copilot rules locally—or export a 3-file @AGENTS.md single-source kit."
      embedTitle="Agent Rules Converter & Linter"
      embedSubtitle="CLAUDE.md, AGENTS.md & .cursorrules local migration"
      embedPoweredBy="Powered by Alook Agent Rules Converter"
      workbench={<AgentRulesConverterWorkbench />}
      comparison={{
        headingId: "agent-rules-formats-heading",
        eyebrow: "Format reference",
        heading: "AI coding agent rule formats across AGENTS.md, CLAUDE.md, Cursor, Copilot, and Windsurf",
        intro: "Six instruction files dominate multi-agent repositories today—AGENTS.md, CLAUDE.md, .cursor/rules/*.mdc, legacy .cursorrules, .github/copilot-instructions.md, and .windsurfrules—and teams avoid rule drift by keeping AGENTS.md as the single source of truth and bridging other tools to it.",
        columns: ["Format", "File path", "Supported tools & key differences"],
        rows: AGENT_RULES_FORMAT_ROWS.map((r) => [r.format, r.path, r.details] as const),
        monoMiddle: true,
        footnote: <>Starting from scratch without an existing rule file? Generate a stack-tuned baseline first in our <Link href="/tools/agents-md-generator" className={TOOL_GUIDE_LINK_CLASS}>AGENTS.md generator</Link>, or compare file roles in <ZoneLink href="/blog/claude-md-vs-agents-md-vs-skill-md" zone="main" className={TOOL_GUIDE_LINK_CLASS}>CLAUDE.md vs AGENTS.md vs SKILL.md</ZoneLink>.</>,
      }}
      twoColumn={{
        headingId: "agent-rules-playbook-heading",
        eyebrow: "Migration & sync playbook",
        heading: "How to sync rules across coding agents without syntax breakage or drift",
        intro: "Migrating an existing repository from legacy .cursorrules or a Claude-only CLAUDE.md into a multi-agent setup exposes subtle syntax differences that fail silently unless validated before commit.",
        leftTitle: "Single-source sync practices",
        leftItems: AGENT_RULES_SYNC_PRACTICES,
        rightTitle: "Cross-tool traps to catch",
        rightItems: AGENT_RULES_MIGRATION_TRAPS,
      }}
      editorial={{
        headingId: "agent-rules-architecture-heading",
        eyebrow: "Specification alignment",
        heading: "Maintaining one canonical rule set across Claude Code, Codex, Cursor, and Copilot",
        paragraphs: [
          <>Modern engineering teams rarely standardize on a single AI coding client. One developer runs <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> in the terminal, another runs <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>OpenAI Codex CLI</Link>, and frontend engineers keep Cursor or GitHub Copilot open in their IDE. Each client looks for its own instruction file path: <a href="https://agents.md/" target="_blank" rel="noopener noreferrer" className={TOOL_GUIDE_LINK_CLASS}>AGENTS.md</a> serves as the cross-tool Markdown standard, Anthropic documents <code>CLAUDE.md</code> and <code>@file</code> imports in the <a href="https://docs.anthropic.com/en/docs/claude-code/memory" target="_blank" rel="noopener noreferrer" className={TOOL_GUIDE_LINK_CLASS}>Claude Code memory guide</a>, Cursor replaced root <code>.cursorrules</code> with YAML-fronted <code>.cursor/rules/*.mdc</code> files in the <a href="https://docs.cursor.com/context/rules" target="_blank" rel="noopener noreferrer" className={TOOL_GUIDE_LINK_CLASS}>Cursor Rules documentation</a>, and GitHub loads <code>.github/copilot-instructions.md</code> per the <a href="https://docs.github.com/en/copilot/customizing-copilot/adding-repository-custom-instructions-for-github-copilot" target="_blank" rel="noopener noreferrer" className={TOOL_GUIDE_LINK_CLASS}>GitHub Copilot custom instructions guide</a>.</>,
          <>The most reliable way to prevent rule drift is the 3-file <code>@AGENTS.md</code> single-source pattern exported by the kit tab above. Commit your canonical build, test, lint, and protected-path instructions once inside root <code>AGENTS.md</code>, keep <code>CLAUDE.md</code> as a two-line file starting with <code>@AGENTS.md</code> so Claude Code imports every update automatically, and add <code>.cursor/rules/agents-bridge.mdc</code> with <code>alwaysApply: true</code> so Cursor sessions follow the exact same repository contract. When a file grows past 150 lines, pair this linter with the <Link href="/tools/claude-context-window-calculator" className={TOOL_GUIDE_LINK_CLASS}>Claude Code context window calculator</Link> and lock down risky shell commands using the <Link href="/tools/claude-code-guardrails-builder" className={TOOL_GUIDE_LINK_CLASS}>Claude Code guardrails builder</Link>.</>,
          <>Keeping <code>AGENTS.md</code>, <code>CLAUDE.md</code>, and <code>.cursor/rules/*.mdc</code> aligned ensures every local CLI follows the same repository standards. When teammates, clients, and multiple local coding agents (Claude Code, Codex, Cursor, OpenCode, and more) work together in real time, Alook brings them into one invite-only shared room—with free unlimited human members, zero token markup on your own subscriptions, local PII filters, and no automatic disk sync across <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>Free ($0), Studio ($20/mo), and House ($40/mo) plans</Link>.</>,
        ],
        extraLinks: [
          { href: "/blog/claude-md-vs-agents-md-vs-skill-md", label: "CLAUDE.md vs AGENTS.md vs SKILL.md", isBlog: true },
          { href: "/blog/human-agent-collaboration", label: "Human-agent collaboration", isBlog: true },
          { href: "/agents/claude-code", label: "Claude Code in Alook" },
          { href: "/agents/codex", label: "Codex in Alook" },
          { href: "/pricing", label: "Pricing" },
        ],
      }}
      faqHeadingId="agent-rules-faq-heading"
      faqHeading={<>Agent rules converter <HandAccent>FAQ</HandAccent></>}
      faqs={AGENT_RULES_FAQS}
    />
  )
}
