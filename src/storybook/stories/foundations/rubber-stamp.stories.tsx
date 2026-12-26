import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { RubberStamp } from "@/components/ui/rubber-stamp"

const meta = {
  title: "Web/Foundations/Rubber stamp",
  component: RubberStamp,
  tags: ["autodocs", "ai-generated"],
  args: { label: "APPROVED", tone: "pass" },
  argTypes: {
    tone: { control: "select", options: ["pass", "destructive"] },
  },
} satisfies Meta<typeof RubberStamp>

export default meta
type Story = StoryObj<typeof meta>

export const Approved: Story = {}
export const Blocked: Story = { args: { label: "BLOCKED", tone: "destructive" } }
export const Verdicts: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-6 p-4">
      <RubberStamp label="APPROVED" tone="pass" />
      <RubberStamp label="ALLOWED" tone="pass" />
      <RubberStamp label="BLOCKED" tone="destructive" />
      <RubberStamp label="DECLINED" tone="destructive" />
    </div>
  ),
}
