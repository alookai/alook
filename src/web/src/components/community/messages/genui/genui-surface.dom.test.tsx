import { afterEach, describe, expect, it, vi } from "vitest"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import * as evaluatorMod from "@/lib/community/genui/evaluator"
import type { FileAttachment, RenderMsg } from "@/lib/community/models/message"
import { Message } from "../message"
import { GenUiAttachmentPreview } from "./genui-attachment-preview"
import { GenUiSurfaceRenderer } from "./genui-surface-renderer"

const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: toastMocks }))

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
          <stop offset="0%" style="stop-color: var(--primary); stop-opacity: 1" />
          <stop offset="100%" style={{ stopColor: "var(--approval-pass)", stopOpacity: 0.8 }} />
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
        <Table.Row header>
          <Table.Cell>Tier</Table.Cell>
          <Table.Cell align="right">Cost</Table.Cell>
        </Table.Row>
        <Table.Row>
          <Table.Cell>Team</Table.Cell>
          <Table.Cell align="right" mono>$24</Table.Cell>
        </Table.Row>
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

afterEach(() => {
  window.localStorage.clear()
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

    fireEvent.click(view.getByText("Toast"))
    expect(toastMocks.warning).toHaveBeenCalledWith("Saved")

    // Interactive sendReply strips @everyone, invokes callback once, and persists sent state
    fireEvent.click(view.getByText("Send"))
    await waitFor(() => expect(onSubmitReply).toHaveBeenCalledTimes(1))
    expect(onSubmitReply.mock.calls[0]![0]).toBe("msg-1")
    expect(onSubmitReply.mock.calls[0]![1]).toBe("Approved everyone team 12 Ship it")
    expect(view.getByText("Replied: Approved everyone team 12 Ship it")).toBeInTheDocument()

    // Second click is blocked by persisted reply guard
    fireEvent.click(view.getByText("Send"))
    expect(onSubmitReply).toHaveBeenCalledTimes(1)
    expect(toastMocks.info).toHaveBeenCalledWith("Already replied to this card")

    // Remounting restores persisted "Replied:" confirmation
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
    expect(remounted.getByText("Replied: Approved everyone team 12 Ship it")).toBeInTheDocument()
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
      <GenUiSurfaceRenderer surfaceKey="memo-1" source={src} messageId="m-memo" readOnly={true} />,
    )
    expect(evalSpy).toHaveBeenCalledTimes(1)

    // Identical props re-render should NOT re-evaluate the AST
    view.rerender(<GenUiSurfaceRenderer surfaceKey="memo-1" source={src} messageId="m-memo" readOnly={true} />)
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
    expect(syntax.getByText("Interactive card couldn’t parse")).toBeInTheDocument()
    syntax.unmount()

    const oom = render(<GenUiSurfaceRenderer surfaceKey="err-2" source='const s = "a".repeat(1e7); <Text>{s}</Text>' />)
    expect(oom.getByText("Interactive card stopped")).toBeInTheDocument()
    expect(oom.container.textContent).toContain("String.repeat output exceeds")
    oom.unmount()

    const badSvg = render(<GenUiSurfaceRenderer surfaceKey="err-3" source='<svg><foreignObject /></svg>' />)
    expect(badSvg.container.textContent).toContain("Disallowed SVG element <foreignObject>")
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
    expect(evtView.getByText("Action error")).toBeInTheDocument()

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
    await waitFor(() => expect(retryView.getByText(/HTTP 500/)).toBeInTheDocument())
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
  })
})
