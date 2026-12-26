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
        { key: "expansion", label: "Expansion", type: "currency", currency: "USD" },
        { key: "mrr", label: "Total MRR", type: "currency", currency: "USD" },
        { key: "target", label: "Target", type: "currency", currency: "USD" },
        { key: "teams", label: "Active Teams", type: "number" },
        { key: "churn", label: "Churn Rate", type: "percent" },
        { key: "latency", label: "P95 Latency", type: "number", unit: "ms" },
      ],
      rows: [
        ["Q3 26", "North America", 85400, 21800, 107200, 110000, 715, 2.1, 118],
        ["Q3 26", "Europe", 42200, 11200, 53400, 56000, 390, 2.0, 131],
        ["Q3 26", "APAC", 24900, 6800, 31700, 35000, 245, 2.3, 142],
        ["Q4 26", "North America", 96800, 27400, 124200, 120000, 830, 1.7, 94],
        ["Q4 26", "Europe", 48600, 14100, 62700, 65000, 455, 1.8, 108],
        ["Q4 26", "APAC", 29200, 8900, 38100, 42000, 295, 1.9, 116],
      ],
    },
  },
  widgets: [
    kpi("kpi-mrr", "Total MRR", "mrr"),
    kpi("kpi-teams", "Active Teams", "teams"),
    kpi("kpi-churn", "Monthly Churn", "churn", { aggregate: "avg", higherIsBetter: false }),
    kpi("kpi-latency", "P95 Latency", "latency", { aggregate: "avg", higherIsBetter: false }),
    {
      id: "chart-rev", type: "bar", title: "Revenue by Quarter", dataset: "quarterly",
      x: "quarter", y: ["recurring", "expansion"], stacked: true,
    },
    { id: "chart-teams", type: "area", title: "Active Teams Trend", dataset: "quarterly", x: "quarter", y: ["teams"], seriesBy: "region" },
    { id: "chart-goals", type: "progress", title: "Q4 Goal Attainment", dataset: "quarterly", x: "region", value: "mrr", target: "target" },
    { id: "chart-mix", type: "pie", title: "MRR Share by Region", dataset: "quarterly", x: "region", y: ["mrr"] },
    { id: "table-rev", type: "table", title: "Regional Breakdown", dataset: "quarterly", sortBy: { key: "mrr", direction: "desc" } },
    {
      id: "note-exec", type: "text", title: "Executive Note",
      text: "North America cleared Q4 target early; final-week focus is APAC conversion.",
    },
  ],
}

const chatCard = (id: string, title: string, excerpt?: string): AlookPageEmbed =>
  ({ kind: "alook_page", id, type: "dashboard", title, excerpt })

const CHAT_CARDS: AlookPageEmbed[] = [
  chatCard("storybook-dashboard-q4", "Q4 Product Pulse", encodeDashboardCardExcerpt(Q4_PRODUCT_PULSE)),
  chatCard("storybook-dashboard-fallback", "Ops Overview", "Weekly warehouse rollup synced every morning."),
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
      title="Q4 Product Pulse"
      content={Q4_PRODUCT_PULSE}
      liveUpdatedLabel={updatedLabel}
      refreshing={refreshing}
      onRefresh={handleRefresh}
    />
  )
}

function CardThemeColumn({ mode }: { mode: "light" | "dark" }) {
  return (
    <div
      className={`alook-tn ${mode === "dark" ? "dark " : ""}flex flex-col justify-center gap-4 p-8`}
      data-theme-pack="technostalgia"
      data-color-mode={mode}
      data-tn-mode={mode}
      style={{ background: "var(--tn-paper)" }}
    >
      <p className="font-mono text-xs text-muted-foreground">
        In-Chat Dashboard Card · {mode === "dark" ? "Dark" : "Light"} (0ms KPI Excerpt)
      </p>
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
