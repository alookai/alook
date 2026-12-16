import { decodeHashConfig, encodeHashConfig } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

export type CodingCliPlanId = "claude-pro" | "claude-max" | "codex-plus" | "codex-pro" | "cursor-pro"
type AlookPlanId = "free" | "studio" | "house" | "self-hosted"

export type CostCalculatorConfig = {
  teammates: number; activeBots: number; machines: number; cliPlans: readonly CodingCliPlanId[]
  directApiPerDev: number; cloudSeatPrice: number; cloudMarkupPct: number; preferSelfHosted: boolean
}
type AlookPlanSpec = { id: AlookPlanId; name: string; monthlyPrice: number; summary: string }

export const COST_CALCULATOR_URL = toolUrl("ai-agent-cost-calculator")

export const CODING_CLI_PLANS: readonly { id: CodingCliPlanId; label: string; monthlyPerDev: number; group: "claude" | "codex" | "cursor" }[] = [
  { id: "claude-pro", label: "Claude Code Pro ($20/dev)", monthlyPerDev: 20, group: "claude" },
  { id: "claude-max", label: "Claude Code Max ($100/dev)", monthlyPerDev: 100, group: "claude" },
  { id: "codex-plus", label: "Codex CLI Plus ($20/dev)", monthlyPerDev: 20, group: "codex" },
  { id: "codex-pro", label: "Codex CLI Pro ($200/dev)", monthlyPerDev: 200, group: "codex" },
  { id: "cursor-pro", label: "Cursor Pro ($20/dev)", monthlyPerDev: 20, group: "cursor" },
] as const

const ALOOK_PLANS: Record<AlookPlanId, AlookPlanSpec> = {
  free: { id: "free", name: "Alook Free", monthlyPrice: 0, summary: "Up to 3 active bots · 1 online machine · unlimited humans ($0/seat)" },
  studio: { id: "studio", name: "Alook Studio", monthlyPrice: 20, summary: "Up to 10 active bots · 5 online machines · unlimited humans ($0/seat)" },
  house: { id: "house", name: "Alook House", monthlyPrice: 40, summary: "Up to 40 active bots · 10 online machines · unlimited humans ($0/seat)" },
  "self-hosted": { id: "self-hosted", name: "Alook Self-Hosted (Apache 2.0)", monthlyPrice: 0, summary: "Run on your own infrastructure · $0 platform license · unlimited humans & bots" },
}

export const TEAM_COST_PRESETS: readonly { id: string; label: string; description: string; config: CostCalculatorConfig }[] = [
  { id: "solo-indie", label: "Solo indie dev", description: "1 dev · 2 active bots · 1 machine · Claude Pro", config: { teammates: 1, activeBots: 2, machines: 1, cliPlans: ["claude-pro"], directApiPerDev: 0, cloudSeatPrice: 20, cloudMarkupPct: 20, preferSelfHosted: false } },
  { id: "startup-5", label: "5-dev startup team", description: "5 devs · 6 bots · 3 machines · Claude Max + Codex Plus", config: { teammates: 5, activeBots: 6, machines: 3, cliPlans: ["claude-max", "codex-plus"], directApiPerDev: 0, cloudSeatPrice: 25, cloudMarkupPct: 20, preferSelfHosted: false } },
  { id: "squad-12", label: "12-dev engineering squad", description: "12 devs · 18 bots · 6 machines · Claude Max + Codex Plus + Cursor", config: { teammates: 12, activeBots: 18, machines: 6, cliPlans: ["claude-max", "codex-plus", "cursor-pro"], directApiPerDev: 0, cloudSeatPrice: 30, cloudMarkupPct: 25, preferSelfHosted: false } },
  { id: "heavy-api", label: "Heavy API team", description: "8 devs · 12 bots · 5 machines · $180/dev direct API + Claude Pro", config: { teammates: 8, activeBots: 12, machines: 5, cliPlans: ["claude-pro"], directApiPerDev: 180, cloudSeatPrice: 35, cloudMarkupPct: 30, preferSelfHosted: false } },
] as const

export const DEFAULT_COST_CONFIG: CostCalculatorConfig = TEAM_COST_PRESETS[1].config

export const clampInt = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : min

export function findMatchingCostPreset(config: CostCalculatorConfig) {
  return TEAM_COST_PRESETS.find(({ config: p }) =>
    p.teammates === config.teammates && p.activeBots === config.activeBots && p.machines === config.machines
    && p.directApiPerDev === config.directApiPerDev && p.cloudSeatPrice === config.cloudSeatPrice
    && p.cloudMarkupPct === config.cloudMarkupPct && p.preferSelfHosted === config.preferSelfHosted
    && p.cliPlans.length === config.cliPlans.length && p.cliPlans.every((id) => config.cliPlans.includes(id))) ?? null
}

export function toggleCliPlan(current: readonly CodingCliPlanId[], planId: CodingCliPlanId): readonly CodingCliPlanId[] {
  if (current.includes(planId)) return current.filter((id) => id !== planId)
  const group = CODING_CLI_PLANS.find((p) => p.id === planId)?.group
  return group ? [...current.filter((id) => CODING_CLI_PLANS.find((p) => p.id === id)?.group !== group), planId] : current
}

export function recommendAlookPlan(activeBots: number, machines: number, preferSelfHosted = false): AlookPlanSpec {
  if (preferSelfHosted) return ALOOK_PLANS["self-hosted"]
  if (activeBots <= 3 && machines <= 1) return ALOOK_PLANS.free
  if (activeBots <= 10 && machines <= 5) return ALOOK_PLANS.studio
  return activeBots <= 40 && machines <= 10 ? ALOOK_PLANS.house : ALOOK_PLANS["self-hosted"]
}

export function calculateAgentCosts(raw: CostCalculatorConfig) {
  const teammates = clampInt(raw.teammates, 1, 200), activeBots = clampInt(raw.activeBots, 1, 100), machines = clampInt(raw.machines, 1, 50)
  const directApiPerDev = clampInt(raw.directApiPerDev, 0, 5000), cloudSeatPrice = clampInt(raw.cloudSeatPrice, 0, 100), cloudMarkupPct = clampInt(raw.cloudMarkupPct, 0, 100)
  const perDevCliSpend = raw.cliPlans.reduce((sum, id) => sum + (CODING_CLI_PLANS.find((p) => p.id === id)?.monthlyPerDev ?? 0), 0)
  const perDevAiSpend = perDevCliSpend + directApiPerDev
  const teamAiMonthly = teammates * perDevAiSpend
  const cloudSeatMonthly = teammates * cloudSeatPrice
  const cloudMarkupMonthly = Math.round(teamAiMonthly * (cloudMarkupPct / 100))
  const cloudTotalMonthly = cloudSeatMonthly + teamAiMonthly + cloudMarkupMonthly
  const cloudTotalAnnual = cloudTotalMonthly * 12
  const recommendedPlan = recommendAlookPlan(activeBots, machines, raw.preferSelfHosted)
  const alookPlatformMonthly = recommendedPlan.monthlyPrice
  const alookTotalMonthly = teamAiMonthly + alookPlatformMonthly
  const alookTotalAnnual = alookTotalMonthly * 12
  const monthlySavings = cloudTotalMonthly - alookTotalMonthly
  const annualSavings = cloudTotalAnnual - alookTotalAnnual
  return {
    perDevCliSpend, perDevAiSpend, teamAiMonthly, cloudSeatMonthly, cloudMarkupMonthly, cloudTotalMonthly, cloudTotalAnnual,
    recommendedPlan, alookPlatformMonthly, alookTotalMonthly, alookTotalAnnual,
    selfHostedTotalMonthly: teamAiMonthly, selfHostedTotalAnnual: teamAiMonthly * 12,
    monthlySavings, annualSavings, savingsPercent: cloudTotalMonthly > 0 ? Math.round((monthlySavings / cloudTotalMonthly) * 100) : 0,
    selfHostedAnnualSavings: cloudTotalAnnual - teamAiMonthly * 12,
  }
}

export type CostCalculationResult = ReturnType<typeof calculateAgentCosts>
export const formatUsd = (amount: number): string => `${amount < 0 ? "-" : ""}$${Math.abs(Math.round(amount)).toLocaleString("en-US")}`

export function buildCostMarkdownReport(config: CostCalculatorConfig, calc: CostCalculationResult): string {
  const cliSummary = config.cliPlans.length ? config.cliPlans.map((id) => CODING_CLI_PLANS.find((p) => p.id === id)?.label ?? id).join(" + ") : "Direct API only"
  const row = (label: string, a: string, b: string, c: string) => `| ${label} | ${a} | ${b} | ${c} |`
  return [
    "# AI Coding Agent Team Budget Estimate", "", `Generated with [Alook AI Agent Cost Calculator](${COST_CALCULATOR_URL})`, "",
    "## Team & workload inputs",
    `- **Teammates**: ${config.teammates} · **Active bots**: ${config.activeBots} · **Machines**: ${config.machines}`,
    `- **Coding CLI subscriptions**: ${cliSummary} · **Direct API/dev**: ${formatUsd(config.directApiPerDev)}/mo`,
    `- **Cloud benchmark**: ${formatUsd(config.cloudSeatPrice)}/seat/mo + ${config.cloudMarkupPct}% token/credit markup`, "",
    "## Monthly & annual comparison", "",
    row("Cost line", "Cloud seat + markup workspace", "Own subscriptions + Alook", "Apache 2.0 self-hosted"),
    "| :--- | ---: | ---: | ---: |",
    row(`Human workspace seats (${config.teammates})`, `${formatUsd(calc.cloudSeatMonthly)}/mo`, "$0/mo", "$0/mo"),
    row("Coding subscriptions & direct API", `${formatUsd(calc.teamAiMonthly)}/mo`, `${formatUsd(calc.teamAiMonthly)}/mo`, `${formatUsd(calc.teamAiMonthly)}/mo`),
    row(`Cloud credit / token markup (${config.cloudMarkupPct}%)`, `${formatUsd(calc.cloudMarkupMonthly)}/mo`, "$0/mo", "$0/mo"),
    row(`Platform tier (${calc.recommendedPlan.name})`, "Included above", `${formatUsd(calc.alookPlatformMonthly)}/mo`, "$0/mo"),
    row("**Total monthly**", `**${formatUsd(calc.cloudTotalMonthly)}/mo**`, `**${formatUsd(calc.alookTotalMonthly)}/mo**`, `**${formatUsd(calc.selfHostedTotalMonthly)}/mo**`),
    row("**Total annual**", `**${formatUsd(calc.cloudTotalAnnual)}/yr**`, `**${formatUsd(calc.alookTotalAnnual)}/yr**`, `**${formatUsd(calc.selfHostedTotalAnnual)}/yr**`), "",
    "## Summary",
    `- **Recommended Alook plan**: ${calc.recommendedPlan.name} (${calc.recommendedPlan.summary})`,
    `- **Estimated savings vs cloud benchmark**: ${formatUsd(calc.monthlySavings)}/mo (${formatUsd(calc.annualSavings)}/yr, ${calc.savingsPercent}%)`,
    `- **Self-hosted Apache 2.0 savings**: ${formatUsd(calc.selfHostedAnnualSavings)}/yr (excluding your own host VM)`, "",
  ].join("\n")
}

export const encodeCostConfigToHash = (config: CostCalculatorConfig): string => encodeHashConfig(config)

export function decodeCostConfigFromHash(hash: string): CostCalculatorConfig | null {
  const raw = decodeHashConfig(hash)
  if (!raw) return null
  const valid = Array.isArray(raw.cliPlans) ? raw.cliPlans.filter((id): id is CodingCliPlanId => CODING_CLI_PLANS.some((p) => p.id === id)) : [...DEFAULT_COST_CONFIG.cliPlans]
  const cliPlans = valid.filter((id, i) => valid.findIndex((other) => CODING_CLI_PLANS.find((p) => p.id === other)?.group === CODING_CLI_PLANS.find((p) => p.id === id)?.group) === i)
  const num = (v: unknown, fb: number, min: number, max: number) => (typeof v === "number" ? clampInt(v, min, max) : fb)
  return {
    teammates: num(raw.teammates, DEFAULT_COST_CONFIG.teammates, 1, 200), activeBots: num(raw.activeBots, DEFAULT_COST_CONFIG.activeBots, 1, 100),
    machines: num(raw.machines, DEFAULT_COST_CONFIG.machines, 1, 50), cliPlans,
    directApiPerDev: num(raw.directApiPerDev, DEFAULT_COST_CONFIG.directApiPerDev, 0, 5000), cloudSeatPrice: num(raw.cloudSeatPrice, DEFAULT_COST_CONFIG.cloudSeatPrice, 0, 100),
    cloudMarkupPct: num(raw.cloudMarkupPct, DEFAULT_COST_CONFIG.cloudMarkupPct, 0, 100), preferSelfHosted: typeof raw.preferSelfHosted === "boolean" ? raw.preferSelfHosted : false,
  }
}

export const buildCostCalculatorEmbedCode = () =>
  buildToolEmbedCode("ai-agent-cost-calculator", "Alook AI Agent Cost Calculator", "Alook AI Agent Cost Calculator", 820)
