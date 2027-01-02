import { createRef, forwardRef } from "react"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { EditorContent } from "@tiptap/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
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
import { communityKeys } from "@/lib/query-keys"
import {
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
} from "@/lib/service-worker/auto-reload-guard"
import { ChannelRefList } from "./composer-suggestion-popups"
import { ComposerView } from "./composer-view"
import type { ComposerHandle, ComposerProps } from "./composer-types"
import { useComposerController } from "./use-composer-controller"
import { useComposerSuggestions } from "./use-composer-suggestions"
import {
  rankSlashSkillItems,
  useComposerSkillPicker,
} from "@/hooks/community/use-composer-skill-picker"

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

const ControllerHarness = forwardRef<
  ComposerHandle,
  ComposerProps & { onView?: (view: ReturnType<typeof useComposerController>) => void }
>(function ControllerHarness({ onView, ...props }, ref) {
  const view = useComposerController(props, ref)
  onView?.(view)
  return (
    <div data-testid="controller-harness">
      <EditorContent editor={view.editor} />
      <button
        type="button"
        data-testid="pick-first-skill"
        onClick={() => view.onSelectSlashSkill?.({ id: SKILLS[0]!.id, title: SKILLS[0]!.title })}
      >
        pick
      </button>
      <button
        type="button"
        data-testid="clear-pending-skill"
        onClick={() => view.onRemovePendingPage?.()}
      >
        clear
      </button>
      <span data-testid="send-disabled">{String(view.sendDisabled)}</span>
    </div>
  )
})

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

  it("opens Channels immediately at 0ms, merges Alook Skills when resolved, and stays clean at 0 skills", () => {
    const channelState: ChannelRefPopupState = {
      items: [
        { id: "ch_1", name: "general", serverId: "sv_1", serverName: "Studio", serverDiscriminator: "4012" },
      ],
      selectedIndex: 0,
      command: vi.fn(),
      getRect: makeRect,
    }
    const onSelectSkill = vi.fn()

    const { rerender } = render(
      <ChannelRefList state={channelState} presentation={{ status: "ready" }} skills={[]} />,
    )
    const popup = document.querySelector('[data-slot="composer-suggestion-popup"]') as HTMLElement
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain("general")
    expect(popup.textContent).not.toContain("Alook Skills")
    expect(popup.textContent).not.toContain("Channels")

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

  it("lazy-arms skill fetch, scopes cache by accountId, disables window-focus refetch, and emits WAE", async () => {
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

    expect(listSpy).not.toHaveBeenCalled()
    act(() => { result.current.armSkillFetch() })
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1))
    expect(result.current.slashSkills).toEqual([])

    // Verify account-scoped query key and refetchOnWindowFocus: false
    const query = queryClient.getQueryCache().find({
      queryKey: communityKeys.ownedSkillPages("anon"),
    })
    expect(query).toBeDefined()
    expect(communityKeys.ownedSkillPages("acct_a")).not.toEqual(communityKeys.ownedSkillPages("acct_b"))
    expect((query?.options as { refetchOnWindowFocus?: boolean } | undefined)?.refetchOnWindowFocus).toBe(false)

    await act(async () => { resolveFetch(SKILLS) })
    await waitFor(() => expect(result.current.slashSkills).toHaveLength(3))

    act(() => { result.current.selectSlashSkill(result.current.slashSkills[0]!) })
    expect(onClearSlashQuery).toHaveBeenCalledTimes(1)
    expect(result.current.pendingPage?.id).toBe("sk_1")

    act(() => { result.current.selectSlashSkill(result.current.slashSkills[1]!) })
    expect(result.current.pendingPage?.id).toBe("sk_2")

    rerender({ enabled: true, scope: "ch_2", query: "" })
    expect(result.current.pendingPage).toBeNull()

    rerender({ enabled: false, scope: "ch_2", query: "" })
    expect(result.current.slashSkills).toEqual([])

    await act(async () => { flushAnalyticsEvents() })
    const events = await readBeaconEvents(sendBeacon)
    const attachEvents = events.filter((e) => e.name === "composer.skill_attach")
    expect(attachEvents).toHaveLength(2)
    for (const ev of attachEvents) expect(parseAnalyticsEvent(ev)).not.toBeNull()
  })

  it("renders monochrome PendingSkillChip in ComposerView and threads page into optimistic preview", () => {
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

  it("keeps selectedIndex across Skills->Channels onUpdate and selects skill on Enter with 0 channels", async () => {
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
        onChannelRefIntent: vi.fn(),
        enableSlashSkills: true,
      }),
      { wrapper },
    )

    const pluginKey = result.current.channelRefExtension.options.suggestion.pluginKey as {
      getState?: (state: unknown) => unknown
    }
    vi.spyOn(pluginKey, "getState").mockReturnValue({ active: true, range: { from: 1, to: 4 } })

    const onSelectLeading = vi.fn()
    const channelCommand = vi.fn()
    const singleChannel = {
      id: "ch_1", name: "general", serverId: "sv_1", serverName: "Studio", serverDiscriminator: "4012",
    }
    const popupRef: { current: ChannelRefPopupState } = {
      current: {
        items: [singleChannel],
        selectedIndex: 0,
        command: channelCommand,
        getRect: makeRect,
      },
    }
    const setPopup = vi.fn((next: ChannelRefPopupState | ((c: ChannelRefPopupState) => ChannelRefPopupState)) => {
      popupRef.current = typeof next === "function" ? next(popupRef.current) : next
    })
    const bridge = createSuggestionBridge({
      editorRef,
      eligible: () => true,
      popupRef,
      setPopup,
      emptyState: EMPTY_CHANNEL_REF_STATE,
      mapSelectedItem: toChannelRefCommandProps,
      invokeCommand: (raw, val) => raw(val),
      leadingItems: {
        getItems: () => [SKILLS[0]!],
        onSelect: onSelectLeading,
      },
    })
    const renderer = bridge()

    // ArrowDown moves from skill index 0 to channel index 1; onUpdate must NOT snap back to 0!
    renderer.onKeyDown({
      event: new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }),
      view: fakeEditor.view,
    })
    expect(popupRef.current.selectedIndex).toBe(1)
    renderer.onUpdate({
      editor: fakeEditor,
      items: [singleChannel],
      query: "",
      command: channelCommand,
      clientRect: makeRect,
    })
    expect(popupRef.current.selectedIndex).toBe(1)

    // With 0 channels and 1 leading skill, Enter selects the leading skill cleanly
    popupRef.current = { items: [], selectedIndex: 0, command: channelCommand, getRect: makeRect }
    const enterSkillOnly = new KeyboardEvent("keydown", { key: "Enter", cancelable: true })
    expect(renderer.onKeyDown({ event: enterSkillOnly, view: fakeEditor.view })).toBe(true)
    expect(onSelectLeading).toHaveBeenCalledWith(SKILLS[0])

    act(() => { result.current.selectSlashSkill(SKILLS[0]!) })
    expect(deleteRange).toHaveBeenCalledWith({ from: 1, to: 4 })
    expect(result.current.pendingPage?.id).toBe("sk_1")
  })

  it("integrates pendingPage with dirty state, auto-reload blocker, restoreDraft, and skill-only Enter", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    const listSpy = vi.spyOn(bundleApi, "listOwnedSkillPages").mockResolvedValue(SKILLS)
    const onDirty = vi.fn()
    const onAcceptSend = vi.fn(() => true)
    const ref = createRef<ComposerHandle>()
    const latestViewRef: { current: ReturnType<typeof useComposerController> | null } = { current: null }

    try {
      renderCommunity(
        <ControllerHarness
          ref={ref}
          channel="general"
          context="channel"
          members={[]}
          channelRefCandidates={[]}
          sendContract="accepted"
          onAcceptSend={onAcceptSend}
          onDirty={onDirty}
          enableSlashSkills={true}
          onView={(v) => { latestViewRef.current = v }}
        />,
      )

      await waitFor(() => expect(latestViewRef.current?.editor).toBeTruthy())
      expect(ref.current?.isEmpty()).toBe(true)
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      // Attaching pending skill marks dirty, blocks auto-reload, enables send, and blocks restoreDraft
      fireEvent.click(screen.getByTestId("pick-first-skill"))
      await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(true))
      expect(ref.current?.isEmpty()).toBe(false)
      expect(screen.getByTestId("send-disabled").textContent).toBe("false")
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      expect(ref.current?.restoreDraft("should not overwrite")).toBe(false)

      // Clearing pending skill restores clean state
      fireEvent.click(screen.getByTestId("clear-pending-skill"))
      await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false))
      expect(ref.current?.isEmpty()).toBe(true)
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      // Real `/` typing with 0 channels arms skill fetch; Enter selects skill instead of sending "/release"
      const editor = latestViewRef.current!.editor!
      act(() => {
        editor.view.dom.focus()
        editor.commands.focus()
        editor.commands.insertContent("/release")
      })
      await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(latestViewRef.current?.slashSkills?.length ?? 0).toBeGreaterThan(0))

      const enterEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      act(() => {
        editor.view.dom.dispatchEvent(enterEvent)
      })
      expect(onAcceptSend).not.toHaveBeenCalled()
      await waitFor(() => expect(latestViewRef.current?.pendingPage?.id).toBe("sk_1"))
    } finally {
      unregisterProbe()
    }
  })

  it("keeps slash skills opt-in: enabled on Channel & DM hosts, disabled by default on Inbox & Task hosts", () => {
    const listSpy = vi.spyOn(bundleApi, "listOwnedSkillPages").mockResolvedValue(SKILLS)
    const ref = createRef<ComposerHandle>()
    const latestViewRef: { current: ReturnType<typeof useComposerController> | null } = { current: null }
    renderCommunity(
      <ControllerHarness
        ref={ref}
        channel="inbox-reply"
        context="channel"
        members={[]}
        channelRefCandidates={[]}
        sendContract="accepted"
        onAcceptSend={vi.fn(() => true)}
        onView={(v) => { latestViewRef.current = v }}
      />,
    )
    expect(latestViewRef.current?.slashSkills).toEqual([])
    expect(listSpy).not.toHaveBeenCalled()

    // Explicit host opt-in audit across all <Composer> hosts
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
    const channelHost = readFileSync(resolve(root, "channels/channel-message-surface.tsx"), "utf8")
    const dmHost = readFileSync(resolve(root, "channels/dm/dm-view.tsx"), "utf8")
    const inboxHost = readFileSync(resolve(root, "shell/inbox/inbox-reply-composer.tsx"), "utf8")
    const taskHost = readFileSync(resolve(root, "tasks/task-detail-view.tsx"), "utf8")
    const forumHost = readFileSync(resolve(root, "channels/forum/create-forum-thread.tsx"), "utf8")
    expect(channelHost).toContain("enableSlashSkills")
    expect(dmHost).toContain("enableSlashSkills")
    expect(inboxHost).not.toContain("enableSlashSkills")
    expect(taskHost).not.toContain("enableSlashSkills")
    expect(forumHost).not.toContain("enableSlashSkills")
  })
})
