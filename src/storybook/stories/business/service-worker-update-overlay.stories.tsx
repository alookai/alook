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
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Fullscreen service worker update and recovery overlay using the unified 192px AlookLoading visual.",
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
  },
}

export const Failed: Story = {
  args: {
    phase: "failed",
  },
}
