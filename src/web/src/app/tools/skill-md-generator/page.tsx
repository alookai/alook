import Link from "next/link"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { SkillMdWorkbench } from "@/components/tools/skill-md-generator-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { SKILL_COMMON_ERRORS, SKILL_MD_FAQS, SKILL_RULES, SKILL_VS_AGENTS_ROWS } from "@/lib/tools/skill-md-guide"

const PAGE_TITLE = "Free SKILL.md Generator & Linter for AI Agents — Alook"
const PAGE_DESCRIPTION = "Generate compliant SKILL.md files with YAML frontmatter, trigger rules, and CLI scaffolding, or lint and auto-fix existing skills locally."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/skill-md-generator" })

export default function SkillMdGeneratorPage() {
  return (
    <ToolRoutePage
      slug="skill-md-generator"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="SKILL.md Generator"
      breadcrumbLabel="SKILL.md Generator"
      eyebrow="Developer tool · Zero login"
      heading={<>SKILL.md <HandAccent>generator</HandAccent></>}
      subtitle="Build compliant SKILL.md files with YAML frontmatter and trigger guards, or lint and auto-fix skills locally."
      embedTitle="SKILL.md Generator & Linter"
      embedSubtitle="100% browser-local SKILL.md builder & frontmatter linter"
      embedPoweredBy="Powered by Alook SKILL.md Generator"
      workbench={<SkillMdWorkbench />}
      comparison={{
        headingId: "skill-vs-agents-heading",
        eyebrow: "Skill architecture",
        heading: "SKILL.md vs. AGENTS.md: when to write a skill instead of global repo rules",
        intro: "Every line inside AGENTS.md or CLAUDE.md rides along on every single turn. Putting specialized workflows like release checklists, support triage, or diagram generation into on-demand SKILL.md folders keeps your baseline prompt crisp while giving agents deep playbooks right when they need them.",
        columns: ["Dimension", "SKILL.md", "AGENTS.md / CLAUDE.md"],
        rows: SKILL_VS_AGENTS_ROWS.map((r) => [r.dimension, r.skillMd, r.agentsMd] as const),
      }}
      twoColumn={{
        headingId: "skill-rules-heading",
        eyebrow: "Frontmatter & lint rules",
        heading: "YAML frontmatter, XML tag guards, and progressive disclosure",
        leftTitle: "What makes a skill reliable",
        leftItems: SKILL_RULES,
        rightTitle: "Mistakes that break skill loading",
        rightItems: SKILL_COMMON_ERRORS,
      }}
      editorial={{
        headingId: "skill-team-heading",
        eyebrow: "Team workflows",
        heading: "Sharing skills across teammates' local coding agents",
        paragraphs: [
          <>A clean <code>SKILL.md</code> packages your engineering team&apos;s judgment into repeatable steps that <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> and <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>OpenAI Codex</Link> execute consistently. When multiple engineers and agents collaborate on the same release, Alook brings them into one invite-only room for live <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>human-agent collaboration</ZoneLink>. Your code, local folders, and CLI credentials stay on your own computer with built-in local PII privacy filters and zero token markup across <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>Free ($0), Studio ($20/mo), and House ($40/mo)</Link>.</>,
        ],
        extraLinks: [{ href: "/agents/claude-code", label: "Claude Code in Alook" }, { href: "/agents/codex", label: "Codex in Alook" }, { href: "/security", label: "Security" }, { href: "/pricing", label: "Pricing" }],
      }}
      faqHeadingId="skill-md-faq-heading"
      faqHeading={<>SKILL.md generator &amp; linter <HandAccent>FAQ</HandAccent></>}
      faqs={SKILL_MD_FAQS}
    />
  )
}
