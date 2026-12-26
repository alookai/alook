import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { Tabs, TabsList, TabsTrigger, TabsCount, TabsContent } from "@/components/ui/tabs"

function ChannelTabs({
  size = "default",
  orientation = "horizontal",
  onValueChange,
}: {
  size?: "default" | "sm"
  orientation?: "horizontal" | "vertical"
  onValueChange?: (value: unknown) => void
}) {
  return (
    <Tabs defaultValue="messages" orientation={orientation} onValueChange={onValueChange}>
      <TabsList size={size} aria-label="Channel sections">
        <TabsTrigger value="messages">
          <span>Messages</span>
          <TabsCount aria-label="3 messages">3</TabsCount>
        </TabsTrigger>
        <TabsTrigger value="members">Members</TabsTrigger>
        <TabsTrigger value="files">Files</TabsTrigger>
        <TabsTrigger value="disabled" disabled>Unavailable</TabsTrigger>
      </TabsList>
      <TabsContent value="messages">Conversation content</TabsContent>
      <TabsContent value="members">Channel members</TabsContent>
      <TabsContent value="files">Shared files</TabsContent>
    </Tabs>
  )
}

const meta = {
  title: "Web/Foundations/Tabs",
  component: ChannelTabs,
  tags: ["autodocs", "ai-generated"],
  args: { size: "default", orientation: "horizontal", onValueChange: fn() },
  argTypes: {
    size: { control: "select", options: ["default", "sm"] },
    orientation: { control: "select", options: ["horizontal", "vertical"] },
  },
} satisfies Meta<typeof ChannelTabs>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const Small: Story = { args: { size: "sm" } }
export const Vertical: Story = { args: { orientation: "vertical" } }
export const SizesAndScrollRail: Story = {
  render: () => (
    <div className="flex max-w-full flex-col gap-6 p-2">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Default (h-8 / 32px tray, 44px mobile hit)</span>
        <ChannelTabs size="default" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Small (h-7 / 28px tray, 44px mobile hit)</span>
        <ChannelTabs size="sm" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Scrollable rail (vertical-breathing wrapper)</span>
        <Tabs defaultValue="tab-1" className="max-w-full">
          <div className="max-w-full overflow-x-auto scrollbar-none py-2 -my-2 sm:py-1 sm:-my-1">
            <TabsList aria-label="Scrollable sections" className="flex-nowrap">
              <TabsTrigger value="tab-1">Collaboration</TabsTrigger>
              <TabsTrigger value="tab-2">Free and local</TabsTrigger>
              <TabsTrigger value="tab-3">Remote control</TabsTrigger>
              <TabsTrigger value="tab-4">Agent identity</TabsTrigger>
              <TabsTrigger value="tab-5">Automation</TabsTrigger>
              <TabsTrigger value="tab-6">Schedules</TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="tab-1">Scrollable rail panel</TabsContent>
        </Tabs>
      </div>
    </div>
  ),
}
