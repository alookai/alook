import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { BusinessSchemaUpdateOverlay } from "@/components/runtime/business-schema-update-overlay"

const meta = {
  title: "Web/Business/Service worker update overlay",
  component: BusinessSchemaUpdateOverlay,
  tags: ["ai-generated"],
  args: {
    onRetry: fn(),
    onReload: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Fullscreen service worker update and recovery overlay aligned with DesktopOnboardingDialog: AlookLoading visual, Caveat brand title, recessed Technostalgia progress bar, rollout reassurance, probe-gated Reload now action, and failed auto-recovery prompt.",
      },
    },
  },
  decorators: [
    (Story) => (
      <BusinessFixtures>
        <Story />
      </BusinessFixtures>
    ),
  ],
} satisfies Meta<typeof BusinessSchemaUpdateOverlay>

export default meta
type Story = StoryObj<typeof meta>

export const Updating: Story = {
  args: {
    phase: "updating",
    paused: true,
    initialElapsedMs: 12_000,
  },
}

export const UpdatingTimeoutFallback: Story = {
  args: {
    phase: "updating",
    paused: true,
    initialElapsedMs: 30_000,
  },
}

export const UpdatingBudgetExhausted: Story = {
  args: {
    phase: "updating",
    paused: true,
    budgetExhausted: true,
    initialElapsedMs: 12_000,
  },
}

export const Ready: Story = {
  args: {
    phase: "updating",
    paused: true,
    ready: true,
    initialElapsedMs: 60_000,
  },
}

export const Failed: Story = {
  args: {
    phase: "failed",
  },
}
