import Link from "next/link"
import { agents_res_agents_md_codex_title } from "#paraglide/messages/agents_res_agents_md_codex_title"
import { agents_res_mcp_title } from "#paraglide/messages/agents_res_mcp_title"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import { tools_guide_link_alook_vs_opencode } from "#paraglide/messages/tools_guide_link_alook_vs_opencode"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import { tools_guide_link_opencode_alternatives } from "#paraglide/messages/tools_guide_link_opencode_alternatives"
import { tools_guide_link_opencode_in_alook } from "#paraglide/messages/tools_guide_link_opencode_in_alook"
import {
  tools_guide_link_opencode_vs_claude_code,
} from "#paraglide/messages/tools_guide_link_opencode_vs_claude_code"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import {
  tools_opencode_guide_comparison_heading,
} from "#paraglide/messages/tools_opencode_guide_comparison_heading"
import {
  tools_opencode_guide_editorial_heading,
} from "#paraglide/messages/tools_opencode_guide_editorial_heading"
import {
  tools_opencode_guide_twocol_heading,
} from "#paraglide/messages/tools_opencode_guide_twocol_heading"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { OpenCodeConfigBuilderWorkbench } from "@/components/tools/opencode-config-builder-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { OPENCODE_BEST_PRACTICES, OPENCODE_FAILURE_MODES, OPENCODE_FAQS, OPENCODE_PATH_ROWS } from "@/lib/tools/opencode-config-guide"

const PAGE_TITLE = "OpenCode opencode.json Config Builder & Linter — Alook"
const PAGE_DESCRIPTION = "Generate, lint, and convert opencode.json and opencode.jsonc files in your browser. Configure providers, models, agents, permissions, and local MCP servers."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/opencode-config-generator" })

export default function OpenCodeConfigGeneratorPage() {
  return (
    <ToolRoutePage
      slug="opencode-config-generator"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="OpenCode Config Builder"
      breadcrumbLabel="OpenCode config builder"
      eyebrow="Developer tool · Zero upload"
      heading={<>OpenCode opencode.json config builder &amp; <HandAccent>linter</HandAccent></>}
      subtitle="Build, lint, and convert opencode.json and opencode.jsonc files locally—configure OpenRouter, Ollama, agent roles, local/remote MCP servers, and merge precedence."
      embedTitle="OpenCode opencode.json Config Builder & Linter"
      embedSubtitle="100% browser-local opencode.json & opencode.jsonc builder, linter & converter"
      embedPoweredBy="Powered by Alook OpenCode Config Builder"
      workbench={<OpenCodeConfigBuilderWorkbench />}
      comparison={{
        headingId: "opencode-locations-heading",
        eyebrow: "Locations & precedence",
        heading: tools_opencode_guide_comparison_heading(),
        intro: "OpenCode merges your global user file with any project-level opencode.json or opencode.jsonc in your repository root. Knowing exact OS paths and merge order keeps local Ollama gateways and shared team MCP servers predictable.",
        columns: ["Scope", "File path", "How OpenCode uses it"],
        rows: OPENCODE_PATH_ROWS.map((r) => [r.scope, r.path, r.behavior] as const),
        monoMiddle: true,
        footnote: (
          <>
            Syncing MCP servers across OpenCode, Claude Code, Codex CLI, and Cursor? Use our{" "}
            <Link href="/tools/mcp-config-converter" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_mcp_title()}
            </Link>{" "}
            or generate shared repo rules in the{" "}
            <Link href="/tools/agents-md-generator" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_agents_md_codex_title()}
            </Link>
            .
          </>
        ),
      }}
      twoColumn={{
        headingId: "opencode-patterns-heading",
        eyebrow: "opencode.json & .jsonc playbook",
        heading: tools_opencode_guide_twocol_heading(),
        intro: "Most broken OpenCode configs stem from a handful of repeatable schema traps: writing enabled instead of disabled, flattening command arrays into strings, or stripping JSONC comments with regex that breaks https:// URLs.",
        leftTitle: "Config habits that scale",
        leftItems: OPENCODE_BEST_PRACTICES,
        rightTitle: "Fatal config traps to catch",
        rightItems: OPENCODE_FAILURE_MODES,
      }}
      editorial={{
        headingId: "opencode-team-heading",
        eyebrow: "Team workflows with OpenCode",
        heading: tools_opencode_guide_editorial_heading(),
        paragraphs: [
          <>Choosing between <code>opencode.json</code> and <code>opencode.jsonc</code> comes down to who consumes the file. Both share the same official <code>https://opencode.ai/config.json</code> schema, so teams that commit repository defaults often prefer <code>opencode.jsonc</code> to document why a Review agent denies file edits or why a gateway routes through LiteLLM. Whenever you pipe configs into <code>jq</code>, CI checks, or strict JSON parsers, the lossless converter tab above strips comments and trailing commas using a character-by-character scanner that keeps every <code>https://</code> endpoint untouched—preventing the classic regex bug that corrupts URLs containing double slashes.</>,
          <>OpenCode shines when mixing cloud models and local weights in one configuration. Under <code>providers</code>, you can declare OpenRouter, LiteLLM, or a local Ollama server at <code>http://127.0.0.1:11434/v1</code> using <code>@ai-sdk/openai-compatible</code> and an <code>env</code> array rather than hardcoded secrets, then select any model with an explicit <code>provider/model-id</code> string such as <code>anthropic/claude-sonnet-4-5</code> or <code>openrouter/anthropic/claude-sonnet-4-5</code>. For MCP integrations under <code>mcp.servers</code>, always specify <code>type: &quot;local&quot;</code> with a JSON string array for <code>command</code> (or <code>type: &quot;remote&quot;</code> with a URL and optional <code>oauth</code> block) and toggle server state with <code>disabled: false</code> rather than <code>enabled</code>.</>,
          <>
            When global and project files coexist across macOS, Linux, or Windows{" "}
            (<code>%USERPROFILE%\.config\opencode\opencode.json</code>), OpenCode recursively merges nested objects
            while letting project keys win on conflict—so checking the Global vs. Project Merge tab quickly explains
            why a local session picked an unexpected model or inherited a global MCP tool. Keeping an{" "}
            <code>AGENTS.md</code> file at the repo root pairs cleanly with scoped Build, Plan, and Review agent
            permissions. If you are weighing multi-agent workflows across tools, read our comparisons of{" "}
            <ZoneLink href="/blog/opencode-vs-claude-code" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_opencode_vs_claude_code()}
            </ZoneLink>
            ,{" "}
            <ZoneLink href="/blog/opencode-alternatives" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_opencode_alternatives()}
            </ZoneLink>
            , and{" "}
            <Link href="/compare/alook-vs-opencode" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_alook_vs_opencode()}
            </Link>
            , or see{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            .
          </>,
          <>
            Running OpenCode locally and want teammates to work with it directly? Bring your local OpenCode agent
            together with Claude Code and Codex in one shared Alook room—reuse your existing model subscriptions with
            zero token markup, steer local agents from phone or web with local privacy filtering, and invite unlimited
            human teammates free across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            . Get started on the{" "}
            <Link href="/agents/opencode" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_opencode_in_alook()}
            </Link>{" "}
            page.
          </>,
        ],
        extraLinks: [
          { href: "/agents/opencode", label: tools_guide_link_opencode_in_alook() },
          { href: "/compare/alook-vs-opencode", label: tools_guide_link_alook_vs_opencode() },
          { href: "/blog/opencode-alternatives", label: tools_guide_link_opencode_alternatives(), isBlog: true },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="opencode-faq-heading"
      faqHeading={<>OpenCode opencode.json <HandAccent>FAQ</HandAccent></>}
      faqs={OPENCODE_FAQS}
    />
  )
}
