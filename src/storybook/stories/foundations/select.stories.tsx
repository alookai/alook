import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem, SelectGroup, SelectLabel, SelectSeparator } from "@/components/ui/select"

function ChannelSelect({ disabled = false, placeholder = "Choose a channel", size = "default", onValueChange }: { disabled?: boolean; placeholder?: string; size?: "default" | "sm"; onValueChange?: (value: string | null) => void }) {
  return <Select disabled={disabled} onValueChange={onValueChange}><SelectTrigger size={size} aria-label="Channel"><SelectValue placeholder={placeholder} /></SelectTrigger><SelectContent><SelectGroup><SelectLabel>Channels</SelectLabel><SelectItem value="general">General</SelectItem><SelectItem value="design">Design review</SelectItem><SelectItem value="archive" disabled>Archive (read only)</SelectItem></SelectGroup><SelectSeparator /><SelectItem value="help">Help and support</SelectItem></SelectContent></Select>
}

function DirectItemsSelect({ onValueChange }: { onValueChange?: (value: string | null) => void }) {
  return (
    <div className="flex min-h-64 items-start p-4">
      <Select defaultValue="general" onValueChange={onValueChange}>
        <SelectTrigger aria-label="Model"><SelectValue placeholder="Choose a model" /></SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          <SelectItem value="general">General</SelectItem>
          <SelectItem value="design">Design review</SelectItem>
          <SelectItem value="help">Help and support</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

const meta = {
  title: "Web/Foundations/Select",
  component: ChannelSelect,
  tags: ["autodocs", "ai-generated"],
  args: {
    disabled: false,
    placeholder: "Choose a channel",
    size: "default",
    onValueChange: fn(),
  },
  argTypes: {
    size: { control: "select", options: ["default", "sm"] },
  },
} satisfies Meta<typeof ChannelSelect>
export default meta
type Story = StoryObj<typeof meta>
export const Choose: Story = {}
export const Small: Story = { args: { size: "sm" } }
export const Disabled: Story = { args: { disabled: true } }
export const LongPlaceholder: Story = { args: { placeholder: "Choose a channel for the full project discussion" } }
export const OpenHighlighted: Story = {
  render: (args) => <DirectItemsSelect onValueChange={args.onValueChange} />,
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("combobox", { name: "Model" })
    await userEvent.click(trigger)
    const firstOption = await within(document.body).findByRole("option", { name: "General" })
    await waitFor(async () => {
      await expect(firstOption).toBeVisible()
    })
    await userEvent.hover(firstOption)
  },
}
