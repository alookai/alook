import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { PresenceStatus } from "@/components/community/presence-status"
import { OfficialServerBadge } from "@/components/community/official-server-badge"

const meta = { title: "Web/Business/Presence", tags: ["autodocs", "ai-generated"] } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const StatusPills: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      <PresenceStatus online label="Online" />
      <PresenceStatus online={false} label="Offline" />
      <PresenceStatus online={false} known={false} label="Unknown" />
      <OfficialServerBadge badge="official" official />
      <OfficialServerBadge badge="partner" />
    </div>
  ),
}
