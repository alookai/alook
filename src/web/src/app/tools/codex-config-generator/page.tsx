import Link from "next/link"
import { agents_res_agents_md_codex_title } from "#paraglide/messages/agents_res_agents_md_codex_title"
import { agents_res_mcp_title } from "#paraglide/messages/agents_res_mcp_title"
import { nav_pricing } from "#paraglide/messages/nav_pricing"
import {
  tools_codex_guide_comparison_heading,
} from "#paraglide/messages/tools_codex_guide_comparison_heading"
import {
  tools_codex_guide_editorial_heading,
} from "#paraglide/messages/tools_codex_guide_editorial_heading"
import { tools_codex_guide_twocol_heading } from "#paraglide/messages/tools_codex_guide_twocol_heading"
import { tools_guide_link_claude_code_vs_codex } from "#paraglide/messages/tools_guide_link_claude_code_vs_codex"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import { tools_guide_link_codex_memory_guide } from "#paraglide/messages/tools_guide_link_codex_memory_guide"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import { tools_guide_link_pair_codex_claude_amp } from "#paraglide/messages/tools_guide_link_pair_codex_claude_amp"
import { tools_guide_link_pairing_codex_claude } from "#paraglide/messages/tools_guide_link_pairing_codex_claude"
import {
  tools_guide_link_plans_free_studio_house,
} from "#paraglide/messages/tools_guide_link_plans_free_studio_house"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { CodexConfigBuilderWorkbench } from "@/components/tools/codex-config-builder-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { CODEX_BEST_PRACTICES, CODEX_FAILURE_MODES, CODEX_FAQS, CODEX_SCOPE_ROWS } from "@/lib/tools/codex-config-guide"

const PAGE_TITLE = "Codex CLI config.toml Generator & Validator — Alook"
const PAGE_DESCRIPTION = "Generate and validate OpenAI Codex CLI config.toml files in your browser. Configure sandbox mode, approval policy, custom providers, and catch syntax errors."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/codex-config-generator" })

export default function CodexConfigGeneratorPage() {
  return (
    <ToolRoutePage
      slug="codex-config-generator"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="Codex CLI Config Generator"
      breadcrumbLabel="Codex CLI config generator"
      eyebrow="Developer tool · Zero upload"
      heading={<>Codex CLI config.toml generator &amp; <HandAccent>validator</HandAccent></>}
      subtitle="Build and validate OpenAI Codex CLI config.toml files locally—configure Codex sandbox_mode, approval_policy, Responses API providers, and fix startup errors."
      embedTitle="Codex CLI config.toml Generator & Validator"
      embedSubtitle="100% browser-local OpenAI Codex CLI config.toml builder & validator"
      embedPoweredBy="Powered by Alook Codex Config Generator"
      workbench={<CodexConfigBuilderWorkbench />}
      comparison={{
        headingId: "codex-locations-heading",
        eyebrow: "Config locations & scopes",
        heading: tools_codex_guide_comparison_heading(),
        intro: "Codex CLI layers personal defaults, standalone profile files, and trusted project files in a deterministic 7-layer stack. Placing user-only provider or credential keys in the wrong scope is one of the fastest ways to trigger startup errors.",
        columns: ["Scope", "File path", "What belongs here"],
        rows: CODEX_SCOPE_ROWS.map((r) => [r.scope, r.path, r.behavior] as const),
        monoMiddle: true,
        footnote: (
          <>
            Need reusable repository instructions or cross-tool MCP entries alongside <code>config.toml</code>? Pair
            this file with our{" "}
            <Link href="/tools/agents-md-generator" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_agents_md_codex_title()}
            </Link>{" "}
            and{" "}
            <Link href="/tools/mcp-config-converter" className={TOOL_GUIDE_LINK_CLASS}>
              {agents_res_mcp_title()}
            </Link>
            .
          </>
        ),
      }}
      twoColumn={{
        headingId: "codex-patterns-heading",
        eyebrow: "Codex CLI playbook",
        heading: tools_codex_guide_twocol_heading(),
        intro: "Most Codex CLI startup failures come from schema drift: deprecated wire_api values, inline profile blocks, underscore typos in kebab-case enums, or leaking user-only keys into committed repository configs.",
        leftTitle: "Config patterns that stay green",
        leftItems: CODEX_BEST_PRACTICES,
        rightTitle: "Startup errors to catch early",
        rightItems: CODEX_FAILURE_MODES,
      }}
      editorial={{
        headingId: "codex-team-heading",
        eyebrow: "From solo CLI to shared rooms",
        heading: tools_codex_guide_editorial_heading(),
        paragraphs: [
          <>OpenAI Codex CLI resolves runtime behavior through a strict 7-layer precedence order: built-in binary defaults, system <code>/etc/codex/config.toml</code>, enterprise managed policies, your user config at <code>~/.codex/config.toml</code> (or <code>%USERPROFILE%\.codex\config.toml</code> on Windows), an explicit <code>--profile</code> file under <code>$CODEX_HOME</code>, a trusted repository&apos;s <code>.codex/config.toml</code>, and one-off CLI <code>-c</code> overrides at the top. Whenever a model, reasoning effort, or approval prompt behaves unexpectedly, tracing those seven layers usually reveals whether a checked-in repo file, an environment variable like <code>CODEX_HOME</code>, or a shell alias won the merge. Using <code>codex -c</code> for temporary overrides lets you test higher reasoning effort or stricter read-only mode on a single run without dirtying your personal config file.</>,
          <>It helps to keep Codex CLI&apos;s two local execution knobs distinct. <code>sandbox_mode</code> (<code>read-only</code>, <code>workspace-write</code>, or <code>danger-full-access</code>) is OpenAI Codex CLI&apos;s own local configuration setting controlling filesystem and network scope during command execution, whereas <code>approval_policy</code> (<code>untrusted</code>, <code>on-request</code>, <code>on-failure</code>, or <code>never</code>) controls when Codex CLI pauses for interactive approval. Keeping <code>wire_api = &quot;responses&quot;</code> and referencing secrets strictly via <code>env_key</code> keeps custom gateways like OpenRouter or LiteLLM reliable across upgrades without exposing plaintext <code>sk-...</code> tokens on disk. When moving from older blog tutorials, splitting legacy inline <code>[profiles.*]</code> tables into standalone <code>$CODEX_HOME/&lt;name&gt;.config.toml</code> files eliminates schema mismatches immediately.</>,
          <>
            Many engineering teams run Codex CLI alongside Claude Code or OpenCode on the same repository—letting one
            agent draft changes while another audits diffs and runs tests. Keeping a clean <code>AGENTS.md</code> in{" "}
            <code>project_doc_fallback_filenames</code> with a sensible <code>project_doc_max_bytes</code> limit
            ensures every agent inherits the same build, lint, and style conventions without blowing out early
            context;
            {" "}explore our step-by-step guide to{" "}
            <ZoneLink href="/tutorials/codex-and-claude-code" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_pairing_codex_claude()}
            </ZoneLink>
            , compare workflows in{" "}
            <ZoneLink href="/blog/claude-code-vs-codex" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_claude_code_vs_codex()}
            </ZoneLink>
            , or read how teams coordinate in{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>
            .
          </>,
          <>
            Got Codex CLI tuned on your machine? Connect your local Codex alongside teammates&apos; Claude Code and
            OpenCode agents in one invite-only Alook room—control local agents from web or phone with zero model token
            markup, local privacy filtering before messages leave your machine, and free unlimited human members
            across{" "}
            <Link href="/pricing" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_plans_free_studio_house()}
            </Link>
            . Start on the{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_codex_in_alook()}
            </Link>{" "}
            guide.
          </>,
        ],
        extraLinks: [
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
          { href: "/tutorials/codex-and-claude-code", label: tools_guide_link_pair_codex_claude_amp(), isBlog: true },
          { href: "/blog/codex-memory", label: tools_guide_link_codex_memory_guide(), isBlog: true },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/pricing", label: nav_pricing() },
        ],
      }}
      faqHeadingId="codex-faq-heading"
      faqHeading={<>Codex CLI config.toml <HandAccent>FAQ</HandAccent></>}
      faqs={CODEX_FAQS}
    />
  )
}
