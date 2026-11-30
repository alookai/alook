import { BriefcaseBusinessIcon } from "lucide-react";
import { Code2Icon, HouseIcon, RocketIcon } from "@/components/icons/lucide";

import type { OnboardingSelectOption } from "./onboarding-select-dialog"

export const ONBOARDING_HARNESSES = [
  {
    value: "claude",
    label: "Claude Code",
    description: "Anthropic's local AI agent",
    provider: "claude",
  },
  {
    value: "agy",
    label: "Antigravity CLI",
    description: "Google's local AI agent",
    provider: "agy",
  },
  {
    value: "codex-app",
    label: "Codex App",
    description: "OpenAI's local AI agent",
    provider: "codex-app",
  },
  {
    value: "cursor",
    label: "Cursor",
    description: "Cursor AI editor agent",
    provider: "cursor",
  },
  {
    value: "grok",
    label: "Grok Build",
    description: "xAI's local coding agent",
    provider: "grok",
  },
  {
    value: "opencode",
    label: "OpenCode",
    description: "Open-source AI agent",
    provider: "opencode",
  },
  {
    value: "pi",
    label: "Pi",
    description: "Lightweight local AI agent",
    provider: "pi",
  },
  {
    value: "copilot",
    label: "GitHub Copilot",
    description: "GitHub Copilot CLI agent",
    provider: "copilot",
  },
  {
    value: "codex-cli",
    label: "Codex CLI",
    description: "Terminal-only Codex driver",
    provider: "codex-cli",
    advanced: true,
  },
  {
    value: "qoder",
    label: "Qoder",
    description: "Qoder local coding agent",
    provider: "qoder",
    advanced: true,
  },
  {
    value: "cursor-sdk",
    label: "Cursor SDK",
    description: "Advanced Cursor SDK driver",
    provider: "cursor-sdk",
    advanced: true,
  },
  {
    value: "pi-durable",
    label: "Pi Durable",
    description: "Advanced persistent Pi driver",
    provider: "pi-durable",
    advanced: true,
  },
] as const satisfies readonly OnboardingSelectOption[]

export const ONBOARDING_IDENTITIES = [
  {
    value: "office",
    label: "Work",
    icon: BriefcaseBusinessIcon,
    accentKey: "work",
  },
  {
    value: "developer",
    label: "Software development",
    icon: Code2Icon,
    accentKey: "code",
  },
  {
    value: "founder",
    label: "Building a company",
    icon: RocketIcon,
    accentKey: "rocket",
  },
  {
    value: "home",
    label: "Home and family",
    icon: HouseIcon,
    accentKey: "coral",
  },
] as const satisfies readonly OnboardingSelectOption[]

export function supportsAgentSetup(harness: string | undefined): boolean {
  return harness !== "cursor-sdk" && harness !== "pi-durable"
}
