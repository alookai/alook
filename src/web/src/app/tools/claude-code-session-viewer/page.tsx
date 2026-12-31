import Link from "next/link"
import { nav_security } from "#paraglide/messages/nav_security"
import { tools_guide_link_claude_code_in_alook } from "#paraglide/messages/tools_guide_link_claude_code_in_alook"
import { tools_guide_link_codex_in_alook } from "#paraglide/messages/tools_guide_link_codex_in_alook"
import {
  tools_guide_link_context_window_and_token_calc,
} from "#paraglide/messages/tools_guide_link_context_window_and_token_calc"
import {
  tools_guide_link_human_agent_collab_lower,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_lower"
import {
  tools_guide_link_human_agent_collab_title,
} from "#paraglide/messages/tools_guide_link_human_agent_collab_title"
import { tools_guide_link_openai_codex } from "#paraglide/messages/tools_guide_link_openai_codex"
import {
  tools_guide_link_security_and_selfhost,
} from "#paraglide/messages/tools_guide_link_security_and_selfhost"
import {
  tools_guide_link_share_claude_session,
} from "#paraglide/messages/tools_guide_link_share_claude_session"
import {
  tools_guide_link_share_claude_session_safely,
} from "#paraglide/messages/tools_guide_link_share_claude_session_safely"
import {
  tools_session_guide_comparison_heading,
} from "#paraglide/messages/tools_session_guide_comparison_heading"
import {
  tools_session_guide_editorial_heading,
} from "#paraglide/messages/tools_session_guide_editorial_heading"
import {
  tools_session_guide_twocol_heading,
} from "#paraglide/messages/tools_session_guide_twocol_heading"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { SessionViewerWorkbench } from "@/components/tools/session-viewer-tool"
import { TOOL_GUIDE_LINK_CLASS, ToolRoutePage } from "@/components/tools/tool-guide-sections"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { COMMON_LEAK_ITEMS, HANDOFF_TIPS, SESSION_STORAGE_ROWS, SESSION_VIEWER_FAQS } from "@/lib/tools/session-viewer-guide"

const PAGE_TITLE = "Claude Code Session Viewer & Secret Redactor (JSONL) — Alook"
const PAGE_DESCRIPTION = "Inspect Claude Code and Codex JSONL session logs in your browser. Auto-redact API keys, emails, and local paths, then export clean Markdown or HTML."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools/claude-code-session-viewer" })

export default function ClaudeCodeSessionViewerPage() {
  return (
    <ToolRoutePage
      slug="claude-code-session-viewer"
      title={PAGE_TITLE}
      description={PAGE_DESCRIPTION}
      breadcrumbName="Claude Code Session Viewer"
      breadcrumbLabel="Session Viewer"
      eyebrow="Developer tool · Zero upload"
      heading={<>Claude Code session <HandAccent>viewer</HandAccent></>}
      subtitle="Inspect Claude Code and Codex JSONL logs, auto-redact secrets locally, and export clean PR Markdown or HTML."
      embedTitle="Claude Code & Codex Session Viewer"
      embedSubtitle="100% browser-local redaction & export"
      embedPoweredBy="Powered by Alook Session Viewer"
      workbench={<SessionViewerWorkbench />}
      comparison={{
        headingId: "session-storage-heading",
        eyebrow: "Local session logs",
        heading: tools_session_guide_comparison_heading(),
        intro: "Local CLI agents save every prompt, thinking trace, tool invocation, and command output to disk as newline-delimited JSON. Those files are great for debugging and reproducibility, yet nearly unreadable in a raw text editor and risky to paste directly into pull requests before redaction.",
        columns: ["Runtime", "Default local path", "Record structure"],
        rows: SESSION_STORAGE_ROWS.map((r) => [r.runtime, r.defaultPath, r.recordShape] as const),
        monoMiddle: true,
        footnote: (
          <>
            To open a recent Claude Code run on macOS or Linux, browse <code>~/.claude/projects/</code>, pick your
            repository folder, and drag the newest <code>.jsonl</code> file into the upload area above. Codex CLI
            stores rollout files under <code>~/.codex/sessions/</code>. Parsing and redaction stay completely inside
            your browser tab via <code>File.text()</code>—nothing is transmitted over the network. Want to audit how
            much context a long session consumes before compaction? Try the{" "}
            <Link href="/tools/claude-context-window-calculator" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_context_window_and_token_calc()}
            </Link>
            .
          </>
        ),
      }}
      twoColumn={{
        headingId: "leaks-and-handoffs-heading",
        eyebrow: "Security & review hygiene",
        heading: tools_session_guide_twocol_heading(),
        intro: "Even careful developers accidentally capture secrets inside coding logs whenever a shell command dumps environment variables, auth headers, or database connection strings. Scrubbing transcripts locally before export turns noisy logs into safe, scannable artifacts for teammates.",
        leftTitle: "What leaks in real sessions",
        leftItems: COMMON_LEAK_ITEMS,
        rightTitle: "Preparing PR and handoff exports",
        rightItems: HANDOFF_TIPS,
      }}
      editorial={{
        headingId: "static-vs-live-heading",
        eyebrow: "Beyond static exports",
        heading: tools_session_guide_editorial_heading(),
        paragraphs: [
          <>
            Redacted Markdown and HTML exports solve asynchronous review well: you finish a debugging session in{" "}
            <Link href="/agents/claude-code" className={TOOL_GUIDE_LINK_CLASS}>Claude Code</Link> or{" "}
            <Link href="/agents/codex" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_openai_codex()}
            </Link>
            , scrub credentials and local paths in one click, and attach the cleaned summary to a pull request or
            incident ticket. See our full guide on how to{" "}
            <ZoneLink href="/blog/share-claude-code-session" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_share_claude_session_safely()}
            </ZoneLink>
            .
          </>,
          <>Once a team iterates on the same codebase all day, exporting static transcripts after every branch turns engineers back into copy-paste bridges. Teammates cannot steer an in-flight task, another coding agent cannot review the diff in the same thread, and everyone reads yesterday&apos;s snapshot instead of live progress.</>,
          <>
            Alook brings{" "}
            <ZoneLink href="/blog/human-agent-collaboration" zone="main" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_human_agent_collab_lower()}
            </ZoneLink>{" "}
            into invite-only rooms where teammates and local agents work side by side. Your code, local folders, and
            CLI credentials stay on your own computer—read our{" "}
            <Link href="/security" className={TOOL_GUIDE_LINK_CLASS}>
              {tools_guide_link_security_and_selfhost()}
            </Link>{" "}
            for details on built-in local PII privacy filters across Free ($0), Studio ($20/mo), and House ($40/mo)
            plans.
          </>,
        ],
        extraLinks: [
          {
            href: "/blog/share-claude-code-session",
            label: tools_guide_link_share_claude_session(),
            isBlog: true,
          },
          {
            href: "/blog/human-agent-collaboration",
            label: tools_guide_link_human_agent_collab_title(),
            isBlog: true,
          },
          { href: "/security", label: nav_security() },
          { href: "/agents/claude-code", label: tools_guide_link_claude_code_in_alook() },
          { href: "/agents/codex", label: tools_guide_link_codex_in_alook() },
        ],
      }}
      faqHeadingId="session-viewer-faq-heading"
      faqHeading={<>Session viewer &amp; redactor <HandAccent>FAQ</HandAccent></>}
      faqs={SESSION_VIEWER_FAQS}
    />
  )
}
