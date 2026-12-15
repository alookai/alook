import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type {
  ChannelBotDefaultPermission,
  ChannelDefaultNotificationLevel,
  ChannelPostingPolicy,
  ChannelType,
  ServerDefaultNotificationLevel,
} from "@alook/shared"
import { Button } from "../../../web/src/components/ui/button"
import { CreateChannelDialog } from "../../../web/src/components/community/settings/create-channel-dialog"

type CreateChannelStoryArgs = {
  category: string
  defaultOpen?: boolean
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  canEditPostingPolicy?: boolean
  canEditBotDefaultPermission?: boolean
  initial?: {
    name: string
    type: ChannelType
    postingPolicy?: ChannelPostingPolicy
    botDefaultPermission?: ChannelBotDefaultPermission
    defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  }
  onCreate: (value: {
    name: string
    type: ChannelType
    postingPolicy?: ChannelPostingPolicy
    botDefaultPermission?: ChannelBotDefaultPermission
    defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  }) => void
}

function CreateChannelExample({
  category,
  defaultOpen = false,
  serverDefaultNotificationLevel = "mentions",
  canEditPostingPolicy = false,
  canEditBotDefaultPermission = canEditPostingPolicy,
  initial,
  onCreate,
}: CreateChannelStoryArgs) {
  const [open, setOpen] = useState(defaultOpen)
  const [created, setCreated] = useState("")
  return <div className="space-y-4 p-6">
    <Button onClick={() => setOpen(true)}>{initial ? "Open Edit channel" : "Open New channel"}</Button>
    <output aria-live="polite" className="block text-sm text-muted-foreground">{created || "The form creates preview data only."}</output>
    {open && (
      <CreateChannelDialog
        category={category}
        serverDefaultNotificationLevel={serverDefaultNotificationLevel}
        initial={initial}
        canEditPostingPolicy={canEditPostingPolicy}
        canEditBotDefaultPermission={canEditBotDefaultPermission}
        onClose={() => setOpen(false)}
        onCreate={(value) => {
          onCreate(value)
          setCreated(`${initial ? "Saved" : "Created"} ${value.type} channel: ${value.name}`)
        }}
      />
    )}
  </div>
}

const meta = {
  title: "Web/Business/Create channel",
  component: CreateChannelExample,
  tags: ["autodocs", "ai-generated"],
  args: { category: "Product", onCreate: fn() },
  argTypes: { category: { control: "text" } },
  parameters: { layout: "fullscreen", docs: { description: { component: "The existing CreateChannelDialog, including its name input, slug preview, Text/Forum choice, Bot permissions help popover, validation and portal. Submission updates only this story's local result." } } },
} satisfies Meta<typeof CreateChannelExample>

export default meta
type Story = StoryObj<typeof meta>

export const Create: Story = {}

export const EditBotPermissions: Story = {
  args: {
    category: "Public",
    defaultOpen: true,
    canEditPostingPolicy: true,
    canEditBotDefaultPermission: true,
    initial: {
      name: "general",
      type: "text",
      postingPolicy: "everyone",
      botDefaultPermission: "write",
    },
  },
}
