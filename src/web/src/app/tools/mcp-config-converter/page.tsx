import Link from "next/link"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import { nav_security } from "#paraglide/messages/nav_security"
import {
  tools_guide_link_claude_code_and_codex_team,
} from "#paraglide/messages/tools_guide_link_claude_code_and_codex_team"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import { tools_guide_link_openai_codex } from "#paraglide/messages/tools_guide_link_openai_codex"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import { tools_guide_link_security_overview } from "#paraglide/messages/tools_guide_link_security_overview"
import { tools_mcp_guide_comparison_heading } from "#paraglide/messages/tools_mcp_guide_comparison_heading"
import { tools_mcp_guide_editorial_heading } from "#paraglide/messages/tools_mcp_guide_editorial_heading"
import { tools_mcp_guide_twocol_heading } from "#paraglide/messages/tools_mcp_guide_twocol_heading"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { McpConfigWorkbench } from "@/components/tools/mcp-config-converter-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { MCP_BEST_PRACTICES, MCP_CONVERTER_FAQS, MCP_FORMAT_ROWS, MCP_PITFALLS } from "@/lib/tools/mcp-config-guide"

const PAGE_TITLE = "MCP Config Converter: Claude Code, Codex & Cursor — Alook"
const PAGE_DESCRIPTION = "Convert MCP configs across Claude Code, Codex TOML, Cursor, OpenCode, and VS Code. Add 12 server presets and sanitize hardcoded secrets locally."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/mcp-config-converter" })

export default function McpConfigConverterPage() {
  return (
    <ToolRoutePage
      slug="mcp-config-converter"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="MCP Config Converter"
      breadcrumbLabel="MCP Converter"
      eyebrow="Developer tool · Zero upload"
      heading={<>MCP config <HandAccent>converter</HandAccent></>}
      subtitle="Convert MCP configs across Claude Code, Codex TOML, Cursor, OpenCode, and VS Code, and sanitize secrets locally."
      embedTitle="MCP Config Converter & Validator"
      embedSubtitle="100% browser-local MCP conversion & secret audit"
      embedPoweredBy="Powered by Alook MCP Config Converter"
      workbench={<McpConfigWorkbench />}
      comparison={{
        headingId: "mcp-formats-heading",
        eyebrow: "Format reference",
        heading: tools_mcp_guide_comparison_heading(),
        intro: "The Model Context Protocol standardizes how coding agents talk to GitHub, Postgres, Playwright, Linear, and Sentry—yet every client stores its server list in a slightly different file path and root schema, and many READMEs only publish a claude mcp add CLI snippet. Converting configs or CLI commands manually leads to silent startup misses and broken TOML tables.",
        columns: ["Client", "Config path", "Schema differences"],
        rows: MCP_FORMAT_ROWS.map((r) => [r.tool, r.path, r.shape] as const),
        monoMiddle: true,
      }}
      twoColumn={{
        headingId: "mcp-hygiene-heading",
        eyebrow: "Audit & portability",
        heading: tools_mcp_guide_twocol_heading(),
        leftTitle: "Frequent failure modes",
        leftItems: MCP_PITFALLS,
        rightTitle: "Team hygiene practices",
        rightItems: MCP_BEST_PRACTICES,
      }}
      editorial={{
        headingId: "mcp-team-heading",
        eyebrow: "Multi-agent teams",
        heading: tools_mcp_guide_editorial_heading(),
        paragraphs: [
          <>
            Converting <code>.mcp.json</code> into <code>~/.codex/config.toml</code> ensures{" "}
            <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> and{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_openai_codex()}
            </Link>{" "}
            reach the same GitHub, Postgres, and Playwright servers locally. Once both agents share identical tool
            access, the next bottleneck is coordinating work across engineers without manual copy-paste handoffs.
          </>,
          <>
            In Alook, your local agents join invite-only channels alongside teammates while your code, files, and MCP
            credentials stay on your own computer. Built-in local privacy filters block messages containing tokens,
            passwords, or emails before they leave your computer—learn more in our{" "}
            <Link href="/security" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_security_overview()}
            </Link>{" "}
            or read how teams run{" "}
            <ZoneLink
              href="/blog/claude-code-and-codex-same-team"
              zone="main"
              className={TOOL_GUIDE_LINK_CLASS}
            >
              {tools_guide_link_claude_code_and_codex_team()}
            </ZoneLink>
            . Bring your existing AI subscriptions with zero token markup across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            .
          </>,
        ],
        extraLinks: [
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
          { href: "/security", label: nav_security() },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="mcp-converter-faq-heading"
      faqHeading={<>MCP config converter <HandAccent>FAQ</HandAccent></>}
      faqs={MCP_CONVERTER_FAQS}
    />
  )
}
