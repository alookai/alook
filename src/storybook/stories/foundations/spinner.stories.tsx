import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Spinner } from "../../../web/src/components/ui/spinner"

const meta = {
  title: "Web/Foundations/Spinner",
  component: Spinner,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "centered",
    docs: {
      description: {
        component:
          "Canonical loading spinner primitive with reduced-motion support and optional accessible status label.",
      },
    },
  },
  argTypes: {
    size: { control: "select", options: ["xs", "sm", "md"] },
    label: { control: "text" },
  },
  args: { size: "md" },
} satisfies Meta<typeof Spinner>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const Small: Story = { args: { size: "sm" } }
export const WithLabel: Story = { args: { size: "md", label: "Saving…" } }
