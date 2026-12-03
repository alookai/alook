import { beforeAll, describe, expect, it, vi } from "vitest"
import { render, fireEvent } from "@testing-library/react"
import { GroupDmAvatar } from "../group-dm-avatar"
import { DmSidebar } from "./dm-sidebar"
import { ChannelHeader } from "./channel-header"
import { ChannelPill } from "../messages/inline-marks"
import { tid } from "@/lib/community/testids"
import type { DM, GroupDmMemberPreview } from "@/lib/community/models/people"

beforeAll(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  }
})

const previews: GroupDmMemberPreview[] = [
  { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0, kind: "human" },
  { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0, kind: "human" },
  { id: "u3", name: "Alli", avatar: "L", avatarVersion: 0, kind: "bot" },
]

describe("Group DM UI primitives", () => {
  it("renders a 2x2 collage avatar for multi-member groups and fallback icon for empty", () => {
    const { container, rerender } = render(<GroupDmAvatar members={previews} size={32} />)
    const collage = container.querySelector('[data-slot="group-dm-avatar"]')
    expect(collage).not.toBeNull()
    expect(collage?.querySelectorAll('[data-slot="avatar"]').length).toBe(3)

    rerender(<GroupDmAvatar members={[]} size={32} />)
    expect(container.querySelector('[data-slot="group-dm-avatar"] svg')).not.toBeNull()
  })

  it("renders group rows with collage avatar, member count badge, and create button in DmSidebar", () => {
    const onCreateGroupDm = vi.fn()
    const dms: DM[] = [
      {
        id: "k7m3p9x2",
        userId: "",
        kind: "group_dm",
        name: "Launch Crew",
        discriminator: "",
        avatar: "L",
        avatarVersion: 0,
        creatorId: "u1",
        memberCount: 3,
        memberPreviews: previews,
        status: "offline",
        preview: "Ready to test",
        unread: true,
        lastUnreadSeq: 4,
      },
    ]
    const view = render(
      <DmSidebar
        dms={dms}
        activeDm={null}
        onPickDm={vi.fn()}
        onCreateGroupDm={onCreateGroupDm}
        onShowFriends={vi.fn()}
      />,
    )
    const createButton = view.getByTestId(tid.groupDmCreateOpen)
    fireEvent.click(createButton)
    expect(onCreateGroupDm).toHaveBeenCalledTimes(1)
    const row = view.getByTestId(tid.dmRow("k7m3p9x2"))
    expect(row).toHaveTextContent("Launch Crew")
    expect(row).toHaveTextContent("3")
    expect(row.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()
  })

  it("reuses ChannelHeader for group chats with collage icon, count badge, and freeform rename", () => {
    const onRename = vi.fn()
    const view = render(
      <ChannelHeader
        channel="Launch Crew"
        leadingIcon={<GroupDmAvatar members={previews} size={24} />}
        badge={<span data-testid={tid.groupDmHeaderCount}>3 / 32</span>}
        rightPanel={null}
        onToggle={vi.fn()}
        tools={{ threads: false, pinned: false, members: true }}
        allowFreeformRename
        renameTitle="Rename Group"
        onRename={onRename}
        onLeave={vi.fn()}
        onDissolve={vi.fn()}
        noServerDefaultNotif
      />,
    )
    expect(view.getByTestId(tid.groupDmHeaderTitle)).toHaveTextContent("Launch Crew")
    expect(view.getByTestId(tid.groupDmHeaderCount)).toHaveTextContent("3 / 32")
    expect(view.getByTestId(tid.groupDmHeaderRename)).toBeInTheDocument()
  })

  it("renders a group icon in ChannelPill for /.group/<id> refs", () => {
    const { container } = render(<ChannelPill state="ready" icon="group">Launch Crew</ChannelPill>)
    expect(container.querySelector('[data-pill-icon="group"]')).not.toBeNull()
    expect(container).toHaveTextContent("Launch Crew")
  })
})
