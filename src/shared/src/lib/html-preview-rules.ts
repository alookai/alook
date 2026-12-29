export const MAX_WORKER_HTML_PREVIEW_BYTES = 2 * 1024 * 1024
export const MAX_HTML_PREVIEW_BYTES = MAX_WORKER_HTML_PREVIEW_BYTES
export const HTML_PREVIEW_MARKER = "[alook-html-preview]"
export const HTML_PREVIEW_SANDBOX_VERSION = "0ca36f21492f1735"
export const MAX_GENUI_BYTES = 256 * 1024
export const GENUI_PREVIEW_MARKER = "[alook-ui]"

export const HTML_PREVIEW_CSS_SOURCE_RE = new RegExp(
  [
    String.raw`<!--[\s\S]*?(?:-->|$)`,
    String.raw`<style\b[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)`,
    String.raw`\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))`,
  ].join("|"),
  "gi",
)
export const HTML_PREVIEW_VIEWPORT_HEIGHT_RE = /(?<![\w.+/])(?:\d+(?:\.\d+)?|\.\d+)[sld]?vh(?![\w-])/i
export const HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR = "Use content height instead of viewport height units"

export class HtmlPreviewValidationError extends Error {}

export async function readHtmlPreview(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: { maxBytes?: number | null },
): Promise<string> {
  const maxBytes = options?.maxBytes === undefined ? MAX_WORKER_HTML_PREVIEW_BYTES : options.maxBytes
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })
  function decode(value?: Uint8Array, stream = false) {
    try {
      return decoder.decode(value, { stream })
    } catch {
      throw new HtmlPreviewValidationError("HTML must use UTF-8")
    }
  }
  let size = 0
  let html = ""
  let finished = false
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) {
        finished = true
        break
      }
      size += value.byteLength
      if (maxBytes !== null && size > maxBytes) {
        throw new HtmlPreviewValidationError("HTML exceeds the preview limit")
      }
      html += decode(value, true)
    }
    html += decode()
    if (!html.trim() || html.includes("\0")) {
      throw new HtmlPreviewValidationError("Invalid HTML document")
    }
    return html
  } finally {
    signal?.removeEventListener("abort", abort)
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function hasForbiddenHtmlPreviewViewportHeight(html: string): boolean {
  for (const [, sheet, doubleQuoted, singleQuoted, unquoted] of html.matchAll(HTML_PREVIEW_CSS_SOURCE_RE)) {
    if (HTML_PREVIEW_VIEWPORT_HEIGHT_RE.test(sheet ?? doubleQuoted ?? singleQuoted ?? unquoted ?? "")) {
      return true
    }
  }
  return false
}

const HTML_FILE_EXT_RE = /\.html?$/i
const GENUI_FILE_EXT_RE = /\.(?:jsx|ui|genui)$/i
const GENUI_ALLOWED_MIMES = new Set([
  "",
  "text/plain",
  "text/jsx",
  "text/javascript",
  "application/javascript",
  "application/octet-stream",
  "binary/octet-stream",
])

export function isHtmlPreviewFile(name: string, contentType?: string | null): boolean {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return type === "text/html" || (["", "application/octet-stream", "binary/octet-stream"].includes(type) && HTML_FILE_EXT_RE.test(name))
}

export function isGenUiFile(name: string, contentType?: string | null): boolean {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return GENUI_FILE_EXT_RE.test(name) && GENUI_ALLOWED_MIMES.has(type)
}

export const HTML_PREVIEW_THEME_VARIABLES = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  "destructive",
  "warning",
  "approval-pass",
  "radius",
  "link",
  "surface-base",
  "surface-raised",
  "surface-recessed",
  "surface-border",
  "font-sans",
  "font-mono",
] as const

const HTML_PREVIEW_THEME_VARIABLE_LIST = HTML_PREVIEW_THEME_VARIABLES.map((name) => `\`--${name}\``).join(", ")

export const INLINE_HTML_PREVIEW_RULES = [
  '- **Built-in styles (skip boilerplate CSS)**: The host pre-styles semantic HTML (`h1`–`h4`, `p`, `ul`/`ol`, `a`, `hr`, `blockquote`, `code`/`pre`, `small`, `table`, `button` + `[data-variant="primary"|"ghost"|"destructive"]`, `input`/`select`/`textarea`/`range`, `details`/`summary`, `progress`) and curated `.al-*` classes (`.al-stack`, `.al-row`, `.al-grid`, `.al-card`, `.al-subtle`, `.al-stat` / `.al-stat-label` / `.al-stat-value` / `.al-stat-note`, `.al-badge` + `.al-badge-primary|success|warning|danger`, `.al-tabs` with `[role="tab"][aria-selected="true"]`, `.al-bar` + `.al-bar-fill` using `style="--value:72%"`, `.al-muted`, `.al-mono`) for Light, Dark, and mobile; custom `<style>` overrides them automatically. **Do not re-declare `body`, `h1`–`h4`, `.al-card`, `.al-row`, or `.al-stat` boilerplate** — add `<style>` only for bespoke visuals (such as `<canvas>` sizing or custom layouts).',
  `- **Theme & dark/light adaptation**: The host injects Alook theme CSS variables on \`:root\` (${HTML_PREVIEW_THEME_VARIABLE_LIST}), sets \`:root { color-scheme: light|dark }\`, and toggles \`html.dark\`. Use \`var(...)\` directly (and \`html.dark\` or \`color-scheme\` when dark-specific tweaks are needed); do not hardcode colors to a single light or dark scheme.`,
  "- **Transparent canvas & no outer chrome**: Do not add background colors to `html`, `body`, or the outermost wrapper, and do not add an outer card, border, banner title, or side padding (this rule takes priority over other page-background authoring rules). Internal boxes that need a background use a theme variable, `16px` padding, and `var(--radius)` corners.",
  "- **Responsive width & chart height**: Adapt to the available width across mobile and desktop screens; do not hardcode a desktop page width. Give charts fixed pixel heights.",
  "- **Content-driven height & forbidden viewport units**: Let content set the page height (auto-fitted). Never use `vh`, `dvh`, `svh`, or `lvh` in CSS or inline `style` attributes (rejected on upload), and do not set `height: 100%` on `html` or `body`.",
  "- **Self-contained & offline**: Author a single self-contained UTF-8 `.html` file (`<= 2 MiB`) with inline CSS and JavaScript; do not depend on local file paths. External URLs, scripts, styles, images, fonts, and `fetch`/XHR/WebSockets are blocked — embed all assets and data inline.",
  "- **Embed marker**: Place `[alook-html-preview](attachment-id)` in its own standalone paragraph (with a blank line before and after, without `<...>` angle brackets, and never inside a code block).",
].join("\n")

export const GENUI_PREVIEW_RULES = [
  "- **1-step send (`--ui`)**: Save a UTF-8 `.jsx` (or `.ui` / `.genui`) file (`<= 256 KiB`) and run `$ALOOK_CLI message send --target <ref> --ui <path.jsx> --stdin`. The CLI validates, uploads, and embeds `[alook-ui](id)` automatically (or reuse an existing attachment ID with `-a <id>` and a standalone `[alook-ui](id)` paragraph).",
  "- **Constrained functional JSX (NOT full React)**: Write top-level `const [val, setVal] = useState(init)`, derived `const` bindings, local helper/sub-component functions (`function PlanRow({ item }) { ... }`), and a trailing JSX element/fragment (`export default function` is also accepted). No imports, `useEffect`, refs, `window`/`document`/`fetch`/`eval`, loops (`while`/`for`), or mutable variable assignments (use `.map`/`.filter`/`.reduce` and `useState` setters). Safe built-ins: `Math`, `Number`, `String`, `Boolean`, `Array`, `Set`, `Object.keys/values/entries/fromEntries`, `JSON`, `Intl.NumberFormat`, and non-mutating Array/String/Number methods.",
  "- **Layout & ergonomic HTML tags**: `Column` (`gap`: `xs|sm|md|lg` or px, `align`), `Row` (`gap`, `justify`), `Grid` (`cols={1|2|3|4}`), `Card` (`title`, `subtitle`, `tone=\"default|subtle\"`), `Separator`. Safe HTML aliases (`div`, `section`, `p`, `span`, `strong`, `em`, `ul`, `ol`, `li`, `code`, `hr`, `br`) and local function sub-components also work.",
  "- **Display & safe declarative SVG**: `Heading` (`level={1|2|3|4}`), `Text` (`tone=\"default|muted|primary|success|warning|danger\"`, `weight`, `size`, `tabular`, `mono`), `Badge` (`tone=\"neutral|primary|success|warning|danger\"`), `Stat` (`label`, `value`, `caption`, `progress`, `max`, `tone`), `Progress` (`value`, `max`, `tone`), `Alert` (`tone=\"info|success|warning|danger\"`, `title`), `Code` (`inline`), `Details` (`title`, `defaultOpen`), `Table` + `TableRow` (`header`) + `TableCell` (`align`, `mono`), `BarChart` (`data`, `xKey`, `yKey`, `label`, `valuePrefix`, `valueSuffix`, `tone`), and declarative `<svg>` (`svg`, `g`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text`, `tspan`, `defs`, `linearGradient`, `stop`, `marker`; use `viewBox` + direct camelCase SVG props like `stopColor`/`stopOpacity` with theme CSS vars — no `style`/`foreignObject`/`script`/`image`/`use`/`href`/external `url(...)`).",
  "- **Control components** (`onChange` receives the plain next value directly, NOT a DOM event — write `onChange={setX}`, never `e.target.value`): `Button` (`variant=\"primary|secondary|outline|ghost|destructive\"`, `size=\"sm|default\"`, `disabled`, `onClick`), `Slider` (`label`, `value`, `min`, `max`, `step`, `unit`, `onChange`), `Switch` (`label`, `checked`, `onChange`), `Checkbox` (`label`, `checked`, `onChange`), `SegmentedControl` (`value`, `options`, `onChange`), `Tabs` (`value`/`defaultValue`, `onChange`) + `Tab` (`value`, `label`), `Select` (`label`, `value`, `options`, `onChange`), `Input` (`label`, `value`, `placeholder`, `type`, `onChange`).",
  "- **Host actions (`alook.*`, user-event handlers only)**: `alook.sendReply(text)` (`<Button onClick>` only; sends a direct reply to this message, `<= 1,000` chars), `alook.copy(text)` copies to clipboard, and `alook.toast(message, tone?)` shows a toast.",
  "",
  "```jsx",
  "const [seats, setSeats] = useState(8);",
  "const [plan, setPlan] = useState(\"team\");",
  "const rate = plan === \"team\" ? 24 : 42;",
  "const monthly = seats * rate;",
  "const breakdown = [",
  "  { tier: \"Starter\", cost: seats * 15 },",
  "  { tier: \"Team\", cost: seats * 24 },",
  "  { tier: \"Scale\", cost: seats * 42 },",
  "];",
  "",
  "<Card title=\"Plan estimator\" subtitle=\"Pick a configuration and send your choice directly\">",
  "  <SegmentedControl value={plan} options={[{ value: \"team\", label: \"Team\" }, { value: \"scale\", label: \"Scale\" }]} onChange={setPlan} />",
  "  <Slider label=\"Seats\" value={seats} min={2} max={40} step={2} onChange={setSeats} />",
  "  <Grid cols={2}>",
  "    <Stat label=\"Monthly total\" value={`$${monthly}`} caption={`${seats} seats · $${rate}/seat`} />",
  "    <Stat label=\"Annualized\" value={`$${monthly * 12}`} progress={Math.min(100, seats * 2.5)} />",
  "  </Grid>",
  "  <BarChart label=\"Monthly cost by tier\" data={breakdown} xKey=\"tier\" yKey=\"cost\" valuePrefix=\"$\" />",
  "  <Table>",
  "    <TableRow header><TableCell>Tier</TableCell><TableCell align=\"right\">Per seat</TableCell></TableRow>",
  "    <TableRow><TableCell>Team</TableCell><TableCell align=\"right\" mono>$24</TableCell></TableRow>",
  "    <TableRow><TableCell>Scale</TableCell><TableCell align=\"right\" mono>$42</TableCell></TableRow>",
  "  </Table>",
  "  <Row justify=\"end\">",
  "    <Button variant=\"ghost\" onClick={() => alook.copy(`${plan} / ${seats} seats / $${monthly}/mo`)}>Copy</Button>",
  "    <Button variant=\"primary\" onClick={() => alook.sendReply(`Approved: ${plan} plan, ${seats} seats ($${monthly}/mo)`)}>Send proposal</Button>",
  "  </Row>",
  "</Card>",
  "```",
].join("\n")
