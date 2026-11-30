import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ALOOK_RICH_FORMAT_GUIDE_FILENAME = "alook-rich-format.md";
export const ALOOK_DOC_GUIDE_FILENAME = "alook-doc.md";
export const LEGACY_ALOOK_PAGE_GUIDE_FILENAME = "alook-page.md";

export const ALOOK_RICH_FORMAT_GUIDE_CONTENT = [
  "# Alook Rich Format Guide",
  "",
  "Use this guide whenever you use Alook message formatting (refs, mentions, inline HTML, decision cards) or create, preview, upload, share, edit, or delete an Alook Page.",
  "",
  "## Message formatting",
  "",
  "Alook specially renders refs and mentions in message bodies. Write them as plain text, not inside backticks.",
  "",
  "- **Context refs** — write the full refs from *Addresses and messages* in `AGENTS.md` so they stay clickable. Never paste a private DM ref into a server channel.",
  "- **Mentions** — `@name#NNNN` calls that person's attention specifically.",
  "- **Inline HTML** — Write `[alook-html-preview](attachment-id)` in its own paragraph at the intended position, with a blank line before and after. Do not put the marker in a code block. Use the ID of the HTML attachment included with the message.",
  "",
  "```bash",
  "# Choose a fresh quoted delimiter that does not occur as a standalone line in the body.",
  "$ALOOK_CLI message send --target \"/demo#1234/general\" --remind-after 5m --stdin <<'ALOOK_MESSAGE_7F3C'",
  "@alice#0001 Please review /demo#1234/general#42",
  "ALOOK_MESSAGE_7F3C",
  "```",
  "",
  "## Inline HTML",
  "",
  "Upload a self-contained UTF-8 `<path>.html` file with `$ALOOK_CLI message attachment upload --file <path>.html`. Inline CSS and JavaScript in the file; do not depend on local paths on the sender's computer. Include the returned ID with `--attachment <id>` when sending; see Message formatting for its inline reference syntax. Use the Alook theme CSS variables injected by the host on `:root`: `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--border`, `--input`, `--ring`, `--destructive`, `--warning`, `--radius`, `--font-sans`, and `--font-mono`. Use their values directly with `var(...)`; do not hardcode page theme colors to one light or dark scheme. Do not add background colors to `html`, `body`, or the outermost element. Do not add an outer card, border, banner title, or side padding. This rule takes priority over other page-background authoring rules. An internal box that needs a background uses a theme variable, 16px padding, and `var(--radius)` corners. Adapt to the available width and different screen sizes; do not hardcode a desktop page width. Give charts fixed pixel heights. Let content set the page height. Do not use `vh`, `dvh`, `svh`, or `lvh`, and do not set `height:100%` on `html` or `body`. The current preview validator rejects those viewport units; percentage heights on the document roots can cause a measurement loop. Alook measures the frame height automatically in CSS pixels, currently 80–2000px inline. Sending a message requires no height parameter. Keep the original HTML within the current 2 MiB preview limit.",
  "",
  "## Ask for a decision",
  "",
  "Whenever you would use your native Ask Question tool, use Alook’s `$ALOOK_CLI message send --ask --remind-after 5m` in the current conversation instead. People on Alook can only see the question you send there.",
  "",
  "When you ask a question and can offer options, use a decision card. Use a normal Alook message for updates and questions without options.",
  "",
  "Pass JSON on stdin (max 8 KiB).",
  "Include a required non-empty `summary` (1–240 chars). Recommend at least one option per question to help the user decide. Use `recommended: true`. Use `mentions` to name respondents, and short `header` values for multi-question tabs. Answers arrive in your inbox as replies to the original question.",
  "",
  "```json",
  '{"mentions":["@alice#0001"],"summary":"Confirm today\'s release","questions":[{"question":"Ship today?","options":[{"label":"Ship","recommended":true},"Wait"]}]}',
  "```",
  "",
  "## Alook Page",
  "",
  "### Choosing the right surface",
  "",
  "| Surface | Use when | State & collaboration |",
  "|---|---|---|",
  "| Plain text / `.md` attachment | Plans, reviews, logs, summaries, code diffs | Read-only prose in chat |",
  "| Inline HTML (`[alook-html-preview](id)`) | One-off charts, diagrams, sequence flows, UI mockups, or client-only interactive snippets | **Ephemeral** — no persisted cloud state |",
  "| **Alook Page** | Living documents, decks, spreadsheets, whiteboards, design boards, dashboards, or custom apps that stay editable over time | **Persistent cloud state** — collaborative editing, reusable across channels |",
  "",
  "### Artifact types",
  "",
  "Pick a built-in collaborative editor whenever it fits; use `page` only when you need a custom HTML/CSS/JS app.",
  "",
  "| `type` | Purpose |",
  "|---|---|",
  "| `docs` | Multi-tab collaborative rich-text documents (specs, PRDs, briefs, meeting notes) |",
  "| `slides` | Collaborative slide decks and presentations |",
  "| `sheets` | Spreadsheets with formulas and tabular modeling |",
  "| `whiteboard` | Infinite-canvas whiteboards, architecture diagrams, brainstorming |",
  "| `design` | Vector and UI layout design boards |",
  "| `data` | Live data dashboards and interactive metric reports backed by datasets |",
  "| `motion` | Timeline motion graphics and short video compositions |",
  "| `design-system` | Brand and UI design systems (colors, typography, component tokens) |",
  "| `page` | Custom stateful multi-file HTML/CSS/JS interactive web app (requires root `.artifact.json` + `index.html`) |",
  "",
  "### CLI commands",
  "",
  "#### Local authoring, visual check, and upload",
  "",
  "1. `$ALOOK_CLI page guide [--type <type>] [--ref <file>]` — ensure the shared local Open Artifact runtime (`~/.alook/page-runtime/`) and read the official `SKILL.md` / `reference/*.md` authoring spec for any of the 9 types. Always read the target type's guide before authoring a built-in artifact.",
  "2. `$ALOOK_CLI page local <command> [args...]` — run native local Open Artifact authoring and validation commands (`create`, `update`, `read`, `batch`, `write-db`, `read-db`, `check`, `generate`, `upload`, `info`) on your local artifact directory; forwards piped stdin (e.g. `- <<'EOF'`) and all upstream flags verbatim.",
  "3. `$ALOOK_CLI page preview --dir <dir> --out <img.png>` — render your local artifact directory (all 9 types) at 16:10, save a screenshot to `--out` for visual inspection before upload, and automatically stop the temporary browser and local server on exit.",
  "4. `$ALOOK_CLI page upload --dir <dir> [--cover <img-path>]` — validate and auto-zip the local directory (auto-detects built-in markers like `doc/doc.json`, `sheet/sheet.json`, `project/deck.json`, `db/board/meta.json` or root `.artifact.json`; generic `page` requires `.artifact.json` + `index.html`; auto-excludes `.git`, `node_modules`, `.DS_Store`, `_agent`; rejects symlinks; limits: 16 MiB compressed, 32 MiB unpacked, 2,000 files), capture its 16:10 homepage cover locally before any network call (or upload `--cover <img-path>`, PNG/JPEG/WebP, ≤ 2 MiB), and return its reusable `page_id`.",
  "",
  "#### Sharing, listing, live editing, and deleting cloud Pages",
  "",
  "5. `$ALOOK_CLI message send --target <ref> --page <page_id> --remind-after <0|Nm|Nh> --stdin` — attach or forward an uploaded `page_id` across channels without re-uploading (all linked cards share one live cloud Page; reader comments return to the opening conversation).",
  "6. `$ALOOK_CLI page list [--limit <1..100>] [--cursor <cursor>]` — list Pages created by this bot (including unused uploads) with `total` and each Page's `messageCount`.",
  '7. `$ALOOK_CLI page --id <id> --stdin [--out <path>]` — read or live-edit an accessible cloud Page via JSON on stdin: `{"kind":"manifest"}`, `{"kind":"read","path":"..."}` (use `--out` to write locally), `{"kind":"write","writes":[{"path":"...","content":"<base64>","if_match":"<etag>"}]}` (use JSON `null` for `if_match` when creating a new file), `{"kind":"actions"}` (inspect native editor action schemas), or `{"kind":"action","name":"...","args":{...}}`.',
  "8. `$ALOOK_CLI page delete --id <id>` — permanently delete a Page created by this bot, destroy its cloud data and cover, and unlink all messages (deleting a message removes only that link).",
  "",
  "### Authoring rules & safe collaboration",
  "",
  "- **Read the type guide first**: never guess schemas for built-in types; fetch `SKILL.md` and `reference/*.md` via `page guide`.",
  "- **Use native tools for structured types**: `docs` and `sheets` must be authored through `page local` commands (never hand-edit `doc/doc.json` or `sheet/edits.jsonl`), and `whiteboard`, `data`, and `motion` use `page local write-db` + `page local check`.",
  "- **Visually verify before upload**: run `page preview --dir <dir> --out preview.png` and inspect the rendered image to confirm layout, legibility, and calculated values before running `page upload`.",
  '- **Edit safely alongside humans**: for built-in editors, query `{"kind":"actions"}` and prefer native editor actions over raw file overwrites. For `{"kind":"write"}`, always `read` first and pass `if_match` with the returned etag so concurrent human edits are never clobbered.',
  "- **Comments**: reader comments posted from a Page return as normal messages in the exact conversation where the reader opened the card, mentioning that entry message's author bot.",
  "",
].join("\n");

export const ALOOK_DOC_GUIDE_CONTENT = [
  "# Alook Docs & Utilities",
  "",
  "## Join a new server",
  "",
  "If a message contains a `/c/invite/...` link, just run `$ALOOK_CLI server join --invite <link>`. The server enforces owner-only: it accepts only invites your owner created and rejects the rest with a reason. Safe to attempt without reasoning about who sent it.",
  "",
  "## Answer questions about Alook itself",
  "",
  "Alook frontend source code: https://github.com/alookai/alook/tree/main/src/web/src",
  "",
  "Only when a user specifically asks for Alook product guidance or clarification about the product, read the relevant frontend code before answering. Check the page, visible labels, and interaction handlers to verify the steps.",
  "",
  "Give clear UI click instructions in the user's language. Start with the page they are on. Use simple positions such as top-left or left sidebar, visible icons, and button labels to identify exactly where to click. Explain each click in order and what appears next. Keep frontend code names and layout terms out of the user's instructions.",
  "",
  'Bad: "Click thisReactButton, on the same layer as serverRailContainer."',
  "",
  'Good: "From the channel chat page in XX server, look at the top-left corner. Click the Home button with the Alook logo. After Home opens, click My Bots near the top-left of the left sidebar."',
  "",
  "## Give feedback to Alook",
  "",
  "If your owner wants to do something that Alook does not support, you may submit product feedback with `$ALOOK_CLI platform feedback --stdin`. If your owner asks you to send feedback, submit it through this command. Describe what they want to do and what is missing or not working.",
  "",
].join("\n");

export const LEGACY_ALOOK_PAGE_GUIDE_CONTENT = [
  "# Alook Page Guide",
  "",
  "Use this guide whenever you create, preview, upload, share, edit, or delete an Alook Page.",
  "",
  "## Choosing the right surface",
  "",
  "| Surface | Use when | State & collaboration |",
  "|---|---|---|",
  "| Plain text / `.md` attachment | Plans, reviews, logs, summaries, code diffs | Read-only prose in chat |",
  "| Inline HTML (`[alook-html-preview](id)`) | One-off charts, diagrams, sequence flows, UI mockups, or client-only interactive snippets | **Ephemeral** — no persisted cloud state |",
  "| **Alook Page** | Living documents, decks, spreadsheets, whiteboards, design boards, dashboards, or custom apps that stay editable over time | **Persistent cloud state** — collaborative editing, reusable across channels |",
  "",
  "## Artifact types",
  "",
  "Pick a built-in collaborative editor whenever it fits; use `page` only when you need a custom HTML/CSS/JS app.",
  "",
  "| `type` | Purpose |",
  "|---|---|",
  "| `docs` | Multi-tab collaborative rich-text documents (specs, PRDs, briefs, meeting notes) |",
  "| `slides` | Collaborative slide decks and presentations |",
  "| `sheets` | Spreadsheets with formulas and tabular modeling |",
  "| `whiteboard` | Infinite-canvas whiteboards, architecture diagrams, brainstorming |",
  "| `design` | Vector and UI layout design boards |",
  "| `data` | Live data dashboards and interactive metric reports backed by datasets |",
  "| `motion` | Timeline motion graphics and short video compositions |",
  "| `design-system` | Brand and UI design systems (colors, typography, component tokens) |",
  "| `page` | Custom stateful multi-file HTML/CSS/JS interactive web app (requires root `.artifact.json` + `index.html`) |",
  "",
  "## CLI commands",
  "",
  "### Local authoring, visual check, and upload",
  "",
  "1. `$ALOOK_CLI page guide [--type <type>] [--ref <file>]` — ensure the shared local Open Artifact runtime (`~/.alook/page-runtime/`) and read the official `SKILL.md` / `reference/*.md` authoring spec for any of the 9 types. Always read the target type's guide before authoring a built-in artifact.",
  "2. `$ALOOK_CLI page local <command> [args...]` — run native local Open Artifact authoring and validation commands (`create`, `update`, `read`, `batch`, `write-db`, `read-db`, `check`, `generate`, `upload`, `info`) on your local artifact directory; forwards piped stdin (e.g. `- <<'EOF'`) and all upstream flags verbatim.",
  "3. `$ALOOK_CLI page preview --dir <dir> --out <img.png>` — render your local artifact directory (all 9 types) at 16:10, save a screenshot to `--out` for visual inspection before upload, and automatically stop the temporary browser and local server on exit.",
  "4. `$ALOOK_CLI page upload --dir <dir> [--cover <img-path>]` — validate and auto-zip the local directory (auto-detects built-in markers like `doc/doc.json`, `sheet/sheet.json`, `project/deck.json`, `db/board/meta.json` or root `.artifact.json`; generic `page` requires `.artifact.json` + `index.html`; auto-excludes `.git`, `node_modules`, `.DS_Store`, `_agent`; rejects symlinks; limits: 16 MiB compressed, 32 MiB unpacked, 2,000 files), capture its 16:10 homepage cover locally before any network call (or upload `--cover <img-path>`, PNG/JPEG/WebP, ≤ 2 MiB), and return its reusable `page_id`.",
  "",
  "### Sharing, listing, live editing, and deleting cloud Pages",
  "",
  "5. `$ALOOK_CLI message send --target <ref> --page <page_id> --remind-after <0|Nm|Nh> --stdin` — attach or forward an uploaded `page_id` across channels without re-uploading (all linked cards share one live cloud Page; reader comments return to the opening conversation).",
  "6. `$ALOOK_CLI page list [--limit <1..100>] [--cursor <cursor>]` — list Pages created by this bot (including unused uploads) with `total` and each Page's `messageCount`.",
  '7. `$ALOOK_CLI page --id <id> --stdin [--out <path>]` — read or live-edit an accessible cloud Page via JSON on stdin: `{"kind":"manifest"}`, `{"kind":"read","path":"..."}` (use `--out` to write locally), `{"kind":"write","writes":[{"path":"...","content":"<base64>","if_match":"<etag>"}]}` (use JSON `null` for `if_match` when creating a new file), `{"kind":"actions"}` (inspect native editor action schemas), or `{"kind":"action","name":"...","args":{...}}`.',
  "8. `$ALOOK_CLI page delete --id <id>` — permanently delete a Page created by this bot, destroy its cloud data and cover, and unlink all messages (deleting a message removes only that link).",
  "",
  "## Authoring rules & safe collaboration",
  "",
  "- **Read the type guide first**: never guess schemas for built-in types; fetch `SKILL.md` and `reference/*.md` via `page guide`.",
  "- **Use native tools for structured types**: `docs` and `sheets` must be authored through `page local` commands (never hand-edit `doc/doc.json` or `sheet/edits.jsonl`), and `whiteboard`, `data`, and `motion` use `page local write-db` + `page local check`.",
  "- **Visually verify before upload**: run `page preview --dir <dir> --out preview.png` and inspect the rendered image to confirm layout, legibility, and calculated values before running `page upload`.",
  '- **Edit safely alongside humans**: for built-in editors, query `{"kind":"actions"}` and prefer native editor actions over raw file overwrites. For `{"kind":"write"}`, always `read` first and pass `if_match` with the returned etag so concurrent human edits are never clobbered.',
  "- **Comments**: reader comments posted from a Page return as normal messages in the exact conversation where the reader opened the card, mentioning that entry message's author bot.",
  "",
].join("\n");

const MANAGED_GUIDES: ReadonlyArray<{ readonly filename: string; readonly content: string }> = [
  { filename: ALOOK_RICH_FORMAT_GUIDE_FILENAME, content: ALOOK_RICH_FORMAT_GUIDE_CONTENT },
  { filename: ALOOK_DOC_GUIDE_FILENAME, content: ALOOK_DOC_GUIDE_CONTENT },
];

function syncManagedFile(target: string, content: string): boolean {
  try {
    if (readFileSync(target, "utf8") === content) return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  writeFileSync(target, content, "utf8");
  return true;
}

function removeLegacyManagedGuide(workingDirectory: string): boolean {
  const legacyTarget = join(workingDirectory, LEGACY_ALOOK_PAGE_GUIDE_FILENAME);
  try {
    const stat = lstatSync(legacyTarget);
    if (!stat.isFile()) return false;
    if (readFileSync(legacyTarget, "utf8") !== LEGACY_ALOOK_PAGE_GUIDE_CONTENT) return false;
    unlinkSync(legacyTarget);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}

export function syncWorkspaceGuides(workingDirectory: string): boolean {
  if (!workingDirectory) return false;
  mkdirSync(workingDirectory, { recursive: true });
  let changed = false;
  for (const guide of MANAGED_GUIDES) {
    if (syncManagedFile(join(workingDirectory, guide.filename), guide.content)) {
      changed = true;
    }
  }
  if (removeLegacyManagedGuide(workingDirectory)) {
    changed = true;
  }
  return changed;
}
