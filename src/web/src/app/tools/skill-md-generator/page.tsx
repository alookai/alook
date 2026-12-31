import Link from "next/link"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import { nav_security } from "#paraglide/messages/nav_security"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import { tools_guide_link_openai_codex } from "#paraglide/messages/tools_guide_link_openai_codex"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import { tools_skill_guide_comparison_heading } from "#paraglide/messages/tools_skill_guide_comparison_heading"
import { tools_skill_guide_editorial_heading } from "#paraglide/messages/tools_skill_guide_editorial_heading"
import { tools_skill_guide_twocol_heading } from "#paraglide/messages/tools_skill_guide_twocol_heading"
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
        heading: tools_skill_guide_comparison_heading(),
        intro: "Every line inside AGENTS.md or CLAUDE.md rides along on every single turn. Putting specialized workflows like release checklists, support triage, or diagram generation into on-demand SKILL.md folders keeps your baseline prompt crisp while giving agents deep playbooks right when they need them.",
        columns: ["Dimension", "SKILL.md", "AGENTS.md / CLAUDE.md"],
        rows: SKILL_VS_AGENTS_ROWS.map((r) => [r.dimension, r.skillMd, r.agentsMd] as const),
      }}
      twoColumn={{
        headingId: "skill-rules-heading",
        eyebrow: "Frontmatter & lint rules",
        heading: tools_skill_guide_twocol_heading(),
        leftTitle: "What makes a skill reliable",
        leftItems: SKILL_RULES,
        rightTitle: "Mistakes that break skill loading",
        rightItems: SKILL_COMMON_ERRORS,
      }}
      editorial={{
        headingId: "skill-team-heading",
        eyebrow: "Team workflows",
        heading: tools_skill_guide_editorial_heading(),
        paragraphs: [
          <>
            A clean <code>SKILL.md</code> packages your engineering team&apos;s judgment into repeatable steps that{" "}
            <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> and{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_openai_codex()}
            </Link>{" "}
            execute consistently. When multiple engineers and agents collaborate on the same release, Alook brings
            them into one invite-only room for live{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            . Your code, local folders, and CLI credentials stay on your own computer with built-in local PII privacy
            filters and zero token markup across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            .
          </>,
        ],
        extraLinks: [
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
          { href: "/security", label: nav_security() },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="skill-md-faq-heading"
      faqHeading={<>SKILL.md generator &amp; linter <HandAccent>FAQ</HandAccent></>}
      faqs={SKILL_MD_FAQS}
    />
  )
}
