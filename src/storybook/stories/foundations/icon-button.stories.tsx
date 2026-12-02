import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { Settings, X } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"

const meta = {
  title: "Web/Foundations/IconButton",
  component: IconButton,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "centered",
    docs: {
      description: {
        component:
          "Standalone icon-only button with a required hover-gated tooltip and automatic aria-label derivation.",
      },
    },
  },
  argTypes: {
    variant: {
      control: "select",
      options: ["default", "outline", "secondary", "ghost", "destructive", "link"],
    },
    size: {
      control: "select",
      options: ["icon-xs", "icon-sm", "icon", "icon-lg"],
    },
    disabled: { control: "boolean" },
    tooltipSide: {
      control: "select",
      options: ["top", "bottom", "left", "right"],
    },
  },
  args: {
    variant: "ghost",
    size: "icon",
    tooltip: "Settings",
    disabled: false,
    onClick: fn(),
    children: <Settings />,
  },
} satisfies Meta<typeof IconButton>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const Secondary: Story = {
  args: {
    variant: "secondary",
    size: "icon-lg",
    tooltip: "Close panel",
    children: <X />,
  },
}
export const DisabledWithExplanation: Story = {
  args: {
    disabled: true,
    tooltipWhenDisabled: true,
    tooltip: "The server owner cannot leave",
    "aria-label": "Leave server",
    children: <X />,
  },
}
