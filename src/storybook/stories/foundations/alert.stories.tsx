import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Alert } from "../../../web/src/components/ui/alert"
import { Button } from "../../../web/src/components/ui/button"

const meta = {
  title: "Web/Foundations/Alert",
  component: Alert,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Calm inline alert banner supporting neutral error/default surfaces and subtle warning surfaces.",
      },
    },
  },
  argTypes: {
    variant: { control: "select", options: ["default", "error", "warning"] },
    compact: { control: "boolean" },
    title: { control: "text" },
  },
  args: {
    variant: "error",
    children: "Something went wrong.",
  },
} satisfies Meta<typeof Alert>

export default meta
type Story = StoryObj<typeof meta>

export const Error: Story = {
  args: {
    variant: "error",
    children: "Couldn't connect. Try another network.",
    action: (
      <Button variant="outline" size="sm">
        <span>Try again</span>
      </Button>
    ),
  },
}

export const Warning: Story = {
  args: {
    variant: "warning",
    compact: true,
    title: "No AI agents found",
    children: "Install Claude Code, Codex, or Gemini, then restart Alook.",
  },
}

export const Default: Story = {
  args: {
    variant: "default",
    title: "Gathering app logs",
    children: "This usually takes a few seconds.",
  },
}
