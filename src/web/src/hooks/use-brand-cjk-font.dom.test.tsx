import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import type { DashboardContent } from "@alook/shared/dashboard"
import type { DocNode } from "@alook/shared/doc-markdown-ast"
import { BRAND_CJK_FONT_LINK_ID, BRAND_CJK_FONT_STYLESHEET_HREF } from "@/lib/brand-cjk-font"
import { Mac } from "@/components/brand/retro-objects"
import { ServerIcon } from "@/components/community/server-icon"
import { PublicPreviewShell } from "@/components/public-preview/public-preview-shell"
import { AlookDocReader } from "@/components/community/pages/alook-doc-reader"
import { AlookDashboardView } from "@/components/community/pages/alook-dashboard-view"
import { ServerSettingsChannelsView } from "@/components/community/settings/server-settings-channels"
import {
  ConversationPickerBody,
  type ConversationPickerViewData,
} from "@/components/community/messages/conversation-picker-body"
import { useBrandCjkFont } from "./use-brand-cjk-font"

vi.mock("@/components/avatar", () => ({ SeededBackdrop: () => null }))
vi.mock("@/components/remote-image/remote-image", () => ({
  RemoteIdentityImage: ({ src }: { src: string }) => <img src={src} alt="" />,
}))

function clearBrandCjkLink(): void {
  document.getElementById(BRAND_CJK_FONT_LINK_ID)?.remove()
}

function getBrandCjkLink(): HTMLLinkElement | null {
  return document.getElementById(BRAND_CJK_FONT_LINK_ID) as HTMLLinkElement | null
}

const MINIMAL_DASHBOARD: DashboardContent = {
  description: "Summary",
  filters: [],
  datasets: {
    stats: {
      columns: [{ key: "label", label: "Label", type: "text" }],
      rows: [["Q1"]],
    },
  },
  widgets: [{ id: "note-1", type: "text", title: "Note", text: "Hello" }],
}

function makePickerData(groupName: string): ConversationPickerViewData {
  return {
    loading: false,
    quickPickTargets: [],
    servers: [],
    activeServer: undefined,
    dmTargets: [],
    activeChannelGroups: [
      {
        key: "cat-1",
        name: groupName,
        isPrivate: false,
        channels: [],
      },
    ],
    searchResults: [],
    isSearching: false,
  }
}

beforeEach(() => {
  clearBrandCjkLink()
})

afterEach(() => {
  clearBrandCjkLink()
})

describe("unified on-demand CJK brand font loading", () => {
  it("supports array inputs without effect churn and injects the stylesheet once for CJK", () => {
    const appendSpy = vi.spyOn(document.head, "appendChild")
    function Probe({ items }: { items: readonly (string | null | undefined)[] }) {
      useBrandCjkFont(items)
      return null
    }

    const view = render(<Probe items={["Alook", null, "General"]} />)
    expect(getBrandCjkLink()).toBeNull()

    view.rerender(<Probe items={["Alook", undefined, "Announcements"]} />)
    expect(getBrandCjkLink()).toBeNull()
    expect(appendSpy).not.toHaveBeenCalled()

    view.rerender(<Probe items={["Alook", "\u5f00\u53d1\u7ec4"]} />)
    const link = getBrandCjkLink()
    expect(link).not.toBeNull()
    expect(link?.getAttribute("href")).toBe(BRAND_CJK_FONT_STYLESHEET_HREF)
    expect(appendSpy).toHaveBeenCalledTimes(1)

    view.rerender(<Probe items={["Alook", "\u4ea7\u54c1\u7ec4"]} />)
    expect(appendSpy).toHaveBeenCalledTimes(1)
    appendSpy.mockRestore()
  })

  it("loads CJK font in ServerIcon only for fallback initials and skips uploaded icons", () => {
    const uploaded = render(
      <ServerIcon id="srv-1" name={"\u8bbe\u8ba1\u56e2\u961f"} initial={"\u8bbe"} icon="/icons/custom.png" size={40} />,
    )
    expect(getBrandCjkLink()).toBeNull()
    uploaded.unmount()

    const fallback = render(
      <ServerIcon id="srv-2" name={"\u8bbe\u8ba1\u56e2\u961f"} initial={"\u8bbe"} icon={null} size={40} />,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    fallback.unmount()
  })

  it("loads CJK font in PublicPreviewShell only when serverName or badge initial has CJK", () => {
    const latin = render(
      <PublicPreviewShell scene="server" server serverName="Studio">
        <div>Preview</div>
      </PublicPreviewShell>,
    )
    expect(getBrandCjkLink()).toBeNull()
    latin.unmount()

    const cjkName = render(
      <PublicPreviewShell scene="server" server serverName={"\u5de5\u4f5c\u5ba4"}>
        <div>Preview</div>
      </PublicPreviewShell>,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    cjkName.unmount()
    clearBrandCjkLink()

    const cjkBadge = render(
      <PublicPreviewShell
        scene="server"
        serverName="Studio"
        serverBadge={{ initial: "\u5de5", bg: "#facc15", color: "#18181b" }}
      >
        <div>Preview</div>
      </PublicPreviewShell>,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    cjkBadge.unmount()
  })

  it("loads CJK font in AlookDashboardView without ServerIcon for CJK titles only", () => {
    const latin = render(<AlookDashboardView title="Weekly Pulse" content={MINIMAL_DASHBOARD} />)
    expect(getBrandCjkLink()).toBeNull()
    latin.unmount()

    const cjk = render(<AlookDashboardView title={"Q4 \u8425\u6536\u590d\u76d8"} content={MINIMAL_DASHBOARD} />)
    expect(getBrandCjkLink()).not.toBeNull()
    cjk.unmount()
  })

  it("loads CJK font in ServerSettingsChannelsView without ServerIcon for CJK categories only", () => {
    const latin = render(
      <ServerSettingsChannelsView
        channels={[
          {
            id: "ch-1",
            name: "general",
            type: "text",
            category: { id: "cat-1", name: "Engineering", private: false },
            creator: null,
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ]}
      />,
    )
    expect(getBrandCjkLink()).toBeNull()
    latin.unmount()

    const cjk = render(
      <ServerSettingsChannelsView
        channels={[
          {
            id: "ch-2",
            name: "general",
            type: "text",
            category: { id: "cat-2", name: "\u5f00\u53d1\u9891\u9053", private: false },
            creator: null,
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ]}
      />,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    cjk.unmount()
  })

  it("loads CJK font in ConversationPickerBody without ServerIcon for CJK category headers only", () => {
    const baseProps = {
      open: true,
      query: "",
      onQueryChange: vi.fn(),
      activeScope: "srv-1",
      onActiveScopeChange: vi.fn(),
      isSelected: () => false,
      onSelect: vi.fn(),
      slotPrefix: "forward" as const,
      searchTestId: "picker-search",
      searchPlaceholder: "Search",
      searchAriaLabel: "Search",
      targetTestId: (id: string) => `target-${id}`,
      quickPickTestId: (id: string) => `quick-${id}`,
      railDmsTestId: "rail-dms",
      railServerTestId: (id: string) => `rail-server-${id}`,
      emptySearchText: "No results",
      emptyDmsText: "No DMs",
      emptyChannelsText: "No channels",
    }

    const latin = render(
      <ConversationPickerBody {...baseProps} picker={makePickerData("General")} />,
    )
    expect(getBrandCjkLink()).toBeNull()
    latin.unmount()

    const cjk = render(
      <ConversationPickerBody {...baseProps} picker={makePickerData("\u4ea7\u54c1\u8ba8\u8bba")} />,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    cjk.unmount()
  })

  it("loads CJK font in AlookDocReader only when a code block language contains CJK", () => {
    const makeDoc = (language: string): DocNode => ({
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language },
          content: [{ type: "text", text: "const x = 1" }],
        },
      ],
    })

    const latin = render(
      <AlookDocReader title="Doc" markdown="" parsedDoc={makeDoc("ts")} fullscreen={false} />,
    )
    expect(getBrandCjkLink()).toBeNull()
    latin.unmount()

    const cjk = render(
      <AlookDocReader title="Doc" markdown="" parsedDoc={makeDoc("\u4f2a\u4ee3\u7801")} fullscreen={false} />,
    )
    expect(getBrandCjkLink()).not.toBeNull()
    cjk.unmount()
  })

  it("defaults Mac retro illustration labelFont to var(--font-brand)", () => {
    const view = render(<Mac />)
    const text = view.container.querySelector("text")
    expect(text?.textContent).toBe("hello")
    expect(text?.getAttribute("font-family")).toBe("var(--font-brand)")
    view.unmount()
  })
})
