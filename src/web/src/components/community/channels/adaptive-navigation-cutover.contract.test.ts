import contractText0 from "../../../app/c/page.tsx?raw"
import contractText1 from "../messages/message-context-sheet.tsx?raw"
import contractText2 from "../shell/community-module-route.tsx?raw"
import contractText3 from "../shell/community-route-frame.tsx?raw"
import contractText4 from "../shell/server-sidebar-slot.tsx?raw"
import contractText5 from "./sidebar/channel-sidebar.tsx?raw"
import contractText5b from "./sidebar/forum-sidebar-thread-row.tsx?raw"
import contractText6 from "./dm/dm-view.tsx?raw"
import contractText7 from "./server-conversation-route.tsx?raw"
import contractText8 from "./thread-channel-surface.tsx?raw"
import { existsSync } from "node:fs"
import { describe, expect, it } from "vitest"

const contractSources: Record<string, string> = {
  "../../../app/c/page.tsx": contractText0,
  "../messages/message-context-sheet.tsx": contractText1,
  "../shell/community-module-route.tsx": contractText2,
  "../shell/community-route-frame.tsx": contractText3,
  "../shell/server-sidebar-slot.tsx": contractText4,
  "./channel-sidebar.tsx": contractText5,
  "./sidebar/forum-sidebar-thread-row.tsx": contractText5b,
  "./dm-view.tsx": contractText6,
  "./server-conversation-route.tsx": contractText7,
  "./thread-channel-surface.tsx": contractText8,
}
const readSource = (path: string) => {
  if (!(path in contractSources)) throw new Error("unregistered contract source: " + path)
  return contractSources[path]
}

describe("adaptive navigation cutover contracts", () => {
  it("uses the one flat route builder while preserving parent-aware sidebar callbacks", () => {
    const contextSheet = readSource("../messages/message-context-sheet.tsx")
    const layout = readSource("../shell/server-sidebar-slot.tsx")
    const sidebar = readSource("./channel-sidebar.tsx")
    const sidebarThreadRow = readSource("./sidebar/forum-sidebar-thread-row.tsx")

    expect(contextSheet).toContain(
      "push(channelHref(serverId, threadId))",
    )
    expect(contextSheet).not.toContain(
      "child" + "ChannelHref",
    )
    expect(layout).toContain("channelHref(serverId, id)")
    expect(sidebar).toContain("<ForumSidebarThreadRow")
    expect(sidebarThreadRow).toContain("onSelectForumThread?.(parentId, thread.id)")
  })

  it("shares one channel subtree consumer across the layout and shell and removes the nested leaf", () => {
    const layout = readSource("../shell/community-route-frame.tsx")
    const flatPage = readSource("../../../app/c/page.tsx")
    const catchAllPage = new URL(
      "../../../app/c/[...path]/page.tsx",
      import.meta.url,
    )
    const nestedPage = new URL(
      "../../../app/c/channels/[serverId]/[channelId]/[childChannelId]/page.tsx",
      import.meta.url,
    )

    const consumer = readSource("./server-conversation-route.tsx")
    const shell = readSource("../shell/community-module-route.tsx")
    expect(layout).toContain("useCommunityApplicationHref()")
    expect(shell).toContain("<ServerConversationRoute")
    expect(consumer).toContain("key={viewer.id}")
    expect(layout).not.toContain("parentChannelId={routeParent" + "ChannelId}")
    expect(flatPage).toContain("return null")
    expect(flatPage).not.toContain("<ChannelRoute")
    expect(existsSync(catchAllPage)).toBe(false)
    expect(existsSync(nestedPage)).toBe(false)
  })

  it("autofocuses DM and thread composers only after desktop is known", () => {
    const dmPage = readSource("./dm-view.tsx")
    const threadSurface = readSource("./thread-channel-surface.tsx")

    expect(dmPage).toContain('autoFocus={bp === "desktop" && !embedded}')
    expect(threadSurface).toContain('autoFocus={breakpoint === "desktop"}')
  })
})
