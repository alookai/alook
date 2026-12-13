import React, { createElement, type PropsWithChildren, type ReactElement } from "react"
import { act, fireEvent, render as rtlRawRender, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AttachmentCard } from "./attachment-card"
import type { FileAttachment } from "@/lib/community/models/message"
import { SESSION_ACCOUNT_HEADER } from "@/lib/session-account"

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => true,
}))

const rtlContainer = document.createElement("div")
function render(element: ReactElement) {
  return rtlRender(element, { container: rtlContainer, baseElement: rtlContainer })
}

function attachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
  return {
    kind: "file",
    name: "notes.md",
    url: "/attachments/a1",
    contentType: "text/markdown",
    sizeBytes: 128,
    size: "128 B",
    ...overrides,
  }
}

describe("AttachmentCard", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("opens previewable text through the shared preview handler", () => {
    const onPreview = vi.fn()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: attachment(),
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "text")
    expect(button).toHaveAttribute("aria-label", "Preview notes.md, 128 B")
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(attachment())
  })

  it("downloads unsupported files through the shared owner and preserves the original filename", async () => {
    const onPreview = vi.fn()
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("bytes")))
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:file"), revokeObjectURL: vi.fn() })
    const archive = attachment({ name: "report-€.zip", contentType: "application/zip" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: archive,
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "archive")
    expect(button).toHaveAttribute("aria-label", "Download report-€.zip, 128 B")
    await act(async () => {
      fireEvent.click(button)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitFor(() => expect(renderer!.getByRole("status")).toHaveTextContent("Download started"), { container: rtlContainer })
    expect(fetch).toHaveBeenCalledWith("/attachments/a1", {
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    })
    expect(anchorClick).toHaveBeenCalledOnce()
    expect(anchorClick.mock.contexts[0]).toMatchObject({ href: "blob:file", download: "report-€.zip" })
    expect(onPreview).not.toHaveBeenCalled()
    expect(renderer!.getByRole("status")).toHaveTextContent("Download started")
  })

  it("opens a PDF through the shared preview handler", () => {
    const onPreview = vi.fn()
    const pdf = attachment({ name: "report-€.pdf", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: pdf,
        onPreview,
      }))
    })

    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "pdf")
    expect(button).toHaveAttribute("aria-label", "Preview report-€.pdf, 128 B")
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(pdf)
  })

  it.each([
    ["source.ts", "application/octet-stream", "code"],
    ["unsafe.svg", "image/svg+xml", "code"],
  ])("opens %s through the source preview instead of download", (name, contentType, category) => {
    const onPreview = vi.fn()
    const source = attachment({ name, contentType })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: source,
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", category)
    expect(button).toHaveAttribute("aria-label", `Preview ${name}, 128 B`)
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(source)
  })

  it.each([
    ["voice.mp3", "audio/mpeg", "audio"],
    ["clip.webm", "application/octet-stream", "video"],
  ])("delegates %s to the shared %s media block", (name, contentType, mediaKind) => {
    const file = attachment({ name, contentType })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: file,
      }))
    })

    expect(renderer!.getByTestId(`community-media-block-${name}`))
      .toHaveAttribute("data-media-kind", mediaKind)
    expect(renderer!.queryAllByTestId(`community-attachment-card-${name}`)).toHaveLength(0)
  })

  it("does not let a media-looking filename override a specific non-media MIME", () => {
    const pdf = attachment({ name: "document.mp4", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: pdf,
      }))
    })

    expect(renderer!.getByTestId("community-attachment-card-document.mp4"))
      .toHaveAttribute("data-attachment-category", "pdf")
    expect(renderer!.queryAllByTestId("community-media-block-document.mp4")).toHaveLength(0)
  })

  it("shares one in-flight state and operation across two rendered surfaces", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:file"), revokeObjectURL: vi.fn() })
    const pdf = attachment({ name: "report.pdf", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(React.Fragment, null,
        React.createElement(AttachmentCard, { attachment: pdf }),
        React.createElement(AttachmentCard, { attachment: pdf }),
      ))
    })

    const buttons = renderer!.getAllByRole("button")
    act(() => {
      fireEvent.click(buttons[0]!)
      fireEvent.click(buttons[1]!)
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Downloading…", "Downloading…"])
    expect(renderer!.getAllByRole("button").every((button) => !(button as HTMLButtonElement).disabled))
      .toBe(true)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledOnce()

    await act(async () => {
      streamController.enqueue(new TextEncoder().encode("complete"))
      streamController.close()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitFor(() => expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Download started", "Download started"]), { container: rtlContainer })
    expect(anchorClick).toHaveBeenCalledOnce()
    expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Download started", "Download started"])
  })

  it("omits the Filtered badge on unfiltered attachments and renders owner single/multi-filter tooltips without nesting buttons", async () => {
    vi.useFakeTimers()
    resetHoverTooltipWarmupForTests()
    try {
      const { client, registry } = await createCommunityQueryOwner("owner-1")
      await writeCommunityProfilePatches([
        {
          id: "bot-moose",
          identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
          avatar: { avatar: null, avatarVersion: 0 },
        },
      ], registry)
      const navigatePath = vi.fn()
      registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(CommunityTestProvider, { client, registry, retainOwner: true }, children)

      const onPreview = vi.fn()

      // Unfiltered attachment has no Filtered badge.
      const cleanView = rtlRawRender(
        createElement(AttachmentCard, { attachment: attachment(), onPreview }),
        { wrapper },
      )
      expect(cleanView.container.querySelector("[data-attachment-pii-filtered]")).toBeNull()
      cleanView.unmount()

      // Single-filter owner view: badge sits outside outer <button>, hover shows filter name + deep link, click does not open preview.
      const filtered = attachment({
        piiFiltered: true,
        piiBotId: "bot-moose",
        piiFilters: [{ filterId: "builtin.emails", filterName: "Email addresses" }],
      })
      const ownerView = rtlRawRender(
        createElement(AttachmentCard, { attachment: filtered, onPreview }),
        { wrapper },
      )
      try {
        const badge = ownerView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        expect(badge).not.toBeNull()
        expect(badge).toHaveTextContent("Filtered")
        // Valid HTML5: never nest interactive badge inside <button> or <a>.
        expect(badge.closest("button, a")).toBeNull()

        fireEvent.pointerEnter(badge, { pointerType: "mouse" })
        act(() => { vi.advanceTimersByTime(360) })
        expect(screen.getByText("Hidden by Email addresses")).toBeInTheDocument()
        expect(screen.getByText("Filtered locally before sending.")).toBeInTheDocument()
        const link = screen.getByRole("link", { name: "Turn it off" })
        expect(link).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose&filter=builtin.emails")

        // Hover bridge keeps tooltip open across 150ms gap.
        fireEvent.pointerLeave(badge, { pointerType: "mouse" })
        act(() => { vi.advanceTimersByTime(80) })
        fireEvent.pointerEnter(link.closest("[data-slot='tooltip-content']")!, { pointerType: "mouse" })
        act(() => { vi.advanceTimersByTime(200) })
        expect(screen.getByRole("link", { name: "Turn it off" })).toBeInTheDocument()

        // Clicking badge pins tooltip without accidentally opening preview.
        fireEvent.click(badge)
        expect(onPreview).not.toHaveBeenCalled()

        // Clicking Turn it off navigates to the exact bot + filter route.
        fireEvent.click(screen.getByRole("link", { name: "Turn it off" }))
        expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose&filter=builtin.emails")
        expect(onPreview).not.toHaveBeenCalled()

        // Clicking the card button still triggers preview normally.
        fireEvent.click(ownerView.getByTestId("community-attachment-card-notes.md"))
        expect(onPreview).toHaveBeenCalledExactlyOnceWith(filtered)
      } finally {
        ownerView.unmount()
      }

      // Multi-filter owner view lists every triggered filter with its own Turn it off deep link.
      const multiFiltered = attachment({
        piiFiltered: true,
        piiBotId: "bot-moose",
        piiFilters: [
          { filterId: "builtin.emails", filterName: "Email addresses" },
          { filterId: "custom.secret", filterName: "Project X Secret" },
        ],
      })
      const multiView = rtlRawRender(
        createElement(AttachmentCard, { attachment: multiFiltered, onPreview }),
        { wrapper },
      )
      try {
        const badge = multiView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        fireEvent.click(badge)
        expect(screen.getByText("Hidden by 2 Privacy Filters")).toBeInTheDocument()
        expect(screen.getByText("Email addresses")).toBeInTheDocument()
        expect(screen.getByText("Project X Secret")).toBeInTheDocument()
        const links = screen.getAllByRole("link", { name: "Turn it off" })
        expect(links.map((el) => el.getAttribute("href"))).toEqual([
          "/c/me/privacy?bot=bot-moose&filter=builtin.emails",
          "/c/me/privacy?bot=bot-moose&filter=custom.secret",
        ])
      } finally {
        multiView.unmount()
      }
      // Forwarded attachment whose originating bot is NOT in this channel's profile cache:
      // owner still gets exact filterName + Turn it off deep link pointing to the original uploading bot.
      const forwardedFromOtherChannel = attachment({
        piiFiltered: true,
        piiBotId: "bot-origin-other-server",
        piiFilters: [{ filterId: "custom.origin", filterName: "Origin Secret" }],
      })
      const forwardedView = rtlRawRender(
        createElement(AttachmentCard, { attachment: forwardedFromOtherChannel, onPreview }),
        { wrapper },
      )
      try {
        const badge = forwardedView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        fireEvent.click(badge)
        expect(screen.getByText("Hidden by Origin Secret")).toBeInTheDocument()
        expect(screen.getByRole("link", { name: "Turn it off" }))
          .toHaveAttribute("href", "/c/me/privacy?bot=bot-origin-other-server&filter=custom.origin")
      } finally {
        forwardedView.unmount()
      }

      // Bounded tooltip: when 12 filters trigger, show only first 4 rows + "+8 more" + "Manage all" link.
      const manyFilters = Array.from({ length: 12 }, (_, idx) => ({
        filterId: `custom.filter-${idx + 1}`,
        filterName: `Privacy Filter ${idx + 1}`,
      }))
      const manyFiltered = attachment({
        piiFiltered: true,
        piiBotId: "bot-moose",
        piiFilters: manyFilters,
      })
      const manyView = rtlRawRender(
        createElement(AttachmentCard, { attachment: manyFiltered, onPreview }),
        { wrapper },
      )
      try {
        const badge = manyView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        fireEvent.click(badge)
        expect(screen.getByText("Hidden by 12 Privacy Filters")).toBeInTheDocument()
        for (let i = 1; i <= 4; i += 1) {
          expect(screen.getByText(`Privacy Filter ${i}`)).toBeInTheDocument()
        }
        for (let i = 5; i <= 12; i += 1) {
          expect(screen.queryByText(`Privacy Filter ${i}`)).toBeNull()
        }
        expect(screen.getByText("+8 more")).toBeInTheDocument()
        expect(screen.getAllByRole("link", { name: "Turn it off" })).toHaveLength(4)
        const manageAll = screen.getByRole("link", { name: "Manage all" })
        expect(manageAll).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose")
        fireEvent.click(manageAll)
        expect(navigatePath).toHaveBeenLastCalledWith("/c/me/privacy?bot=bot-moose")
      } finally {
        manyView.unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows generic tooltip with no filter names or link for non-owners and hides tooltip in shareMode", async () => {
    vi.useFakeTimers()
    resetHoverTooltipWarmupForTests()
    try {
      const { client, registry } = await createCommunityQueryOwner("stranger-2")
      await writeCommunityProfilePatches([
        {
          id: "bot-moose",
          identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
          avatar: { avatar: null, avatarVersion: 0 },
        },
      ], registry)
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(CommunityTestProvider, { client, registry, retainOwner: true }, children)

      const onPreview = vi.fn()
      const nonOwnerAttachment = attachment({
        piiFiltered: true,
      })
      const view = rtlRawRender(
        createElement(AttachmentCard, { attachment: nonOwnerAttachment, onPreview }),
        { wrapper },
      )
      try {
        const badge = view.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        expect(badge).toHaveTextContent("Filtered")
        fireEvent.click(badge)
        expect(onPreview).not.toHaveBeenCalled()
        expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
        expect(screen.getByText("Filtered locally before sending.")).toBeInTheDocument()
        expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
      } finally {
        view.unmount()
      }

      // Share mode renders static muted badge with no interactive tooltip or filter names.
      const shareWrapper = ({ children }: PropsWithChildren) =>
        createElement(
          CommunityTestProvider,
          { client, registry },
          createElement(ShareImageRenderContext, { value: true }, children),
        )
      const shareView = rtlRawRender(
        createElement(AttachmentCard, {
          attachment: attachment({
            piiFiltered: true,
            piiBotId: "bot-moose",
            piiFilters: [{ filterId: "custom.secret", filterName: "Project X Secret" }],
          }),
          onPreview,
        }),
        { wrapper: shareWrapper },
      )
      try {
        const badge = shareView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        expect(badge).toHaveTextContent("Filtered")
        fireEvent.click(badge)
        expect(screen.queryByText("Project X Secret")).toBeNull()
        expect(screen.queryByText("Hidden by Privacy Filters")).toBeNull()
        expect(screen.queryByRole("link")).toBeNull()
      } finally {
        shareView.unmount()
      }

      // Fail-closed frontend backstop: even if stale metadata arrived for another owner's bot,
      // non-owner never sees filter names or Turn it off link.
      const mismatchedView = rtlRawRender(
        createElement(AttachmentCard, {
          attachment: attachment({
            piiFiltered: true,
            piiBotId: "bot-moose",
            piiFilters: [{ filterId: "custom.secret", filterName: "Project X Secret" }],
          }),
          onPreview,
        }),
        { wrapper },
      )
      try {
        const badge = mismatchedView.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
        fireEvent.click(badge)
        expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
        expect(screen.queryByText("Project X Secret")).toBeNull()
        expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
      } finally {
        mismatchedView.unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
