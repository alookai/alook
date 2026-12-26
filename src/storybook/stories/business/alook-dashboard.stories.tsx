import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { encodeDashboardCardExcerpt, type DashboardContent, type DashboardMetricWidget } from "@alook/shared/dashboard"
import { AlookDashboardView } from "@/components/community/pages/alook-dashboard-view"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { AccountFixtures } from "../../preview/business-fixtures"

const kpi = (id: string, title: string, value: string, extra?: Partial<DashboardMetricWidget>): DashboardMetricWidget => ({
  id, type: "metric", title, dataset: "quarterly", value, compare: "previous", compareField: "quarter", ...extra,
})

const Q4_PRODUCT_PULSE: DashboardContent = {
  description: "Weekly revenue, team retention, and regional pipeline health across core markets.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select" },
    { id: "search", label: "Search regions…", field: "*", type: "search" },
  ],
  refresh: { label: "Refresh", prompt: "Pull latest Q4 revenue and active team metrics." },
  datasets: {
    quarterly: {
      asOf: "Dec 26 · 13:15 UTC",
      sources: [{ label: "Stripe Ledger", url: "https://stripe.com" }, { label: "Telemetry" }],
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
    { id: "note-exec", type: "text", title: "Executive Note", text: "North America cleared Q4 target early; focus shifts to APAC." },
  ],
}

const CHAT_CARDS: AlookPageEmbed[] = [
  {
    kind: "alook_page", id: "storybook-dashboard-q4", type: "dashboard",
    title: "Q4 Product Pulse", excerpt: encodeDashboardCardExcerpt(Q4_PRODUCT_PULSE),
  },
  { kind: "alook_page", id: "storybook-dashboard-fallback", type: "dashboard", title: "Ops Overview", excerpt: "Weekly warehouse rollup." },
]

function InteractiveDashboardStory() {
  const [refreshing, setRefreshing] = useState(false)
  const [updatedLabel, setUpdatedLabel] = useState("Updated just now")
  const handleRefresh = () => {
    setRefreshing(true)
    window.setTimeout(() => {
      setRefreshing(false)
      setUpdatedLabel("Updated 1s ago")
    }, 600)
  }
  return (
    <AlookDashboardView
      title="Q4 Product Pulse" content={Q4_PRODUCT_PULSE}
      liveUpdatedLabel={updatedLabel} refreshing={refreshing} onRefresh={handleRefresh}
    />
  )
}

function CardThemeColumn({ mode }: { mode: "light" | "dark" }) {
  return (
    <div
      className={`alook-tn ${mode === "dark" ? "dark " : ""}flex flex-col justify-center gap-4 p-8`}
      data-theme-pack="technostalgia" data-color-mode={mode} data-tn-mode={mode}
      style={{ background: "var(--tn-paper)" }}
    >
      <p className="font-mono text-xs text-muted-foreground">In-Chat Dashboard Card · {mode} (0ms KPI Excerpt)</p>
      {CHAT_CARDS.map((page) => <OpenArtifactCard key={page.id} page={page} />)}
    </div>
  )
}

const meta = {
  title: "Web/Business/Live Dashboard",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: { layout: "fullscreen" },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const ProductPulse: Story = { render: () => <InteractiveDashboardStory /> }
export const ChatKpiCardLightAndDark: Story = {
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <div className="grid min-h-screen grid-cols-1 sm:grid-cols-2">
      <CardThemeColumn mode="light" />
      <CardThemeColumn mode="dark" />
    </div>
  ),
}
