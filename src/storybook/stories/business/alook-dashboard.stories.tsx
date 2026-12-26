import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { encodeDashboardCardExcerpt, type DashboardContent } from "@alook/shared/dashboard"
import { AlookDashboardView } from "@/components/community/pages/alook-dashboard-view"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { AccountFixtures } from "../../preview/business-fixtures"

const Q4_PRODUCT_PULSE: DashboardContent = {
  description: "Weekly revenue, team retention, and regional pipeline health across core markets.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select", default: "all" },
    { id: "search", label: "Search accounts…", field: "*", type: "search" },
  ],
  refresh: {
    label: "Refresh",
    prompt: "Pull latest Q4 revenue and weekly active team metrics from warehouse.",
  },
  datasets: {
    quarterly: {
      title: "Quarterly Revenue",
      asOf: "Dec 26 · 13:15 UTC",
      sources: [
        { label: "Stripe Ledger", url: "https://stripe.com" },
        { label: "Product Telemetry" },
      ],
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "recurring", label: "Recurring", type: "currency", currency: "USD" },
        { key: "expansion", label: "Expansion", type: "currency", currency: "USD" },
        { key: "mrr", label: "Total MRR", type: "currency", currency: "USD" },
        { key: "teams", label: "Active Teams", type: "number" },
        { key: "churn", label: "Churn Rate", type: "percent" },
        { key: "latency", label: "P95 Latency", type: "number", unit: "ms" },
      ],
      rows: [
        ["Q1 26", "North America", 68000, 14000, 82000, 520, 2.7, 148],
        ["Q1 26", "Europe", 32000, 7500, 39500, 290, 2.5, 162],
        ["Q1 26", "APAC", 18500, 4200, 22700, 175, 2.9, 174],
        ["Q2 26", "North America", 76500, 17200, 93700, 610, 2.4, 134],
        ["Q2 26", "Europe", 36800, 9100, 45900, 335, 2.2, 149],
        ["Q2 26", "APAC", 21400, 5400, 26800, 210, 2.6, 158],
        ["Q3 26", "North America", 85400, 21800, 107200, 715, 2.1, 118],
        ["Q3 26", "Europe", 42200, 11200, 53400, 390, 2.0, 131],
        ["Q3 26", "APAC", 24900, 6800, 31700, 245, 2.3, 142],
        ["Q4 26", "North America", 96800, 27400, 124200, 830, 1.7, 94],
        ["Q4 26", "Europe", 48600, 14100, 62700, 455, 1.8, 108],
        ["Q4 26", "APAC", 29200, 8900, 38100, 295, 1.9, 116],
      ],
    },
    weeklyTeams: {
      title: "Weekly Active Teams",
      asOf: "Dec 26 · 13:15 UTC",
      sources: [{ label: "Telemetry Warehouse" }],
      columns: [
        { key: "week", label: "Week", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "active", label: "Active Teams", type: "number" },
        { key: "power", label: "Daily Habit", type: "number" },
      ],
      rows: [
        ["W45", "North America", 680, 410],
        ["W45", "Europe", 365, 220],
        ["W45", "APAC", 225, 132],
        ["W46", "North America", 712, 438],
        ["W46", "Europe", 384, 236],
        ["W46", "APAC", 240, 145],
        ["W47", "North America", 748, 468],
        ["W47", "Europe", 402, 250],
        ["W47", "APAC", 254, 158],
        ["W48", "North America", 772, 492],
        ["W48", "Europe", 420, 266],
        ["W48", "APAC", 268, 170],
        ["W49", "North America", 796, 514],
        ["W49", "Europe", 436, 282],
        ["W49", "APAC", 282, 184],
        ["W50", "North America", 830, 548],
        ["W50", "Europe", 455, 298],
        ["W50", "APAC", 295, 196],
      ],
    },
    goals: {
      title: "Q4 Goal Attainment",
      asOf: "Dec 26 · 13:15 UTC",
      columns: [
        { key: "goal", label: "Initiative", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "actual", label: "Actual", type: "currency", currency: "USD" },
        { key: "target", label: "Target", type: "currency", currency: "USD" },
      ],
      rows: [
        ["Self-Serve Pro", "North America", 64000, 60000],
        ["Self-Serve Pro", "Europe", 34200, 32000],
        ["Self-Serve Pro", "APAC", 21800, 22000],
        ["Team Annual", "North America", 42000, 45000],
        ["Team Annual", "Europe", 21500, 24000],
        ["Team Annual", "APAC", 12100, 14000],
        ["Enterprise Pilots", "North America", 18200, 20000],
        ["Enterprise Pilots", "Europe", 7000, 10000],
        ["Enterprise Pilots", "APAC", 4200, 6000],
      ],
    },
    mix: {
      title: "Revenue Mix",
      asOf: "Dec 26 · 13:15 UTC",
      columns: [
        { key: "tier", label: "Plan Tier", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "arr", label: "MRR Share", type: "currency", currency: "USD" },
      ],
      rows: [
        ["Team Plan", "North America", 68400],
        ["Team Plan", "Europe", 34600],
        ["Team Plan", "APAC", 20400],
        ["Pro Solo", "North America", 31200],
        ["Pro Solo", "Europe", 17800],
        ["Pro Solo", "APAC", 11500],
        ["Enterprise", "North America", 18600],
        ["Enterprise", "Europe", 7400],
        ["Enterprise", "APAC", 4300],
        ["Usage Add-ons", "North America", 6000],
        ["Usage Add-ons", "Europe", 2900],
        ["Usage Add-ons", "APAC", 1900],
      ],
    },
    accounts: {
      title: "Regional Accounts",
      asOf: "Dec 26 · 13:15 UTC",
      sources: [{ label: "CRM Sync" }],
      columns: [
        { key: "account", label: "Account", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "plan", label: "Plan", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
        { key: "seats", label: "Seats", type: "number" },
        { key: "nrr", label: "NRR", type: "percent" },
      ],
      rows: [
        ["Northstar Labs", "North America", "Enterprise", 12400, 64, 132.4],
        ["Kestrel Studio", "Europe", "Team", 6800, 38, 121.0],
        ["Harbor Systems", "North America", "Enterprise", 9800, 52, 118.5],
        ["Sora Robotics", "APAC", "Team", 5400, 29, 126.2],
        ["Atelier Nord", "Europe", "Team", 4950, 24, 112.8],
        ["Meridian Bio", "North America", "Pro", 3600, 18, 108.4],
        ["Pacific Cloud", "APAC", "Enterprise", 8200, 44, 119.6],
      ],
    },
  },
  widgets: [
    {
      id: "kpi-mrr",
      type: "metric",
      title: "Total MRR",
      dataset: "quarterly",
      value: "mrr",
      aggregate: "sum",
      compare: "previous",
      compareField: "quarter",
      changeLabel: "vs Q3 26",
      span: 3,
    },
    {
      id: "kpi-teams",
      type: "metric",
      title: "Active Teams",
      dataset: "quarterly",
      value: "teams",
      aggregate: "sum",
      compare: "previous",
      compareField: "quarter",
      changeLabel: "vs Q3 26",
      span: 3,
    },
    {
      id: "kpi-churn",
      type: "metric",
      title: "Monthly Churn",
      dataset: "quarterly",
      value: "churn",
      aggregate: "avg",
      compare: "previous",
      compareField: "quarter",
      higherIsBetter: false,
      changeLabel: "vs Q3 26",
      span: 3,
    },
    {
      id: "kpi-latency",
      type: "metric",
      title: "P95 Latency",
      dataset: "quarterly",
      value: "latency",
      aggregate: "avg",
      compare: "previous",
      compareField: "quarter",
      higherIsBetter: false,
      changeLabel: "vs Q3 26",
      span: 3,
    },
    {
      id: "chart-rev-quarter",
      type: "bar",
      title: "Revenue by Quarter",
      caption: "Base recurring plus net expansion MRR",
      dataset: "quarterly",
      x: "quarter",
      y: ["recurring", "expansion"],
      stacked: true,
      span: 6,
    },
    {
      id: "chart-weekly-teams",
      type: "area",
      title: "Weekly Active Teams",
      caption: "Total active workspaces vs daily habit cohorts",
      dataset: "weeklyTeams",
      x: "week",
      y: ["active", "power"],
      span: 6,
    },
    {
      id: "chart-goals",
      type: "progress",
      title: "Q4 Goal Attainment",
      caption: "Aggregated across selected regions",
      dataset: "goals",
      x: "goal",
      value: "actual",
      target: "target",
      span: 6,
    },
    {
      id: "chart-mix",
      type: "pie",
      title: "Revenue Mix by Tier",
      caption: "Current MRR distribution",
      dataset: "mix",
      x: "tier",
      y: ["arr"],
      span: 6,
    },
    {
      id: "table-accounts",
      type: "table",
      title: "Top Regional Accounts",
      caption: "Click any column header to sort",
      dataset: "accounts",
      sortBy: { key: "mrr", direction: "desc" },
      span: 12,
    },
    {
      id: "note-exec",
      type: "text",
      title: "Executive Note",
      text: "Self-Serve Pro cleared its Q4 target two weeks early, led by North America and Europe upgrades. Focus for the final week shifts to converting Enterprise Pilots in APAC and keeping P95 latency under 100ms.",
      span: 12,
    },
  ],
}

const CHAT_DASHBOARD_PAGE: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-dashboard-q4",
  type: "dashboard",
  title: "Q4 Product Pulse",
  excerpt: encodeDashboardCardExcerpt(Q4_PRODUCT_PULSE),
}

const CHAT_DASHBOARD_FALLBACK_PAGE: AlookPageEmbed = {
  kind: "alook_page",
  id: "storybook-dashboard-fallback",
  type: "dashboard",
  title: "Ops Overview (No KPI Excerpt)",
  excerpt: "Weekly warehouse rollup synced every morning.",
}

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

const meta = {
  title: "Web/Business/Live Dashboard",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const ProductPulse: Story = {
  render: () => <InteractiveDashboardStory />,
}

export const ChatKpiCardLightAndDark: Story = {
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <div className="grid min-h-screen grid-cols-1 sm:grid-cols-2">
      <div
        className="alook-tn flex flex-col justify-center gap-4 p-8"
        data-theme-pack="technostalgia"
        data-color-mode="light"
        data-tn-mode="light"
        style={{ background: "var(--tn-paper)" }}
      >
        <p className="font-mono text-xs text-muted-foreground">In-Chat Dashboard Card · Light (0ms KPI Excerpt)</p>
        <OpenArtifactCard page={CHAT_DASHBOARD_PAGE} />
        <OpenArtifactCard page={CHAT_DASHBOARD_FALLBACK_PAGE} />
      </div>
      <div
        className="alook-tn dark flex flex-col justify-center gap-4 p-8"
        data-theme-pack="technostalgia"
        data-color-mode="dark"
        data-tn-mode="dark"
        style={{ background: "var(--tn-paper)" }}
      >
        <p className="font-mono text-xs text-muted-foreground">In-Chat Dashboard Card · Dark (0ms KPI Excerpt)</p>
        <OpenArtifactCard page={CHAT_DASHBOARD_PAGE} />
        <OpenArtifactCard page={CHAT_DASHBOARD_FALLBACK_PAGE} />
      </div>
    </div>
  ),
}
