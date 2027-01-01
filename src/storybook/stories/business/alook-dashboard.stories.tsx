import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { waitFor } from "storybook/test"
import { encodeDashboardCardExcerpt, type DashboardContent, type DashboardMetricWidget } from "@alook/shared/dashboard"
import { AlookDashboardView } from "@/components/community/pages/alook-dashboard-view"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { AccountFixtures } from "../../preview/business-fixtures"

const kpi = (id: string, title: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget => ({
  id, type: "metric", title, dataset: "quarterly", value, compareBy: "quarter", ...extra,
})

const EXEC_NOTE_MARKDOWN = [
  "### Regional Highlights",
  "",
  "**North America** cleared its Q4 target early (`$124.2K` vs `$120K`), driven by *enterprise renewals*"
    + " and steady expansion. See the [Q4 pipeline playbook](https://alook.ai/blog) for regional benchmarks.",
  "",
  "- **North America**: `+15.9%` QoQ MRR with churn down to `1.7%`",
  "- **Europe**: closing the final `$2.3K` gap before quarter close",
  "",
  "1. Reallocate outbound SDR coverage to DACH & UK accounts",
  "2. Ship automated renewal alerts via `alook page write --dashboard`",
  "",
  "> Focus shifts to Europe in the final sprint — two enterprise contracts in legal review cover the remaining gap.",
  "",
  "| Region | Q4 MRR | Target | Status |",
  "| --- | --- | --- | --- |",
  "| North America | $124.2K | $120K | Exceeded |",
  "| Europe | $62.7K | $65K | In progress |",
  "",
  "```bash",
  "alook page write --id pg_q4_pulse --file ./q4-metrics.json --title \"Q4 Product Pulse\"",
  "```",
].join("\n")

const Q4_PRODUCT_PULSE: DashboardContent = {
  description: "Weekly revenue, team retention, and regional pipeline health across core markets.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select" },
    { id: "search", label: "Search regions…", type: "search" },
  ],
  datasets: {
    quarterly: {
      asOf: "Dec 26 · 13:15 UTC",
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "recurring", label: "Recurring", type: "currency", currency: "USD" },
        { key: "mrr", label: "Total MRR", type: "currency", currency: "USD" },
        { key: "target", label: "Target", type: "currency", currency: "USD" },
        { key: "teams", label: "Active Teams", type: "number" },
        { key: "churn", label: "Churn Rate", type: "percent" },
      ],
      rows: [
        ["Q3 26", "North America", 85400, 107200, 110000, 715, 2.1],
        ["Q3 26", "Europe", 42200, 53400, 56000, 390, 2.0],
        ["Q4 26", "North America", 96800, 124200, 120000, 830, 1.7],
        ["Q4 26", "Europe", 48600, 62700, 65000, 455, 1.8],
      ],
    },
  },
  widgets: [
    kpi("kpi-mrr", "Total MRR", "mrr"),
    kpi("kpi-teams", "Active Teams", "teams"),
    kpi("kpi-churn", "Monthly Churn", "churn", { aggregate: "avg", higherIsBetter: false }),
    { id: "chart-rev", type: "bar", title: "Revenue", dataset: "quarterly", x: "quarter", y: ["recurring", "mrr"], stacked: true },
    { id: "chart-teams", type: "area", title: "Active Teams Trend", dataset: "quarterly", x: "quarter", y: ["teams"], seriesBy: "region" },
    { id: "chart-goals", type: "progress", title: "Q4 Goal Attainment", dataset: "quarterly", x: "region", value: "mrr", target: "target" },
    { id: "chart-mix", type: "pie", title: "MRR Share by Region", dataset: "quarterly", x: "region", y: ["mrr"] },
    { id: "table-rev", type: "table", title: "Regional Breakdown", dataset: "quarterly", sortBy: { key: "mrr", direction: "desc" } },
    { id: "note-exec", type: "text", title: "Executive Note", text: EXEC_NOTE_MARKDOWN },
  ],
}

const CHAT_CARDS: AlookPageEmbed[] = [
  {
    kind: "alook_page", id: "storybook-dashboard-q4", type: "dashboard",
    title: "Q4 Product Pulse", excerpt: encodeDashboardCardExcerpt(Q4_PRODUCT_PULSE),
  },
  { kind: "alook_page", id: "storybook-dashboard-fallback", type: "dashboard", title: "Ops Overview", excerpt: "Weekly warehouse rollup." },
]

const meta = {
  title: "Web/Business/Live Dashboard",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: { layout: "fullscreen" },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const EXEC_MERMAID_NOTE_MARKDOWN = [
  "### Pipeline Topology",
  "",
  "Traffic flows through edge routing into regional workers before landing in the quarterly rollup.",
  "",
  "```mermaid",
  "flowchart LR",
  "  Edge[Cloudflare Edge] --> Router[Regional Router]",
  "  Router --> NA[North America]",
  "  Router --> EU[Europe]",
  "  NA --> Rollup[MRR Rollup]",
  "  EU --> Rollup",
  "```",
].join("\n")

const EXEC_INVALID_MERMAID_MARKDOWN = [
  "Draft diagram awaiting syntax fix from the analytics bot:",
  "",
  "```mermaid",
  "flowchart LR",
  "  Metrics --> [broken syntax",
  "```",
].join("\n")

const Q4_MERMAID_PULSE: DashboardContent = {
  ...Q4_PRODUCT_PULSE,
  widgets: [
    kpi("kpi-mrr", "Total MRR", "mrr"),
    kpi("kpi-teams", "Active Teams", "teams"),
    kpi("kpi-churn", "Monthly Churn", "churn", { aggregate: "avg", higherIsBetter: false }),
    {
      id: "chart-rev",
      type: "bar",
      title: "Revenue",
      dataset: "quarterly",
      x: "quarter",
      y: ["recurring", "mrr"],
      stacked: true,
    },
    { id: "note-arch", type: "text", title: "Pipeline Architecture", text: EXEC_MERMAID_NOTE_MARKDOWN },
    { id: "note-invalid", type: "text", title: "Syntax Validation", text: EXEC_INVALID_MERMAID_MARKDOWN },
  ],
}

export const ProductPulse: Story = {
  render: () => <AlookDashboardView title="Q4 Product Pulse" content={Q4_PRODUCT_PULSE} updatedLabel="Dec 26, 13:15 UTC" />,
}

export const ProductPulseMermaid: Story = {
  render: () => (
    <AlookDashboardView
      title="Q4 Product Pulse"
      content={Q4_MERMAID_PULSE}
      updatedLabel="Dec 26, 13:15 UTC"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(
      () => {
        const svgs = canvasElement.querySelectorAll('[data-streamdown="mermaid"] [role="img"] svg')
        const alerts = canvasElement.querySelectorAll('[data-streamdown="mermaid"] [role="alert"]')
        if (svgs.length < 1 || alerts.length < 1) {
          throw new Error(`Waiting for dashboard mermaid diagrams (${svgs.length} svgs, ${alerts.length} alerts)`)
        }
      },
      { timeout: 10000 },
    )
  },
}
export const ChatKpiCardLightAndDark: Story = {
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <div className="grid min-h-screen grid-cols-1 sm:grid-cols-2">
      {(["light", "dark"] as const).map((mode) => (
        <div
          key={mode}
          className={`alook-tn ${mode === "dark" ? "dark " : ""}flex flex-col justify-center gap-4 p-8`}
          data-theme-pack="technostalgia" data-color-mode={mode} data-tn-mode={mode} style={{ background: "var(--tn-paper)" }}
        >
          <p className="font-mono text-xs text-muted-foreground">In-Chat Dashboard Card · {mode} (0ms KPI Excerpt)</p>
          {CHAT_CARDS.map((page) => <OpenArtifactCard key={page.id} page={page} />)}
        </div>
      ))}
    </div>
  ),
}
