import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import { invalidateGenUiSourceMemoryCache } from "@/lib/community/media/genui-source-cache"
import { clearAllPersistedCaches } from "@/lib/query-persister"
import type { FileAttachment } from "@/lib/community/models/message"
import { GenUiAttachmentPreview } from "./genui-attachment-preview"
import {
  buildGenUiReplyKey,
  formatGenUiFallbackTitle,
  formatGenUiReplySummary,
  GenUiCollapsedCard,
  GenUiExpandedReviewBar,
  readPersistedGenUiReply,
  writePersistedGenUiReply,
} from "./genui-collapsed-card"
import { clearParsedGenUiProgramCache, GenUiSurfaceRenderer } from "./genui-surface-renderer"

const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: toastMocks }))

afterEach(async () => {
  window.localStorage.clear()
  clearParsedGenUiProgramCache()
  invalidateGenUiSourceMemoryCache()
  await clearAllPersistedCaches()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  toastMocks.info.mockReset()
  toastMocks.success.mockReset()
  toastMocks.warning.mockReset()
  toastMocks.error.mockReset()
})

describe("GenUI collapse persistence and visual primitives", () => {
  it("handles v1 JSON round-trip, legacy plain strings, malformed/non-v1 payloads, and storage errors", () => {
    expect(buildGenUiReplyKey(undefined, "s1", "u1")).toBe("")
    expect(buildGenUiReplyKey("m1", undefined, "u1")).toBe("")
    expect(buildGenUiReplyKey("m1", "s1")).toBe("anon:s1")
    expect(buildGenUiReplyKey("m1", "s1", "   ")).toBe("anon:s1")
    expect(buildGenUiReplyKey("m1", "s1", " u1 ")).toBe("u1:s1")

    expect(readPersistedGenUiReply("")).toBeNull()
    expect(readPersistedGenUiReply("missing-key")).toBeNull()

    writePersistedGenUiReply("", "ignored", "Title")
    writePersistedGenUiReply("u1:m1:a1", "Approved plan", "  Plan Estimator  ")
    expect(readPersistedGenUiReply("u1:m1:a1")).toEqual({
      text: "Approved plan",
      title: "Plan Estimator",
    })

    writePersistedGenUiReply("u1:m1:a2", "No title reply", "   ")
    expect(readPersistedGenUiReply("u1:m1:a2")).toEqual({ text: "No title reply" })

    // Legacy plain-string value written prior to v1 JSON
    window.localStorage.setItem("alook:genui-reply:u1:m1:legacy", "Legacy approval")
    expect(readPersistedGenUiReply("u1:m1:legacy")).toEqual({ text: "Legacy approval" })

    // Malformed JSON and non-v1 / array JSON fall back safely to raw string
    window.localStorage.setItem("alook:genui-reply:u1:m1:badjson", "{not json")
    expect(readPersistedGenUiReply("u1:m1:badjson")).toEqual({ text: "{not json" })

    window.localStorage.setItem("alook:genui-reply:u1:m1:v2", JSON.stringify({ v: 2, text: "future" }))
    expect(readPersistedGenUiReply("u1:m1:v2")).toEqual({
      text: JSON.stringify({ v: 2, text: "future" }),
    })

    // Prototype pollution payloads with non-own properties cannot spoof v1 format
    window.localStorage.setItem("alook:genui-reply:u1:m1:emptytext", JSON.stringify({ v: 1, text: "" }))
    expect(readPersistedGenUiReply("u1:m1:emptytext")).toEqual({
      text: JSON.stringify({ v: 1, text: "" }),
    })

    // Storage throws are swallowed safely
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied") })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota") })
    expect(readPersistedGenUiReply("u1:m1:a1")).toBeNull()
    expect(() => writePersistedGenUiReply("u1:m1:a1", "x", "T")).not.toThrow()
  })

  it("formats fallback titles and multi-line reply summaries cleanly", () => {
    expect(formatGenUiFallbackTitle(undefined)).toBe("Interactive card")
    expect(formatGenUiFallbackTitle(".jsx")).toBe("Interactive card")
    expect(formatGenUiFallbackTitle("plan-estimator_v1.jsx")).toBe("Plan estimator v1")
    expect(formatGenUiReplySummary("Line one\n\nLine two   extra")).toBe("Line one · Line two extra")
  })

  it("renders accessible Show/Hide toggles with 44px touch targets, no controls attr, and no dividers", () => {
    const onExpand = vi.fn()
    const collapsed = render(
      <GenUiCollapsedCard
        title="Workspace plan estimator"
        replyText={"Approved Team\n12 seats"}
        onExpand={onExpand}
      />,
    )
    const region = collapsed.getByRole("region", { name: "Workspace plan estimator" })
    expect(region).toHaveAttribute("data-genui-surface", "")
    expect(region).toHaveAttribute("data-collapsed", "true")
    expect(region).toHaveAttribute("data-base-ui-swipe-ignore", "x")
    expect(region).not.toHaveAttribute("data-message-controls")
    expect(collapsed.container.querySelector("[data-message-controls]")).toBeNull()
    expect(collapsed.container.querySelector("hr, [data-slot='separator']")).toBeNull()

    const showBtn = collapsed.container.querySelector("[data-genui-toggle]") as HTMLButtonElement
    expect(showBtn).toHaveAttribute("aria-expanded", "false")
    expect(showBtn.className).toContain("min-h-11")
    expect(collapsed.getByText("Approved Team · 12 seats")).toBeInTheDocument()
    fireEvent.click(showBtn)
    expect(onExpand).toHaveBeenCalledOnce()
    collapsed.unmount()

    const onCollapse = vi.fn()
    const expandedBar = render(
      <GenUiExpandedReviewBar
        title="Workspace plan estimator"
        replyText="Approved Team"
        onCollapse={onCollapse}
      />,
    )
    const hideBtn = expandedBar.getByRole("button", { name: "Collapse Workspace plan estimator" })
    expect(hideBtn).toHaveAttribute("aria-expanded", "true")
    expect(hideBtn.className).toContain("min-h-11")
    expect(expandedBar.container.querySelector("[data-message-controls]")).toBeNull()
    expect(expandedBar.container.querySelector("hr, [data-slot='separator']")).toBeNull()
    fireEvent.click(hideBtn)
    expect(onCollapse).toHaveBeenCalledOnce()
  })
})

describe("GenUI auto-collapse lifecycle, reload fast-path, and submit pruning", () => {
  it("disables submit while pending, auto-collapses, prunes submit + separator, and toggles review", async () => {
    let resolveSubmit!: (val: { replyToId: string | null }) => void
    const onSubmitReply = vi.fn(
      () => new Promise<{ replyToId: string | null }>((resolve) => { resolveSubmit = resolve }),
    )
    const source = `
      const [tab, setTab] = useState("a");
      <Card title="Deploy approval">
        <Tabs value={tab} onChange={setTab}>
          <Tab value="a" label="Summary"><Text>Ready to roll out</Text></Tab>
          <Tab value="b" label="Checks"><Text>All green</Text></Tab>
        </Tabs>
        <Separator />
        <Row justify="end">
          <Button variant="primary" onClick={() => alook.sendReply("Ship it")}>Approve deploy</Button>
        </Row>
      </Card>
    `

    const view = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-lifecycle:att-1"
        source={source}
        messageId="m-lifecycle"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )

    const submitBtn = view.getByRole("button", { name: "Approve deploy" })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    // In-flight: submit button is disabled and sending indicator is shown
    expect(view.getByRole("button", { name: "Approve deploy" })).toBeDisabled()
    expect(view.getByText("Sending reply…")).toBeInTheDocument()

    // Resolve submit: immediately auto-collapses with extracted Card title and persisted v1 JSON
    resolveSubmit({ replyToId: "m-lifecycle" })
    await waitFor(() => {
      expect(view.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    })
    expect(view.getByText("Deploy approval")).toBeInTheDocument()
    expect(view.getByText("Ship it")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Approve deploy" })).toBeNull()
    expect(readPersistedGenUiReply("u-1:m-lifecycle:att-1")).toEqual({
      text: "Ship it",
      title: "Deploy approval",
    })

    // Click Show to expand review: review bar visible, submit button + empty row + dangling separator pruned
    fireEvent.click(view.container.querySelector("[data-genui-toggle]")!)
    expect(view.container.querySelector("[data-genui-review-bar]")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Approve deploy" })).toBeNull()
    expect(view.container.querySelector("[data-slot='separator']")).toBeNull()

    // Non-submit interactive review controls (Tabs) still work
    fireEvent.click(view.getByRole("tab", { name: "Checks" }))
    expect(view.getByText("All green")).toBeInTheDocument()

    // Click Hide to re-collapse
    fireEvent.click(view.getByRole("button", { name: "Collapse Deploy approval" }))
    expect(view.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
  })

  it("extracts Heading title and prunes nested submit buttons without altering informational cards", async () => {
    const infoView = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-info:att-1"
        source={`<Card title="Live Metrics"><Stat label="Latency" value="18ms" /></Card>`}
        messageId="m-info"
        viewerUserId="u-1"
      />,
    )
    expect(infoView.container.querySelector('[data-collapsed="true"]')).toBeNull()
    expect(infoView.getByText("18ms")).toBeInTheDocument()
    infoView.unmount()

    const onSubmitReply = vi.fn(async () => ({ replyToId: "m-heading" }))
    const headingSource = `
      const items = ["ok"];
      const list = [<Heading level={2}><strong>Release</strong> {["checklist", " ", 2]}</Heading>];
      <Column>
        {list}
        {items.map((x, i) => (
          <Row key={i}>
            <Text>{x}</Text>
            <Button onClick={() => alook.sendReply("Confirmed")}>Confirm</Button>
          </Row>
        ))}
      </Column>
    `
    const headingView = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-heading:att-1"
        source={headingSource}
        messageId="m-heading"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )
    fireEvent.click(headingView.getByRole("button", { name: "Confirm" }))
    await waitFor(() => {
      expect(headingView.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    })
    expect(headingView.getByText("Release checklist 2")).toBeInTheDocument()
    fireEvent.click(headingView.container.querySelector("[data-genui-toggle]")!)
    expect(headingView.getByText("ok")).toBeInTheDocument()
    expect(headingView.queryByRole("button", { name: "Confirm" })).toBeNull()
  })

  it("fast-paths persisted reload with 0 fetches, expands on Show, and survives parent re-renders", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_reload_fast",
      kind: "file",
      name: "rollout-plan.jsx",
      url: "/api/community/channels/c1/attachments/att_reload_fast",
      contentType: "text/jsx",
      size: "256 B",
    }
    const source = `
      <Card title="Rollout Plan">
        <Text>Comparing rollout waves</Text>
        <Row justify="between">
          <Button variant="ghost" onClick={() => alook.copy("copied")}>Copy summary</Button>
          <Button variant="primary" onClick={() => alook.sendReply("Wave A")}>Send</Button>
        </Row>
      </Card>
    `
    const fetchMock = vi.fn(async () => new Response(source, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    // Pre-seed persisted v1 reply to simulate page reload
    writePersistedGenUiReply("u-1:m-reload:att_reload_fast", "Wave A", "Rollout Plan")

    const view = render(
      <GenUiAttachmentPreview
        attachment={attachment}
        messageId="m-reload"
        viewerUserId="u-1"
        onSubmitReply={vi.fn(async () => ({ replyToId: "m-reload" }))}
      />,
    )

    // Frame 1: collapsed immediately with 0 network fetch and 0 loading skeleton
    expect(view.queryByRole("status", { name: "Loading interactive card" })).toBeNull()
    expect(view.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    expect(view.getByText("Rollout Plan")).toBeInTheDocument()
    expect(view.getByText("Wave A")).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()

    // Click Show -> fetches once, expands review view with Copy preserved and Send omitted
    fireEvent.click(view.container.querySelector("[data-genui-toggle]")!)
    await waitFor(() => expect(view.getByText("Comparing rollout waves")).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(view.queryByRole("button", { name: "Send" })).toBeNull()
    expect(view.getByRole("button", { name: "Copy summary" })).toBeInTheDocument()

    // Unrelated parent re-render keeps the expanded review view open (no sudden re-collapse)
    view.rerender(
      <GenUiAttachmentPreview
        attachment={{ ...attachment }}
        messageId="m-reload"
        viewerUserId="u-1"
        onSubmitReply={vi.fn(async () => ({ replyToId: "m-reload" }))}
      />,
    )
    expect(view.container.querySelector("[data-genui-review-bar]")).toBeInTheDocument()
    expect(view.getByText("Comparing rollout waves")).toBeInTheDocument()

    // Clicking Hide collapses back cleanly
    fireEvent.click(view.getByRole("button", { name: "Collapse Rollout Plan" }))
    expect(view.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
  })

  it("keeps card open on failed submit, re-enables button, and updates cleanly when replyKey changes", async () => {
    const onSubmitReply = vi.fn(async () => { throw new Error("offline") })
    const source = `<Card title="Retryable"><Button onClick={() => alook.sendReply("Try")}>Go</Button></Card>`
    const view = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-fail-1:a1"
        source={source}
        messageId="m-fail-1"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Go" }))
    await waitFor(() => expect(view.getByText("offline")).toBeInTheDocument())
    expect(view.container.querySelector('[data-collapsed="true"]')).toBeNull()
    expect(view.getByRole("button", { name: "Go" })).not.toBeDisabled()

    // Switching to another message that already has a persisted reply switches cleanly to collapsed
    writePersistedGenUiReply("u-1:m-other:a1", "Already done", "Other Card")
    view.rerender(
      <GenUiSurfaceRenderer
        surfaceKey="m-other:a1"
        source={source}
        messageId="m-other"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )
    expect(view.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    expect(view.getByText("Already done")).toBeInTheDocument()
  })

  it("blocks duplicate submit via in-memory sentReplies when localStorage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockReturnValue(null)
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota") })
    const onSubmitReply = vi.fn(async () => ({ replyToId: "m-quota" }))
    const source = `<Card title="Quota Guard"><Button onClick={() => alook.sendReply("Once")}>Send</Button></Card>`

    // Mount two concurrent views of the same card (e.g. channel + inbox) while localStorage is unavailable
    const viewA = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-quota:a1"
        source={source}
        messageId="m-quota"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )
    const viewB = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-quota:a1"
        source={source}
        messageId="m-quota"
        viewerUserId="u-1"
        onSubmitReply={onSubmitReply}
      />,
    )

    fireEvent.click(viewA.container.querySelector("button")!)
    await waitFor(() => {
      expect(viewA.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    })
    expect(onSubmitReply).toHaveBeenCalledTimes(1)

    // Clicking the second mounted instance is blocked by in-memory sentReplies even with broken storage
    fireEvent.click(viewB.container.querySelector("button")!)
    expect(onSubmitReply).toHaveBeenCalledTimes(1)
    expect(toastMocks.info).toHaveBeenCalledWith("Already replied to this card")

    // Account cache reset clears in-memory sentReplies
    clearParsedGenUiProgramCache()
    fireEvent.click(viewB.container.querySelector("button")!)
    await waitFor(() => expect(onSubmitReply).toHaveBeenCalledTimes(2))
  })

  it("falls back to owner.userId when viewerUserId is omitted and isolates replies across accounts", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_owner_iso",
      kind: "file",
      name: "owner-iso.jsx",
      url: "/api/community/channels/c1/attachments/att_owner_iso",
      contentType: "text/jsx",
      size: "128 B",
    }
    const source = `<Card title="Owner Scoped"><Button onClick={() => alook.sendReply("Mine")}>Send</Button></Card>`
    vi.stubGlobal("fetch", vi.fn(async () => new Response(source, { status: 200 })))

    const ownerA = createApplicationOwner("user-a")
    const onSubmitA = vi.fn(async () => ({ replyToId: "m-owner" }))
    const viewA = render(
      <ApplicationOwnerProvider owner={ownerA}>
        <GenUiAttachmentPreview
          attachment={attachment}
          messageId="m-owner"
          viewerUserId="   "
          onSubmitReply={onSubmitA}
        />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(viewA.getByRole("button", { name: "Send" })).toBeInTheDocument())
    fireEvent.click(viewA.getByRole("button", { name: "Send" }))
    await waitFor(() => {
      expect(viewA.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    })
    expect(readPersistedGenUiReply("user-a:m-owner:att_owner_iso")).toEqual({
      text: "Mine",
      title: "Owner Scoped",
    })
    expect(readPersistedGenUiReply("anon:m-owner:att_owner_iso")).toBeNull()
    viewA.unmount()

    // Different account user-b does not see user-a's collapsed state
    const ownerB = createApplicationOwner("user-b")
    const viewB = render(
      <ApplicationOwnerProvider owner={ownerB}>
        <GenUiAttachmentPreview
          attachment={attachment}
          messageId="m-owner"
          onSubmitReply={vi.fn(async () => ({ replyToId: "m-owner" }))}
        />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(viewB.getByRole("button", { name: "Send" })).toBeInTheDocument())
    expect(viewB.container.querySelector('[data-collapsed="true"]')).toBeNull()
    viewB.unmount()

    // Public owner with omitted viewerUserId falls back to anon key
    const publicOwner = createApplicationOwner("public")
    writePersistedGenUiReply("anon:m-owner:att_owner_iso", "Anon reply", "Owner Scoped")
    const publicView = render(
      <ApplicationOwnerProvider owner={publicOwner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-owner" />
      </ApplicationOwnerProvider>,
    )
    expect(publicView.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    expect(publicView.getByText("Anon reply")).toBeInTheDocument()
  })

  it("restores focus on Show/Hide toggle without stealing focus on mount or auto-collapse", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_focus",
      kind: "file",
      name: "focus.jsx",
      url: "/api/community/channels/c1/attachments/att_focus",
      contentType: "text/jsx",
      size: "120 B",
    }
    const source = `
      function ActionRow(props) {
        return <Button onClick={() => props.onSubmit()}>SubmitViaProp</Button>;
      }
      <Card title="Focus Card">
        <ActionRow onSubmit={() => { const { sendReply } = alook; sendReply("Done"); }} />
      </Card>
    `
    vi.stubGlobal("fetch", vi.fn(async () => new Response(source, { status: 200 })))

    const onSubmitReply = vi.fn(async () => ({ replyToId: "m-focus" }))
    const view = render(
      <div>
        <button type="button">Outside</button>
        <GenUiAttachmentPreview
          attachment={attachment}
          messageId="m-focus"
          viewerUserId="u-focus"
          onSubmitReply={onSubmitReply}
        />
      </div>,
    )
    const outside = view.getByRole("button", { name: "Outside" })
    outside.focus()

    const submitBtn = await view.findByRole("button", { name: "SubmitViaProp" })
    fireEvent.click(submitBtn)
    await waitFor(() => {
      expect(view.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    })
    const showBtn = view.container.querySelector("[data-genui-toggle]") as HTMLButtonElement
    // Auto-collapse after submit must NOT steal focus onto Show
    expect(document.activeElement).not.toBe(showBtn)

    // User-initiated Show moves focus to Hide, and omits empty CardContent + prop-dispatched submit button
    fireEvent.click(showBtn)
    const hideBtn = await view.findByRole("button", { name: "Collapse Focus Card" })
    expect(document.activeElement).toBe(hideBtn)
    expect(view.queryByRole("button", { name: "SubmitViaProp" })).toBeNull()
    expect(view.container.querySelector('[data-slot="card-content"]')).toBeNull()

    // User-initiated Hide restores focus back to Show
    fireEvent.click(hideBtn)
    const restoredShowBtn = view.container.querySelector("[data-genui-toggle]") as HTMLButtonElement
    expect(document.activeElement).toBe(restoredShowBtn)
    view.unmount()

    // Initial mount with persisted reply must NOT steal focus
    const reloaded = render(
      <div>
        <button type="button">Outside2</button>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-focus" viewerUserId="u-focus" />
      </div>,
    )
    const reloadedShow = reloaded.container.querySelector("[data-genui-toggle]") as HTMLButtonElement
    expect(document.activeElement).not.toBe(reloadedShow)

    // Standalone uncontrolled GenUiSurfaceRenderer also restores focus on Show/Hide and omits subtle body
    const subtleSrc =
      '<Card tone="subtle" title="Subtle Submit">'
      + '<Button onClick={() => alook.sendReply("Yes")}>Go</Button></Card>'
    const standalone = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-subtle:a1"
        source={subtleSrc}
        messageId="m-subtle"
        viewerUserId="u-focus"
        onSubmitReply={vi.fn(async () => ({ replyToId: "m-subtle" }))}
      />,
    )
    fireEvent.click(standalone.getByRole("button", { name: "Go" }))
    await waitFor(() => {
      expect(standalone.container.querySelector('[data-collapsed="true"]')).toBeInTheDocument()
    })
    fireEvent.click(standalone.container.querySelector("[data-genui-toggle]")!)
    const standaloneHide = standalone.getByRole("button", { name: "Collapse Subtle Submit" })
    expect(document.activeElement).toBe(standaloneHide)
    expect(standalone.queryByRole("button", { name: "Go" })).toBeNull()
    fireEvent.click(standaloneHide)
    expect(document.activeElement).toBe(standalone.container.querySelector("[data-genui-toggle]"))
  })
})
