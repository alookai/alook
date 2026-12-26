import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { StepNumber, type StepNumberState } from "@/components/ui/step-number"

const meta = {
  title: "Web/Foundations/Step number",
  component: StepNumber,
  tags: ["autodocs", "ai-generated"],
  args: { step: 1, state: "active" as StepNumberState, showCheckWhenDone: false, spinning: false },
  argTypes: {
    state: { control: "select", options: ["active", "done", "pending"] },
  },
} satisfies Meta<typeof StepNumber>

export default meta
type Story = StoryObj<typeof meta>

export const Active: Story = {}
export const DoneWithCheck: Story = { args: { step: 1, state: "done", showCheckWhenDone: true } }
export const Pending: Story = { args: { step: 3, state: "pending" } }
export const Spinning: Story = { args: { step: 2, state: "active", spinning: true } }
export const ChecklistSequence: Story = {
  render: () => (
    <ol className="flex flex-col gap-3 p-2">
      <li className="flex items-center gap-3 text-sm text-foreground">
        <StepNumber step={1} state="done" showCheckWhenDone />
        <span>Install daemon</span>
      </li>
      <li className="flex items-center gap-3 text-sm font-medium text-foreground">
        <StepNumber step={2} state="active" spinning />
        <span>Pair machine</span>
      </li>
      <li className="flex items-center gap-3 text-sm text-muted-foreground">
        <StepNumber step={3} state="pending" />
        <span>Start first bot</span>
      </li>
    </ol>
  ),
}
