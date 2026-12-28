import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, within } from "storybook/test"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { ChannelPinnedBar } from "@/components/community/channels/channel-pinned-bar"
import { Avatar } from "@/components/community/community-avatar"
import { ComposerStaticShell } from "@/components/community/messages/composer/composer-static-shell"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import type { Msg } from "@/lib/community/models/message"
import { BusinessFixtures } from "../../preview/business-fixtures"

const SAMPLE_PINS: Msg[] = [
  {
    id: "pin-1",
    type: "chat",
    seq: 9849,
    authorId: "demo-gus",
    authorName: "Gus",
    content: "Run `pnpm check:ui` after visual sign-off before opening the PR.",
    createdAt: "2026-12-28T03:57:00.000Z",
    attachments: [
      {
        id: "att-1",
        kind: "file",
        name: "release-gate-checklist.pdf",
        contentType: "application/pdf",
        url: "/attachments/release-gate-checklist.pdf",
        size: "248 KB",
      },
    ],
  },
  {
    id: "pin-2",
    type: "chat",
    seq: 9842,
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Keep semantic proximity tight inside groups and 18px between pinned cards.",
    createdAt: "2026-12-27T08:40:00.000Z",
  },
  {
    id: "pin-3",
    type: "chat",
    seq: 9811,
    authorId: "demo-shelly",
    authorName: "Shelly",
    content: "Verify /c CSS budget stays under limit and 390px has zero horizontal overflow.",
    createdAt: "2026-12-26T10:15:00.000Z",
    pages: [
      {
        kind: "alook_page",
        id: "page-1",
        type: "docs",
        title: "Q4 Release Runbook",
      },
    ],
  },
]

function ChannelPinnedFixture({
  pins = SAMPLE_PINS,
  initialOpen = false,
  canManagePins = true,
  widthClass = "w-full max-w-140",
  heightClass = "h-130",
}: {
  pins?: Msg[]
  initialOpen?: boolean
  canManagePins?: boolean
  widthClass?: string
  heightClass?: string
}) {
  const [open, setOpen] = useState(initialOpen)
  const [items, setItems] = useState<Msg[]>(pins)
  const onJump = fn()

  return (
    <div
      data-slot="community-app-surface"
      className={
        `relative flex ${widthClass} ${heightClass} flex-col overflow-hidden`
        + " rounded-2xl border border-border bg-background text-foreground shadow-(--e1)"
      }
    >
      <ChannelHeader
        channel="general"
        kind="text"
        rightPanel={open ? "pinned" : null}
        onToggle={() => setOpen((prev) => !prev)}
      />
      <div
        data-slot="community-message-list-clip"
        className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <ChannelPinnedBar
          pinned={items}
          open={open}
          onOpenChange={setOpen}
          canManagePins={canManagePins}
          onJumpToMessage={onJump}
          onUnpinMessage={canManagePins ? (id) => setItems((prev) => prev.filter((item) => item.id !== id)) : undefined}
          onPreviewAttachment={fn()}
          onPreviewImage={fn()}
        />
        <div
          className={
            "flex min-h-0 flex-1 flex-col justify-end gap-3 overflow-hidden px-4 pb-3"
            + (items.length > 0 ? " pt-14" : " pt-3")
          }
        >
          <div className="flex items-start gap-2.5">
            <Avatar label="/landing/people/lin.webp" seed="demo-gus" size={32} />
            <div className="min-w-0 flex-1">
              <MessageAuthorLine variant="compact" authorName="Gus" timestamp="11:57" />
              <p className="mt-0.5 text-sm leading-relaxed text-foreground/90">
                Let us keep pinned announcements visible at the top of the channel without crowding the messages.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-2.5">
            <Avatar label="/landing/people/nina.webp" seed="demo-alli" size={32} />
            <div className="min-w-0 flex-1">
              <MessageAuthorLine variant="compact" authorName="Alli" timestamp="11:58" />
              <p className="mt-0.5 text-sm leading-relaxed text-foreground/90">
                Clicking the inset card opens the aligned list with Jump and Unpin controls.
              </p>
            </div>
          </div>
        </div>
        <div className="shrink-0 bg-background px-3 pb-3 pt-1">
          <ComposerStaticShell placeholder="Message #general" showMemes showAttach showSend />
        </div>
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/Channel Pinned Bar",
  tags: ["ai-generated"],
  parameters: { layout: "centered" },
  decorators: [(Story) => <BusinessFixtures><Story /></BusinessFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLightCollapsed: Story = {
  render: () => <ChannelPinnedFixture initialOpen={false} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const bar = canvas.getByRole("button", { name: /3 pinned/i })
    await expect(bar).toBeVisible()
    await userEvent.click(bar)
    const dialog = await canvas.findByRole("dialog", { name: "Pinned Messages" })
    await expect(dialog).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await expect(canvas.queryByRole("dialog", { name: "Pinned Messages" })).toBeNull()
  },
}

export const DesktopLightExpanded: Story = {
  render: () => <ChannelPinnedFixture initialOpen />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const dialog = canvas.getByRole("dialog", { name: "Pinned Messages" })
    await expect(dialog).toBeVisible()
    await expect(within(dialog).getByText("release-gate-checklist.pdf")).toBeVisible()
    await expect(within(dialog).getByText("Q4 Release Runbook")).toBeVisible()
    await expect(within(dialog).getAllByRole("button", { name: "Jump" }).length).toBe(3)
    await expect(within(dialog).getAllByRole("button", { name: "Unpin message" }).length).toBe(3)
  },
}

export const DesktopDarkExpanded: Story = {
  globals: { theme: "dark" },
  render: () => <ChannelPinnedFixture initialOpen />,
  play: async ({ canvasElement }) => {
    const surface = canvasElement.closest("[data-storybook-product-surface]")
    await expect(surface?.closest("[data-tn-mode='dark']") ?? document.documentElement).toHaveAttribute(
      "data-tn-mode",
      "dark",
    )
    const canvas = within(canvasElement)
    await expect(canvas.getByRole("dialog", { name: "Pinned Messages" })).toBeVisible()
  },
}

export const ReadOnlyViewer: Story = {
  render: () => <ChannelPinnedFixture initialOpen canManagePins={false} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const dialog = canvas.getByRole("dialog", { name: "Pinned Messages" })
    await expect(within(dialog).queryByRole("button", { name: "Unpin message" })).toBeNull()
  },
}

export const EmptyChannelHidden: Story = {
  render: () => <ChannelPinnedFixture pins={[]} initialOpen={false} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByRole("button", { name: /pinned/i })).toBeNull()
    await expect(canvas.queryByRole("dialog", { name: "Pinned Messages" })).toBeNull()
  },
}

export const SinglePin: Story = {
  render: () => <ChannelPinnedFixture pins={[SAMPLE_PINS[0]!]} initialOpen={false} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole("button", { name: /1 pinned/i })).toBeVisible()
  },
}
