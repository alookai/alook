import { createRef } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import {
  EMPTY_CHANNEL_REF_STATE,
  toChannelRefCommandProps,
  type ChannelRefPopupState,
} from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { createSuggestionBridge } from "@/lib/community/messages/suggestion-bridge"
import * as bundleApi from "@/lib/community/media/page-bundle-api"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { ChannelRefList } from "./composer-suggestion-popups"
import { ComposerView } from "./composer-view"
import { useComposerSuggestions } from "./use-composer-suggestions"
import { rankSlashSkillItems, useComposerSkillPicker } from "@/hooks/community/use-composer-skill-picker"

const SKILLS: bundleApi.SkillPageListItem[] = [
  { id: "sk_1", type: "skill", title: "Release Notes Helper", excerpt: "Drafts weekly changelogs from PRs." },
  { id: "sk_2", type: "skill", title: "Deploy Sanity Check", excerpt: "Checks migrations and release readiness." },
  { id: "sk_3", type: "skill", title: "Bug Triage Playbook", excerpt: "Reproduces and labels incoming issues." },
]

function makeRect(): DOMRect {
  return {
    top: 400, bottom: 420, left: 40, right: 60, width: 20, height: 20, x: 40, y: 400,
    toJSON() {},
  }
}

function stubSendBeacon() {
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
  return sendBeacon
}

async function readBeaconEvents(sendBeacon: ReturnType<typeof stubSendBeacon>) {
  const batches = await Promise.all(
    sendBeacon.mock.calls.map((c) =>
      (c[1] as Blob).text().then((t) => JSON.parse(t) as { events: Array<Record<string, unknown>> }),
    ),
  )
  return batches.flatMap((b) => b.events)
}

afterEach(() => {
  resetAnalyticsFoundationForTests()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("Surface 3 & 4: Unified / Alook Skills Picker + Pending Skill Chip", () => {
  it("ranks prefix matches before title substring and excerpt matches, and returns empty on slash query", () => {
    expect(rankSlashSkillItems(SKILLS, "").map((s) => s.id)).toEqual(["sk_1", "sk_2", "sk_3"])
    expect(rankSlashSkillItems(SKILLS, "release").map((s) => s.id)).toEqual(["sk_1", "sk_2"])
    expect(rankSlashSkillItems(SKILLS, "migrations").map((s) => s.id)).toEqual(["sk_2"])
    expect(rankSlashSkillItems(SKILLS, "server/chan")).toEqual([])
  })

  it("opens Channels immediately at 0ms, merges Alook Skills when resolved, and stays regression-free at 0 skills", () => {
    const channelState: ChannelRefPopupState = {
      items: [
        { id: "ch_1", name: "general", serverId: "sv_1", serverName: "Studio", serverDiscriminator: "4012" },
      ],
      selectedIndex: 0,
      command: vi.fn(),
      getRect: makeRect,
    }
    const onSelectSkill = vi.fn()

    // 0 skills -> zero group headings (100% regression-free)
    const { rerender } = render(
      <ChannelRefList state={channelState} presentation={{ status: "ready" }} skills={[]} />,
    )
    const popup = document.querySelector('[data-slot="composer-suggestion-popup"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain("general")
    expect(popup.textContent).not.toContain("Alook Skills")
    expect(popup.textContent).not.toContain("Channels")

    // Skills resolve asynchronously -> merge above Channels with ZERO divider lines
    rerender(
      <ChannelRefList
        state={channelState}
        presentation={{ status: "ready" }}
        skills={SKILLS.slice(0, 2)}
        onSelectSkill={onSelectSkill}
      />,
    )
    expect(popup.textContent).toContain("Alook Skills")
    expect(popup.textContent).toContain("Channels")
    expect(popup.querySelector("hr")).toBeNull()
    expect(popup.querySelector('[data-slot="separator"]')).toBeNull()

    const firstSkillBtn = popup.querySelector('[data-slot="composer-skill-option"]') as HTMLButtonElement
    expect(firstSkillBtn.getAttribute("aria-selected")).toBe("true")
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    firstSkillBtn.dispatchEvent(mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)
    fireEvent.click(firstSkillBtn)
    expect(onSelectSkill).toHaveBeenCalledWith(expect.objectContaining({ id: "sk_1" }))
  })

  it("lazy-arms skill fetch on / intent, replaces pending skill on 2nd pick, emits WAE, and skips when disabled", async () => {
    const sendBeacon = stubSendBeacon()
    let resolveFetch!: (items: bundleApi.SkillPageListItem[]) => void
    const listSpy = vi.spyOn(bundleApi, "listOwnedSkillPages")
      .mockImplementation(() => new Promise((resolve) => { resolveFetch = resolve }))
    const onClearSlashQuery = vi.fn()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result, rerender } = renderHook(
      ({ enabled, scope, query }: { enabled: boolean; scope: string; query: string }) =>
        useComposerSkillPicker({ enabled, scope, query, onClearSlashQuery }),
      { initialProps: { enabled: true, scope: "ch_1", query: "" }, wrapper },
    )

    // Never fetches until armed by / intent
    expect(listSpy).not.toHaveBeenCalled()
    act(() => { result.current.armSkillFetch() })
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1))
    expect(result.current.slashSkills).toEqual([])

    await act(async () => { resolveFetch(SKILLS) })
    await waitFor(() => expect(result.current.slashSkills).toHaveLength(3))

    // Selecting skill clears /query, mounts pendingPage, emits WAE, and 2nd pick replaces
    act(() => { result.current.selectSlashSkill(result.current.slashSkills[0]!) })
    expect(onClearSlashQuery).toHaveBeenCalledTimes(1)
    expect(result.current.pendingPage?.id).toBe("sk_1")

    act(() => { result.current.selectSlashSkill(result.current.slashSkills[1]!) })
    expect(result.current.pendingPage?.id).toBe("sk_2")

    // Scope change resets pendingPage
    rerender({ enabled: true, scope: "ch_2", query: "" })
    expect(result.current.pendingPage).toBeNull()

    // Disabled (forumThreadBody) returns empty skills
    rerender({ enabled: false, scope: "ch_2", query: "" })
    expect(result.current.slashSkills).toEqual([])

    await act(async () => { flushAnalyticsEvents() })
    const events = await readBeaconEvents(sendBeacon)
    const attachEvents = events.filter((e) => e.name === "composer.skill_attach")
    expect(attachEvents).toHaveLength(2)
    for (const ev of attachEvents) expect(parseAnalyticsEvent(ev)).not.toBeNull()
  })

  it("renders monochrome PendingSkillChip in ComposerView and threads page through send & optimistic preview", () => {
    const page: AlookPageEmbed = {
      kind: "alook_page",
      id: "sk_1",
      type: "skill",
      title: "Release Notes Helper",
    }
    const onRemovePendingPage = vi.fn()
    render(
      <ComposerView
        isForumThreadBody={false}
        dragging={false}
        onDragEnter={vi.fn()}
        onDragLeave={vi.fn()}
        onDragOver={vi.fn()}
        onDrop={vi.fn()}
        mentionPopup={EMPTY_MENTION_STATE}
        mentionPresentation={{ status: "ready" }}
        channelRefPopup={EMPTY_CHANNEL_REF_STATE}
        pendingPage={page}
        onRemovePendingPage={onRemovePendingPage}
        pendingFiles={[]}
        removePendingFile={vi.fn()}
        fileInputRef={createRef<HTMLInputElement>()}
        onFileSelect={vi.fn()}
        editor={null}
        hideAttach={false}
        showSend={true}
        sendDisabled={false}
        onSend={vi.fn()}
        onUploadFile={vi.fn()}
      />,
    )

    const chip = document.querySelector('[data-slot="composer-pending-skill-chip"]') as HTMLElement
    expect(chip).not.toBeNull()
    expect(chip.textContent).toContain("Release Notes Helper")
    expect(chip.textContent).toContain("Skill")
    fireEvent.click(screen.getByRole("button", { name: /remove skill/i }))
    expect(onRemovePendingPage).toHaveBeenCalledTimes(1)

    // Optimistic preview plumbing with empty text + attached skill page
    const acceptSpy = vi.fn(() => true)
    const runtime = {
      messageStream: { actions: { accept: acceptSpy } },
    } as unknown as Parameters<typeof acceptMessageIntent>[0]
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "sv_1" }
    const nonce = acceptMessageIntent(runtime, scope, {
      content: "",
      author: { id: "u_1", name: "Gus", avatar: "G" },
      nonce: "nonce_2",
      page,
    })
    expect(nonce).toBe("nonce_2")
    expect(acceptSpy).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        message: expect.objectContaining({ pages: [page] }),
      }),
    )
  })

  it("wires enableSlashSkills through useComposerSuggestions and selects leading skills on Enter", async () => {
    vi.spyOn(bundleApi, "listOwnedSkillPages").mockResolvedValue(SKILLS)
    const deleteRange = vi.fn(() => ({ run: vi.fn() }))
    const focus = vi.fn(() => ({ deleteRange }))
    const dispatch = vi.fn()
    const fakeEditor = {
      isFocused: true,
      isDestroyed: false,
      chain: () => ({ focus }),
      on: vi.fn(),
      off: vi.fn(),
      view: {
        dom: document.createElement("div"),
        state: { tr: { setMeta: vi.fn().mockReturnThis() } },
        dispatch,
        hasFocus: () => true,
        composing: false,
      },
    } as unknown as import("@tiptap/react").Editor
    const editorRef = { current: fakeEditor }
    const onChannelRefIntent = vi.fn()
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () => useComposerSuggestions({
        editorRef,
        canSuggest: () => true,
        scope: "ch_slash",
        context: "channel",
        members: [],
        channelRefCandidates: [
          { id: "ch_1", name: "general", serverId: "sv_1", serverName: "Studio", serverDiscriminator: "4012" },
        ],
        onChannelRefIntent,
        enableSlashSkills: true,
      }),
      { wrapper },
    )

    // Arm slash skill fetch via channelRefExtension plugin intent
    const pluginKey = result.current.channelRefExtension.options.suggestion.pluginKey as {
      getState?: (state: unknown) => unknown
    }
    vi.spyOn(pluginKey, "getState").mockReturnValue({ active: true, range: { from: 1, to: 4 } })

    const onSelectLeading = vi.fn()
    const popupRef: { current: ChannelRefPopupState } = {
      current: {
        items: [{ id: "ch_1", name: "general", serverId: "sv_1", serverName: "Studio", serverDiscriminator: "4012" }],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: makeRect,
      },
    }
    const bridge = createSuggestionBridge({
      editorRef,
      eligible: () => true,
      popupRef,
      setPopup: vi.fn(),
      emptyState: EMPTY_CHANNEL_REF_STATE,
      mapSelectedItem: toChannelRefCommandProps,
      invokeCommand: (raw, val) => raw(val),
      leadingItems: {
        getItems: () => [SKILLS[0]!],
        onSelect: onSelectLeading,
      },
    })
    const renderer = bridge()
    const keyEvent = new KeyboardEvent("keydown", { key: "Enter", cancelable: true })
    expect(renderer.onKeyDown({ event: keyEvent, view: fakeEditor.view })).toBe(true)
    expect(onSelectLeading).toHaveBeenCalledWith(SKILLS[0])

    // Triggering selectSlashSkill deletes range and exits active suggestion
    act(() => { result.current.selectSlashSkill(SKILLS[0]!) })
    expect(deleteRange).toHaveBeenCalledWith({ from: 1, to: 4 })
    expect(result.current.pendingPage?.id).toBe("sk_1")
  })
})
