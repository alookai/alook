import "fake-indexeddb/auto"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import * as genUiParserMod from "@alook/shared/genui-parser"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { keys } from "idb-keyval"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import userEvent from "@testing-library/user-event"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import {
  invalidateGenUiSourceMemoryCache,
  isGenUiSourceCacheKey,
  readGenUiMemorySource,
  writeGenUiMemorySource,
} from "@/lib/community/media/genui-source-cache"
import { buildGenUiReplyKey, writePersistedGenUiReply } from "./genui-collapsed-card"
import * as storage from "@/lib/query-cache-store"
import { clearAllPersistedCaches, clearPersistedCache, createIdbPersister } from "@/lib/query-persister"
import * as evaluatorMod from "@alook/shared/genui-evaluator"
import type { FileAttachment, RenderMsg } from "@/lib/community/models/message"
import { BotApprovalCard } from "../../social/bot-approval-card"
import { Message } from "../message"
import { preloadMessageRichBlocks } from "../message-rich-blocks-lazy"
import { preloadMessageBodyExtras } from "../markdown/message-body-extras-lazy"
import { MessageOverlayHostProvider } from "../message-overlay-host"
import { shouldIgnoreMessageSwipeReplyTarget } from "../message-interaction-helpers"
import { isInteractiveSwipeExclusion } from "../../shell/inbox/inbox-deck-gesture"
import { ShareCard } from "../share-card"
import { InboxMessagePreview } from "../../shell/inbox/inbox-message-preview"
import { GenUiAttachmentPreview } from "./genui-attachment-preview"
import { renderGenUiNode } from "./genui-catalog"
import { clearParsedGenUiProgramCache, GenUiSurfaceRenderer } from "./genui-surface-renderer"

const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))

const preloadMocks = vi.hoisted(() => ({
  calls: 0,
}))

vi.mock("sonner", () => ({ toast: toastMocks }))
beforeAll(async () => {
  await Promise.all([preloadMessageRichBlocks(), preloadMessageBodyExtras()])
})
vi.mock("@/lib/preloadable-lazy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preloadable-lazy")>()
  return {
    ...actual,
    createPreloadableLazy: <P extends object>(...args: Parameters<typeof actual.createPreloadableLazy<P>>) => {
      const created = actual.createPreloadableLazy<P>(...args)
      const originalPreload = created.preload
      return {
        ...created,
        preload: () => {
          preloadMocks.calls += 1
          return originalPreload()
        },
      }
    },
  }
})

const FULL_CATALOG_JSX = `
const [tab, setTab] = useState("overview");
const [plan, setPlan] = useState("team");
const [seats, setSeats] = useState(12);
const [annual, setAnnual] = useState(true);
const [edge, setEdge] = useState(false);
const [region, setRegion] = useState("us");
const [note, setNote] = useState("Approved");

function CustomNote({ text }) {
  return <Text size="xs" tone="muted">{text}</Text>;
}

<Card title="Rollout Estimator" subtitle="All native primitives">
  <Heading level={2}>Summary</Heading>
  <Row justify="between">
    <SegmentedControl value={plan} options={["starter", { value: "team", label: "Team" }]} onChange={setPlan} />
    <Badge tone="success">Active</Badge>
  </Row>
  <Slider label="Seats" value={seats} min={2} max={40} step={2} unit=" seats" onChange={setSeats} />
  <Row>
    <Switch label="Annual" checked={annual} onChange={setAnnual} />
    <Checkbox label="Edge" checked={edge} onChange={setEdge} />
  </Row>
  <Grid cols={3}>
    <Stat label="Seats" value={String(seats)} progress={seats} max={40} tone="primary" caption="Current" />
    <Stat label="Plan" value={plan} />
    <Stat label="Region" value={region} />
  </Grid>
  <Card tone="subtle" title="Live SVG Gauge">
    <svg viewBox="0 0 100 50" width="100" height="50" role="img" aria-label="Capacity">
      <defs>
        <linearGradient id="g1">
          <stop offset="0%" stopColor="var(--primary)" stopOpacity={1} />
          <stop offset="100%" stopColor="var(--approval-pass)" stopOpacity={0.8} />
        </linearGradient>
      </defs>
      <path d="M 10 40 L 90 40" stroke="url(#g1)" stroke-width="6" fill="none" />
      <text x="50" y="30" textAnchor="middle">{seats}</text>
    </svg>
  </Card>
  <Tabs value={tab} onChange={setTab}>
    <Tab value="overview" label="Overview">
      <Alert tone="info" title="Info">Check details</Alert>
      <Alert tone="warning" title="Warn">Near limit</Alert>
      <Alert tone="danger" title="Risk">High load</Alert>
      <Alert tone="success" title="Ready">Green</Alert>
      <BarChart label="Costs" data={[{ k: "A", v: 10 }, { k: "B", v: 25 }]} xKey="k" yKey="v" valuePrefix="$" valueSuffix="/mo" />
      <Progress value={seats} max={40} tone="success" />
    </Tab>
    <Tab value="table" label="Rates">
      <Table>
        <TableRow header>
          <TableCell>Tier</TableCell>
          <TableCell align="right">Cost</TableCell>
        </TableRow>
        <TableRow>
          <TableCell>Team</TableCell>
          <TableCell align="right" mono>$24</TableCell>
        </TableRow>
      </Table>
    </Tab>
  </Tabs>
  <Select label="Region" value={region} options={[{ value: "us", label: "US East" }, { value: "eu", label: "EU West" }]} onChange={setRegion} />
  <Input label="Approval note" value={note} placeholder="Optional note" onChange={setNote} />
  <Details title="Payload" defaultOpen={false}>
    <Code>{note}</Code>
    <Code inline>{plan}</Code>
  </Details>
  <div><p><strong>HTML</strong> <em>aliases</em> <code>ok</code></p><ul><li>Item 1</li></ul></div>
  <CustomNote text="Local sub-component works" />
  <Separator />
  <Row justify="end">
    <Button variant="ghost" size="sm" onClick={() => alook.copy(note)}>Copy</Button>
    <Button variant="outline" size="sm" onClick={() => alook.toast("Saved", "warning")}>Toast</Button>
    <Button variant="primary" size="sm" onClick={() => alook.sendReply(\`Approved @everyone \${plan} \${seats} \${note}\`)}>Send</Button>
  </Row>
</Card>
`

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

describe("GenUI catalog, renderer & message integration", () => {
  it("renders all catalog components, HTML aliases, local sub-components, safe SVG, and interactive reply persistence", async () => {
    const onSubmitReply = vi.fn(async (_messageId: string, _content: string, _nonce: string) => ({ replyToId: "msg-1" }))
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    const view = render(
      <GenUiSurfaceRenderer
        surfaceKey="msg-1:att-1"
        source={FULL_CATALOG_JSX}
        messageId="msg-1"
        viewerUserId="user-1"
        onSubmitReply={onSubmitReply}
      />,
    )

    expect(view.getByText("Rollout Estimator")).toBeInTheDocument()
    expect(view.getByText("Local sub-component works")).toBeInTheDocument()
    const svg = view.container.querySelector('svg[role="img"]')!
    expect(svg).toBeInTheDocument()
    expect(svg.getAttribute("class")).toContain("max-w-full")
    expect(svg.querySelector("path")?.getAttribute("stroke-width")).toBe("6")
    const stops = svg.querySelectorAll("stop")
    expect(stops[0]?.getAttribute("stop-color")).toBe("var(--primary)")
    expect(stops[1]?.getAttribute("stop-color")).toBe("var(--approval-pass)")

    // Interactive input update + copy + toast
    const input = view.getByLabelText("Approval note") as HTMLInputElement
    fireEvent.change(input, { target: { value: "Ship it" } })
    expect(input.value).toBe("Ship it")

    fireEvent.click(view.getByText("Copy"))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Ship it"))
    expect(toastMocks.success).toHaveBeenCalledWith("Copied")

    writeText.mockRejectedValueOnce(new Error("Clipboard denied"))
    fireEvent.click(view.getByText("Copy"))
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith("Could not copy to clipboard"))

    fireEvent.click(view.getByText("Toast"))
    expect(toastMocks.warning).toHaveBeenCalledWith("Saved")

    // Interactive sendReply strips @everyone, invokes callback once, and auto-collapses with persisted state
    fireEvent.click(view.getByText("Send"))
    await waitFor(() => expect(onSubmitReply).toHaveBeenCalledTimes(1))
    expect(onSubmitReply.mock.calls[0]![0]).toBe("msg-1")
    expect(onSubmitReply.mock.calls[0]![1]).toBe("Approved everyone team 12 Ship it")
    expect(view.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    expect(view.getByText("Approved everyone team 12 Ship it")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Send" })).toBeNull()

    // Expanding review view hides the submit button while keeping non-submit controls available
    fireEvent.click(view.container.querySelector("[data-genui-toggle]")!)
    expect(view.container.querySelector("[data-genui-review-bar]")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Send" })).toBeNull()
    expect(view.getByRole("button", { name: "Copy" })).toBeInTheDocument()

    // Remounting restores persisted collapsed state without flashing the submit button
    view.unmount()
    const remounted = render(
      <GenUiSurfaceRenderer
        surfaceKey="msg-1:att-1"
        source={FULL_CATALOG_JSX}
        messageId="msg-1"
        viewerUserId="user-1"
        onSubmitReply={onSubmitReply}
      />,
    )
    expect(remounted.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    expect(remounted.getByText("Approved everyone team 12 Ship it")).toBeInTheDocument()
    expect(remounted.queryByRole("button", { name: "Send" })).toBeNull()
  })

  it("memoizes AST evaluation across unrelated parent re-renders and validates sendReply caps/read-only mode", () => {
    const evalSpy = vi.spyOn(evaluatorMod, "evaluateGenUiProgram")
    const src = `
      <Row>
        <Button onClick={() => alook.sendReply("   ")}>Empty</Button>
        <Button onClick={() => alook.sendReply("x".repeat(1001))}>TooLong</Button>
        <Button onClick={() => alook.sendReply("Valid")}>Valid</Button>
      </Row>
    `
    const view = render(
      <GenUiSurfaceRenderer surfaceKey="memo-1" source={src} messageId="m-memo" />,
    )
    expect(evalSpy).toHaveBeenCalledTimes(1)

    // Identical props re-render should NOT re-evaluate the AST
    view.rerender(<GenUiSurfaceRenderer surfaceKey="memo-1" source={src} messageId="m-memo" />)
    expect(evalSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByText("Empty"))
    expect(toastMocks.error).toHaveBeenCalledWith("Reply text cannot be empty")
    fireEvent.click(view.getByText("TooLong"))
    expect(toastMocks.error).toHaveBeenCalledWith("Reply exceeds 1,000 characters")
    fireEvent.click(view.getByText("Valid"))
    expect(toastMocks.info).toHaveBeenCalledWith("Read-only preview — reply disabled")
  })

  it("renders diagnostic error cards for parse errors, blocked SVG, and runtime OOM/event errors", async () => {
    const syntax = render(<GenUiSurfaceRenderer surfaceKey="err-1" source="<Card title='broken'" />)
    expect(syntax.getByText("Couldn't show this card")).toBeInTheDocument()
    syntax.unmount()

    const oom = render(<GenUiSurfaceRenderer surfaceKey="err-2" source='const s = "a".repeat(1e7); <Text>{s}</Text>' />)
    expect(oom.getByText("Couldn't show this card")).toBeInTheDocument()
    expect(oom.container.textContent).toContain("Something went wrong while loading this card.")
    expect(oom.container.textContent).not.toContain("String.repeat output exceeds")
    oom.unmount()

    const badSvg = render(<GenUiSurfaceRenderer surfaceKey="err-3" source='<svg><foreignObject /></svg>' />)
    expect(badSvg.getByText("Couldn't show this card")).toBeInTheDocument()
    expect(badSvg.container.textContent).not.toContain("foreignObject")
    badSvg.unmount()

    // Event handler error renders Action error card + all toast tones + failed sendReply status
    const failSubmit = vi.fn(async () => {
      throw new Error("network down")
    })
    const errSrc = `
      <Column gap={8} align="center">
        <Grid cols={1} gap={4}><Heading level={1}>H1</Heading><Heading level={4}>H4</Heading></Grid>
        <Tabs>
          <Tab value="a" label="Alpha"><Text size="lg" weight="bold" mono tabular>A</Text></Tab>
        </Tabs>
        <Button variant="destructive" onClick={() => alook.sendReply("retry me")}>SendFail</Button>
        <Button onClick={() => { alook.toast("i", "info"); alook.toast("s", "success"); alook.toast("e", "error"); }}>Toasts</Button>
        <Button onClick={() => { const x = null; return x.crash; }}>Crash</Button>
      </Column>
    `
    const evtView = render(
      <GenUiSurfaceRenderer surfaceKey="err-4" source={errSrc} messageId="m-fail" viewerUserId="u-2" onSubmitReply={failSubmit} />,
    )
    fireEvent.click(evtView.getByText("Toasts"))
    expect(toastMocks.info).toHaveBeenCalledWith("i")
    expect(toastMocks.success).toHaveBeenCalledWith("s")
    expect(toastMocks.error).toHaveBeenCalledWith("e")

    fireEvent.click(evtView.getByText("Crash"))
    expect(evtView.getByText("That didn't work")).toBeInTheDocument()

    fireEvent.click(evtView.getByText("SendFail"))
    await waitFor(() => expect(evtView.getByText("network down")).toBeInTheDocument())
    expect(toastMocks.error).toHaveBeenCalledWith("network down")
  })

  it("loads attachment source via fetch, supports Retry on failure, renders share-mode card, and integrates with <Message>", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_genui_9",
      kind: "file",
      name: "estimator.jsx",
      url: "/api/community/channels/c1/attachments/att_genui_9",
      contentType: "text/jsx",
      sizeBytes: 120,
      size: "120 B",
    }

    // 1. Share-image mode renders static card without fetching
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const shareView = render(
      <ShareImageRenderContext value={true}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-share" />
      </ShareImageRenderContext>,
    )
    expect(shareView.container.querySelector("[data-share-genui-preview]")).toBeInTheDocument()
    expect(shareView.getByText("estimator.jsx")).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    shareView.unmount()

    // 2. Fetch error -> Retry succeeds
    let attempt = 0
    vi.stubGlobal("fetch", vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return new Response("fail", { status: 500 })
      return new Response(`<Card title="Fetched Card"><Text>Ready</Text></Card>`, { status: 200 })
    }))

    const retryView = render(<GenUiAttachmentPreview attachment={attachment} messageId="m-retry" />)
    await waitFor(() => expect(retryView.getByText(/Check your connection and try again/)).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(retryView.getByText("Retry"))
    })
    await waitFor(() => expect(retryView.getByText("Fetched Card")).toBeInTheDocument())
    retryView.unmount()

    // 3. Full <Message> integration hides embedded GenUI attachment from raw file strip
    const msg: RenderMsg = {
      id: "m-full",
      type: "chat",
      authorId: "bot-1",
      authorName: "Alli",
      authorAvatar: "A",
      createdAt: "2026-12-23T12:00:00.000Z",
      content: "Try this card:\n\n[alook-ui](att_genui_9)",
      attachments: [attachment],
      grouped: false,
    }
    const msgView = render(<Message m={msg} viewerUserId="u-1" />)
    await waitFor(() => expect(msgView.getByText("Fetched Card")).toBeInTheDocument())
    expect(msgView.queryByText("120 B")).toBeNull()
    msgView.unmount()

    // 4. ShareCard hides embedded GenUI attachment from its file strip (renders compact inline preview only)
    const shareCardView = render(
      <ShareCard messages={[msg]} profilesByUserId={new Map()} mode="ready" />,
    )
    expect(shareCardView.container.querySelector("[data-share-genui-preview]")).toBeInTheDocument()
    expect(shareCardView.queryByText("120 B")).toBeNull()
    shareCardView.unmount()
  })

  it("renders GenUI inside InboxMessagePreview (readOnly + allowDecisionCardSubmit), blocks click-through, submits reply, and keeps pure readOnly blocked", async () => {
    const inboxSource = `
      const [plan, setPlan] = useState("team");
      const [annual, setAnnual] = useState(false);
      const [note, setNote] = useState("LGTM");
      <Card title="Inbox Rollout Check" subtitle="Decide right inside Inbox">
        <SegmentedControl value={plan} options={[{ value: "team", label: "Team" }, { value: "scale", label: "Scale" }]} onChange={setPlan} />
        <Switch label="Annual billing" checked={annual} onChange={setAnnual} />
        <Input label="Note" value={note} onChange={setNote} />
        <Button variant="primary" size="sm" onClick={() => alook.sendReply(\`Picked \${plan} \${annual ? "annual" : "monthly"}: \${note}\`)}>Approve</Button>
      </Card>
    `
    const attachment: FileAttachment & { id: string } = {
      id: "att_genui_inbox",
      kind: "file",
      name: "rollout.jsx",
      url: "/api/community/channels/c1/attachments/att_genui_inbox",
      contentType: "text/jsx",
      sizeBytes: 180,
      size: "180 B",
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response(inboxSource, { status: 200 })))

    const msg: RenderMsg = {
      id: "m-inbox-genui",
      type: "chat",
      authorId: "bot-1",
      authorName: "Alli",
      authorAvatar: "A",
      createdAt: "2026-12-23T12:00:00.000Z",
      content: "Review the rollout options:\n\n[alook-ui](att_genui_inbox)",
      attachments: [attachment],
      grouped: false,
    }

    // 1. Pure readOnly <Message> without allowDecisionCardSubmit still blocks alook.sendReply
    const blockedSubmit = vi.fn(async (_messageId: string, _content: string, _nonce: string) => ({ replyToId: "m-inbox-genui" }))
    const readOnlyView = render(
      <Message m={msg} viewerUserId="u-1" readOnly={true} onSubmitDecisionCard={blockedSubmit} />,
    )
    await waitFor(() => expect(readOnlyView.getByText("Inbox Rollout Check")).toBeInTheDocument())
    fireEvent.click(readOnlyView.getByText("Approve"))
    expect(blockedSubmit).not.toHaveBeenCalled()
    expect(toastMocks.info).toHaveBeenCalledWith("Read-only preview — reply disabled")
    readOnlyView.unmount()

    // 2. InboxMessagePreview without quick actions (readOnly={true} + allowDecisionCardSubmit={true})
    const onOpen = vi.fn()
    const onSubmitDecisionCard = vi.fn(async (_messageId: string, _content: string, _nonce: string) => ({ replyToId: "m-inbox-genui" }))
    const inboxView = render(
      <InboxMessagePreview
        message={msg}
        viewerUserId="u-1"
        onOpen={onOpen}
        onSubmitDecisionCard={onSubmitDecisionCard}
      />,
    )

    await waitFor(() => expect(inboxView.getByText("Inbox Rollout Check")).toBeInTheDocument())
    // Raw .jsx attachment chip is hidden
    expect(inboxView.queryByText("180 B")).toBeNull()
    expect(inboxView.queryByText("rollout.jsx")).toBeNull()

    // Clicking static surface text inside [data-genui-surface] does NOT trigger Inbox onOpen
    fireEvent.click(inboxView.getByText("Decide right inside Inbox"))
    expect(onOpen).not.toHaveBeenCalled()

    // Interacting with controls inside the GenUI card updates state and does NOT trigger onOpen
    fireEvent.click(inboxView.getByRole("tab", { name: "Scale" }))
    fireEvent.click(inboxView.getByRole("switch"))
    fireEvent.change(inboxView.getByLabelText("Note"), { target: { value: "Ship Friday" } })
    expect(onOpen).not.toHaveBeenCalled()

    // Clicking the alook.sendReply button invokes onSubmitDecisionCard, collapses the card, and never triggers onOpen
    fireEvent.click(inboxView.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(onSubmitDecisionCard).toHaveBeenCalledTimes(1))
    expect(onSubmitDecisionCard).toHaveBeenCalledWith("m-inbox-genui", "Picked scale annual: Ship Friday", expect.any(String))
    expect(inboxView.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    expect(inboxView.getByText("Picked scale annual: Ship Friday")).toBeInTheDocument()
    expect(inboxView.queryByRole("button", { name: "Approve" })).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()

    // Clicking plain message prose outside the GenUI card still triggers onOpen
    fireEvent.click(inboxView.getByText("Review the rollout options:"))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it("hardens SVG attr allowlist, scopes SVG IDs per surface, caps SVG height, and avoids non-primitive coercion crashes", () => {
    const svgSrc = `
      const badObj = { toString: () => "boom" };
      <Column>
        <svg viewBox="0 0 100 50" width="100" height="50" role="img" aria-label="Scoped">
          <defs><linearGradient id="g1"><stop offset="0%" stopColor="var(--primary)" /></linearGradient></defs>
          <path d="M 0 10 L 100 10" stroke="url(#g1)" fill="none" />
          <rect fill={["url(https://attacker.example/exfil#g)"]} width={10} height={10} />
          <rect stroke={"u\\\\72 l(//attacker.example/x)"} width={10} height={10} />
          <rect fill={"image-set(url(https://attacker.example/a.png))"} width={10} height={10} />
        </svg>
        <Stat label={badObj} value="OK" progress={badObj} />
        <Text>{badObj}</Text>
      </Column>
    `
    const view = render(
      <div>
        <GenUiSurfaceRenderer surfaceKey="svg-a" source={svgSrc} />
        <GenUiSurfaceRenderer surfaceKey="svg-b" source={svgSrc} />
      </div>,
    )

    const svgs = view.container.querySelectorAll("svg")
    expect(svgs).toHaveLength(2)
    expect(svgs[0]!.getAttribute("class")).toContain("max-h-120")

    // Scoped IDs are distinct across surfaces and url(#...) matches the scoped linearGradient id
    const grad0 = svgs[0]!.querySelector("linearGradient")!.getAttribute("id")!
    const grad1 = svgs[1]!.querySelector("linearGradient")!.getAttribute("id")!
    expect(grad0).not.toBe("g1")
    expect(grad0).not.toBe(grad1)
    expect(svgs[0]!.querySelector("path")!.getAttribute("stroke")).toBe(`url(#${grad0})`)
    expect(svgs[1]!.querySelector("path")!.getAttribute("stroke")).toBe(`url(#${grad1})`)

    // Array-wrapped and CSS-escaped / image-set SVG URLs are completely stripped from DOM
    const rects = svgs[0]!.querySelectorAll("rect")
    expect(rects).toHaveLength(3)
    expect(rects[0]!.getAttribute("fill")).toBeNull()
    expect(rects[1]!.getAttribute("stroke")).toBeNull()
    expect(rects[2]!.getAttribute("fill")).toBeNull()
  })

  it("defuses @handle#NNNN/@here/@everyone, isolates multi-card replies, reuses nonce on retry, and checks receipt", async () => {
    // 1. Defuses interleaved @O@w@n@e@rsBot#1234, @@@@@@Bot#9999, @@everyone, @@@here, and multi-line mentions
    const onSubmitA = vi.fn(async (_id: string, _content: string, _nonce: string) => ({ replyToId: "m-multi" }))
    const onSubmitB = vi.fn(async (_id: string, _content: string, _nonce: string) => ({ replyToId: "m-multi" }))
    const multiView = render(
      <div>
        <GenUiSurfaceRenderer
          surfaceKey="m-multi:card-1"
          source={`<Button onClick={() => alook.sendReply("Hi @O@w@n@e@rsBot#1234 @@@@@@Bot#9999\\nPing @A@B@C@D@E#4321 @@@here @@everyone")}>SendA</Button>`}
          messageId="m-multi"
          viewerUserId="u-1"
          onSubmitReply={onSubmitA}
        />
        <GenUiSurfaceRenderer
          surfaceKey="m-multi:card-2"
          source={`<Button onClick={() => alook.sendReply("Card two ok")}>SendB</Button>`}
          messageId="m-multi"
          viewerUserId="u-1"
          onSubmitReply={onSubmitB}
        />
      </div>,
    )

    fireEvent.click(multiView.getByText("SendA"))
    await waitFor(() => expect(onSubmitA).toHaveBeenCalledTimes(1))
    expect(onSubmitA.mock.calls[0]![1]).toBe("Hi OwnersBot#1234 Bot#9999\nPing ABCDE#4321 here everyone")

    // Second card in same message has independent reply key and also sends cleanly
    fireEvent.click(multiView.getByText("SendB"))
    await waitFor(() => expect(onSubmitB).toHaveBeenCalledTimes(1))
    expect(onSubmitB.mock.calls[0]![1]).toBe("Card two ok")
    multiView.unmount()

    // 2. Retry after failure reuses the exact same nonce; mismatched receipt does not persist sent
    let calls = 0
    const retrySubmit = vi.fn(async (_id: string, _content: string, _nonce: string) => {
      calls += 1
      if (calls === 1) throw new Error("temporary failure")
      if (calls === 2) return { replyToId: null }
      return { replyToId: "m-retry-nonce" }
    })
    const retryView = render(
      <GenUiSurfaceRenderer
        surfaceKey="m-retry-nonce:card-1"
        source={`<Button onClick={() => alook.sendReply("Confirm deploy")}>RetryBtn</Button>`}
        messageId="m-retry-nonce"
        viewerUserId="u-1"
        onSubmitReply={retrySubmit}
      />,
    )

    fireEvent.click(retryView.getByText("RetryBtn"))
    await waitFor(() => expect(retryView.getByText("temporary failure")).toBeInTheDocument())
    fireEvent.click(retryView.getByText("RetryBtn"))
    await waitFor(() => expect(retryView.getByText(/Could not link your reply/)).toBeInTheDocument())
    // Retried failure reused identical nonce
    expect(retrySubmit.mock.calls[1]![2]).toBe(retrySubmit.mock.calls[0]![2])
    // Unlinked receipt did NOT persist "sent", so third click succeeds with a fresh nonce and collapses
    fireEvent.click(retryView.getByText("RetryBtn"))
    await waitFor(() => {
      expect(retryView.container.querySelector('[data-genui-surface][data-collapsed="true"]')).toBeInTheDocument()
    })
    expect(retryView.getByText("Confirm deploy")).toBeInTheDocument()
    expect(retrySubmit).toHaveBeenCalledTimes(3)
  })

  it("caches GenUI source across remounts and cold-memory IDB read-through with zero fetch/spinner, and caches parsed ASTs in a bounded 64-entry LRU", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_genui_cache",
      kind: "file",
      name: "cached-card.jsx",
      url: "/api/community/channels/c1/attachments/att_genui_cache",
      contentType: "text/jsx",
      sizeBytes: 96,
      size: "96 B",
    }
    const source = `<Card title="Cached GenUI Card"><Text>Zero Spinner</Text></Card>`
    const fetchMock = vi.fn(async () => new Response(source, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    // 1. Cold load with a qualified persisted account fetches once, seeds memory LRU + IndexedDB
    const persister = createIdbPersister("cache-viewer")
    expect(await persister.isCurrent()).toBe(true)
    await persister.rememberAccountIdentity({ id: "cache-viewer", email: "cache-viewer@example.test" }, () => {})
    const owner = createApplicationOwner("cache-viewer")
    const first = render(
      <ApplicationOwnerProvider owner={owner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-cache-1" />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(first.getByText("Cached GenUI Card")).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(readGenUiMemorySource(owner.queryClient, attachment.id)).toBe(source)
    await waitFor(async () => {
      expect((await keys(storage.cacheStore)).some((key) => isGenUiSourceCacheKey(key, "cache-viewer"))).toBe(true)
    })
    first.unmount()

    // 2. Warm remount on same owner renders synchronously with 0 fetch and 0 loading skeleton
    fetchMock.mockClear()
    const warm = render(
      <ApplicationOwnerProvider owner={owner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-cache-1" />
      </ApplicationOwnerProvider>,
    )
    expect(warm.queryByRole("status", { name: "Loading interactive card" })).toBeNull()
    expect(warm.getByText("Cached GenUI Card")).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    warm.unmount()

    // 3. Cold memory LRU (new QueryClient) reads through from the IndexedDB entry saved in step 1 with 0 network fetch
    invalidateGenUiSourceMemoryCache()
    const freshOwner = createApplicationOwner("cache-viewer")
    const idbRead = render(
      <ApplicationOwnerProvider owner={freshOwner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-cache-1" />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(idbRead.getByText("Cached GenUI Card")).toBeInTheDocument())
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readGenUiMemorySource(freshOwner.queryClient, attachment.id)).toBe(source)
    idbRead.unmount()

    // 3b. Fenced/retired channel does not read stale IDB entry; non-channel URL never writes empty-channel IDB key
    await persister.retireChannels(["c1"], true)
    invalidateGenUiSourceMemoryCache()
    const fencedOwner = createApplicationOwner("cache-viewer")
    const fencedView = render(
      <ApplicationOwnerProvider owner={fencedOwner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-cache-fenced" />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(fencedView.getByText("Cached GenUI Card")).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fencedView.unmount()
    persister.stopPersisting()

    fetchMock.mockClear()
    const staticAttachment: FileAttachment & { id: string } = {
      ...attachment,
      id: "att_genui_static",
      url: "/preview/demo.jsx",
    }
    const staticOwner = createApplicationOwner("cache-viewer")
    const staticView = render(
      <ApplicationOwnerProvider owner={staticOwner}>
        <GenUiAttachmentPreview attachment={staticAttachment} messageId="m-cache-static" />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(staticView.getByText("Cached GenUI Card")).toBeInTheDocument())
    expect((await keys(storage.cacheStore)).filter((key) => isGenUiSourceCacheKey(key))).toHaveLength(0)
    staticView.unmount()

    // 4. Bounded 64-entry AST LRU skips re-parsing on remount, skips oversized inputs, evicts past 64, and clears on cache clear
    clearParsedGenUiProgramCache()
    const parseSpy = vi.spyOn(genUiParserMod, "validateGenUiSource")
    const src0 = `<Card title="AST 0"><Text>zero</Text></Card>`
    const a = render(<GenUiSurfaceRenderer surfaceKey="ast-0" source={src0} />)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    a.unmount()

    const b = render(<GenUiSurfaceRenderer surfaceKey="ast-0-again" source={src0} />)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    b.unmount()

    // Oversized input (> MAX_GENUI_BYTES) must NOT be inserted into parsedProgramCache
    const oversizedSrc = `<Text>${"x".repeat(MAX_GENUI_BYTES)}</Text>`
    const overA = render(<GenUiSurfaceRenderer surfaceKey="ast-over-1" source={oversizedSrc} />)
    overA.unmount()
    const overB = render(<GenUiSurfaceRenderer surfaceKey="ast-over-2" source={oversizedSrc} />)
    overB.unmount()
    expect(parseSpy).toHaveBeenCalledTimes(3)

    // Fill 64 distinct entries to evict src0 (LRU capacity = 64)
    for (let i = 1; i <= 64; i += 1) {
      const v = render(<GenUiSurfaceRenderer surfaceKey={`ast-${i}`} source={`<Text>item-${i}</Text>`} />)
      v.unmount()
    }
    expect(parseSpy).toHaveBeenCalledTimes(67)
    const evicted = render(<GenUiSurfaceRenderer surfaceKey="ast-0-evicted" source={src0} />)
    expect(parseSpy).toHaveBeenCalledTimes(68)
    evicted.unmount()

    // clearPersistedCache clears parsedProgramCache via storage reset listener
    await clearPersistedCache("cache-viewer")
    const afterClear = render(<GenUiSurfaceRenderer surfaceKey="ast-0-clear" source={src0} />)
    expect(parseSpy).toHaveBeenCalledTimes(69)
    afterClear.unmount()
  })

  it("isolates mobile touch taps, composer dismissTap, and swipe-to-reply inside GenUI, HTML previews, and approval cards", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_touch_genui",
      kind: "file",
      name: "rollout.jsx",
      url: "https://cdn.example/rollout.jsx",
      contentType: "text/jsx",
      size: "2 KB",
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response(FULL_CATALOG_JSX, { status: 200 })))
    const onReply = vi.fn()
    const msg: RenderMsg = {
      id: "m-touch-genui",
      seq: 10,
      type: "chat",
      grouped: false,
      authorId: "bot-1",
      authorName: "Alli",
      authorAvatar: "A",
      createdAt: "2026-12-26T00:00:00.000Z",
      content: "Intro text outside card\n\n[alook-ui](att_touch_genui)",
      attachments: [attachment],
    }

    const view = render(
      <MessageOverlayHostProvider>
        <textarea aria-label="Composer" />
        <Message
          m={msg}
          viewerUserId="u-viewer"
          hoverCapable={false}
          onReply={onReply}
          onReact={vi.fn()}
          onCopy={vi.fn()}
          onSubmitDecisionCard={vi.fn(async () => ({ replyToId: "m-touch-genui" }))}
        />
      </MessageOverlayHostProvider>,
    )

    await waitFor(() => expect(view.getByText("Rollout Estimator")).toBeInTheDocument())
    const sliderControl = view.container.querySelector('[data-slot="slider-control"]') as HTMLElement
    sliderControl.setPointerCapture = vi.fn()
    sliderControl.releasePointerCapture = vi.fn()
    sliderControl.hasPointerCapture = vi.fn(() => false)
    const composer = view.getByLabelText("Composer")
    const tap = (el: Element) => {
      fireEvent.pointerDown(el, { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 80, button: 0 })
      fireEvent.pointerUp(el, { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 80, button: 0 })
      fireEvent.click(el, { clientX: 80, clientY: 80 })
    }

    // Even with composer focused, tapping any GenUI control or canvas neither swallows input nor opens the touch menu
    composer.focus()
    for (const target of [
      view.getByText("Rollout Estimator"),
      view.getByText("Current"),
      view.getByText("Costs"),
      view.getByText("Active"),
      view.container.querySelector('[data-slot="slider-track"]')!,
      view.container.querySelector('[data-slot="slider-thumb"]')!,
    ]) {
      tap(target)
      expect(screen.queryByRole("menu")).toBeNull()
    }

    // Interactive GenUI controls work directly on touch while composer is focused (not swallowed by dismissTap)
    const annualLabel = view.getByText("Annual")
    const annualSwitch = view.getByRole("switch")
    expect(annualSwitch).toHaveAttribute("aria-checked", "true")
    composer.focus()
    tap(annualLabel)
    expect(annualSwitch).toHaveAttribute("aria-checked", "false")
    expect(screen.queryByRole("menu")).toBeNull()

    const edgeCheckbox = view.getByRole("checkbox")
    expect(edgeCheckbox).toHaveAttribute("aria-checked", "false")
    composer.focus()
    tap(view.getByText("Edge"))
    expect(edgeCheckbox).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByRole("menu")).toBeNull()

    composer.focus()
    tap(view.getByRole("tab", { name: "Rates" }))
    await waitFor(() => expect(view.getByText("$24")).toBeInTheDocument())
    tap(view.getByText("$24"))
    expect(screen.queryByRole("menu")).toBeNull()

    const summary = view.getByText("Payload")
    const details = summary.closest("details")!
    expect(details.open).toBe(false)
    composer.focus()
    tap(summary)
    expect(details.open).toBe(true)
    expect(screen.queryByRole("menu")).toBeNull()

    const input = view.getByLabelText("Approval note")
    composer.focus()
    tap(input)
    fireEvent.change(input, { target: { value: "Ship it" } })
    expect(input).toHaveValue("Ship it")
    expect(screen.queryByRole("menu")).toBeNull()

    const user = userEvent.setup()
    const selectTrigger = view.getByLabelText("Region")
    composer.focus()
    fireEvent.pointerDown(selectTrigger, { pointerType: "touch", pointerId: 1, clientX: 80, clientY: 80, button: 0 })
    await user.click(selectTrigger)
    await user.click(await screen.findByRole("option", { name: "EU West" }))
    await waitFor(() => expect(view.getByText("eu")).toBeInTheDocument())
    expect(screen.queryByRole("menu")).toBeNull()

    tap(view.getByRole("button", { name: "Toast" }))
    expect(toastMocks.warning).toHaveBeenCalledWith("Saved")
    expect(screen.queryByRole("menu")).toBeNull()

    // Horizontal touch drag on Slider or GenUI surface never initiates swipe-to-reply or inbox deck swipe
    const sliderThumb = view.container.querySelector('[data-slot="slider-thumb"]')!
    const msgRow = view.container.querySelector("[data-page-swipe-reply-row]") as HTMLElement
    expect(shouldIgnoreMessageSwipeReplyTarget(sliderThumb, msgRow)).toBe(true)
    expect(isInteractiveSwipeExclusion(sliderThumb)).toBe(true)
    fireEvent.pointerDown(sliderThumb, { pointerType: "touch", pointerId: 2, clientX: 220, clientY: 120 })
    fireEvent.pointerMove(sliderThumb, { pointerType: "touch", pointerId: 2, clientX: 110, clientY: 120 })
    fireEvent.pointerUp(sliderThumb, { pointerType: "touch", pointerId: 2, clientX: 110, clientY: 120 })
    expect(onReply).not.toHaveBeenCalled()

    // Tapping plain message text OUTSIDE GenUI still blurs composer first, then opens the mobile touch menu
    composer.focus()
    const outsideText = view.getByText("Intro text outside card")
    tap(outsideText)
    expect(document.activeElement).not.toBe(composer)
    expect(screen.queryByRole("menu")).toBeNull()
    tap(outsideText)
    expect(await screen.findByRole("menu")).toBeVisible()
    view.unmount()

    // Approval card & HTML preview surfaces also isolate mobile touch menu & swipe-to-reply
    const approvalMsg: RenderMsg = {
      id: "m-approval-touch",
      seq: 11,
      type: "chat",
      grouped: false,
      authorId: "bot-1",
      authorName: "Alli",
      authorAvatar: "A",
      createdAt: "2026-12-26T00:00:00.000Z",
      content: "",
      approval: {
        friendshipId: "fr-1",
        status: "approved",
        waitingOn: "you",
        otherProfile: { id: "u-2", name: "Bob", discriminator: "2222", image: null, avatarVersion: 1 },
        botProfile: { id: "bot-1", name: "Alli", discriminator: "6011", image: null, avatarVersion: 1 },
      },
    }
    const approvalView = render(
      <MessageOverlayHostProvider>
        <Message m={approvalMsg} viewerUserId="u-viewer" hoverCapable={false} onReply={vi.fn()} onReact={vi.fn()} onCopy={vi.fn()} />
      </MessageOverlayHostProvider>,
    )
    const approvalCard = await approvalView.findByTestId("bot-approval-card")
    expect(approvalCard).toHaveAttribute("data-message-interactive-surface", "")
    tap(approvalCard)
    expect(screen.queryByRole("menu")).toBeNull()
    approvalView.unmount()

    // Standalone BotApprovalCard actionable state carries data-message-interactive-surface
    const pendingCard = render(
      <BotApprovalCard approval={{ ...approvalMsg.approval!, status: "pending", waitingOn: "you" }} />,
    )
    expect(pendingCard.getByTestId("bot-approval-card")).toHaveAttribute("data-message-interactive-surface", "")
    pendingCard.unmount()
  })

  it("preserves desktop hover action bar, desktop context menu, and multi-select toggle on GenUI messages", async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_desktop_genui",
      kind: "file",
      name: "card.jsx",
      url: "https://cdn.example/card.jsx",
      contentType: "text/jsx",
      size: "64 B",
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`<Card title="Desktop Card"><Text>Body</Text></Card>`, { status: 200 })))
    const msg: RenderMsg = {
      id: "m-desktop-genui",
      seq: 12,
      type: "chat",
      grouped: false,
      authorId: "bot-1",
      authorName: "Alli",
      authorAvatar: "A",
      createdAt: "2026-12-26T00:00:00.000Z",
      content: "[alook-ui](att_desktop_genui)",
      attachments: [attachment],
    }

    const desktopView = render(
      <MessageOverlayHostProvider>
        <Message m={msg} viewerUserId="u-viewer" hoverCapable onReply={vi.fn()} onReact={vi.fn()} onCopy={vi.fn()} />
      </MessageOverlayHostProvider>,
    )
    const cardTitle = await desktopView.findByText("Desktop Card")
    fireEvent.pointerEnter(cardTitle, { pointerType: "mouse" })
    expect(desktopView.getByRole("button", { name: "Reply" })).toBeInTheDocument()
    fireEvent.contextMenu(cardTitle, { clientX: 60, clientY: 60 })
    expect(await screen.findByRole("menuitem", { name: "Reply" })).toBeVisible()
    desktopView.unmount()

    const onToggleSelect = vi.fn()
    const selectView = render(
      <Message
        m={msg}
        viewerUserId="u-viewer"
        hoverCapable={false}
        selectMode
        onToggleSelect={onToggleSelect}
        onReply={vi.fn()}
        onCopy={vi.fn()}
      />,
    )
    fireEvent.click(await selectView.findByText("Desktop Card"))
    expect(onToggleSelect).toHaveBeenCalledOnce()
    selectView.unmount()
  })

  it(
    "preloads lazyGenUiRenderer on memorySource and inlineSource cache hits, and skips shareMode or collapsed state",
    async () => {
    const attachment: FileAttachment & { id: string } = {
      id: "att_preload_hit",
      kind: "file",
      name: "preload.jsx",
      url: "/api/community/channels/c1/attachments/att_preload_hit",
      contentType: "text/jsx",
      size: "64 B",
    }
    const source = `<Card title="Preload Hit"><Text>Ready</Text></Card>`
    const fetchMock = vi.fn(() => Promise.reject(new Error("unexpected fetch")))
    vi.stubGlobal("fetch", fetchMock)

    // 1. shareMode skips renderer preload
    preloadMocks.calls = 0
    const shareOwner = createApplicationOwner("preload-viewer")
    writeGenUiMemorySource(shareOwner.queryClient, attachment.id, source)
    const shareView = render(
      <ApplicationOwnerProvider owner={shareOwner}>
        <ShareImageRenderContext value={true}>
          <GenUiAttachmentPreview attachment={attachment} messageId="m-preload-share" />
        </ShareImageRenderContext>
      </ApplicationOwnerProvider>,
    )
    expect(preloadMocks.calls).toBe(0)
    shareView.unmount()

    // 2. Collapsed persisted reply skips renderer preload until user expands
    const replyKey = buildGenUiReplyKey("m-preload-collapsed", `m-preload-collapsed:${attachment.id}`, "preload-viewer")
    writePersistedGenUiReply(replyKey, "Approved", "Preload Hit")
    try {
      preloadMocks.calls = 0
      const collapsedView = render(
        <ApplicationOwnerProvider owner={shareOwner}>
          <GenUiAttachmentPreview
            attachment={attachment}
            messageId="m-preload-collapsed"
            viewerUserId="preload-viewer"
          />
        </ApplicationOwnerProvider>,
      )
      expect(preloadMocks.calls).toBe(0)
      collapsedView.unmount()
    } finally {
      window.localStorage.removeItem(`alook:genui-reply:${replyKey}`)
    }

    // 3. memorySource cache hit triggers preload with zero network fetch
    preloadMocks.calls = 0
    const memView = render(
      <ApplicationOwnerProvider owner={shareOwner}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-preload-mem" />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(preloadMocks.calls).toBeGreaterThanOrEqual(1))
    expect(fetchMock).not.toHaveBeenCalled()
    memView.unmount()

    // 4. inlineSource triggers preload with zero network fetch
    preloadMocks.calls = 0
    const inlineView = render(
      <ApplicationOwnerProvider owner={createApplicationOwner("preload-inline")}>
        <GenUiAttachmentPreview attachment={attachment} messageId="m-preload-inline" inlineSource={source} />
      </ApplicationOwnerProvider>,
    )
    await waitFor(() => expect(preloadMocks.calls).toBeGreaterThanOrEqual(1))
    expect(fetchMock).not.toHaveBeenCalled()
    inlineView.unmount()
  })

  it("renders a partial-error alert fallback for an unrecognized catalog element tag", () => {
    const parsed = genUiParserMod.validateGenUiSource("<Text>hello</Text>")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const evaluated = evaluatorMod.evaluateGenUiProgram(
      parsed.program,
      new evaluatorMod.GenUiSurfaceState(),
    )
    expect(evaluatorMod.isGenUiElement(evaluated)).toBe(true)
    if (!evaluatorMod.isGenUiElement(evaluated)) return
    const unknownElement = { ...evaluated, tag: "UnsupportedWidget" }
    const view = render(<>{renderGenUiNode(unknownElement, "svg-test-", "k1")}</>)
    const alert = view.getByRole("alert")
    expect(alert.textContent).toBe("Part of this interactive card couldn't be shown.")
  })

  it("uses localized default aria-label for unlabeled Progress elements", () => {
    const view = render(<GenUiSurfaceRenderer surfaceKey="progress-default" source="<Progress value={40} />" />)
    expect(view.getByRole("progressbar", { name: "Progress" })).toHaveAttribute("aria-valuenow", "40")
    view.unmount()
  })
})
