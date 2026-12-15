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
          "Fullscreen service worker update and recovery overlay using the unified 192px AlookLoading visual, asymptotic progress bar, >30s rollout hint, and failed auto-recovery prompt.",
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

export const UpdatingOver30s: Story = {
  args: {
    phase: "updating",
    paused: true,
    initialElapsedMs: 45_000,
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
