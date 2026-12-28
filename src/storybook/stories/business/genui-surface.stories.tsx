import { useEffect, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, within } from "storybook/test"
import { http, HttpResponse } from "msw"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { Message } from "@/components/community/messages/message"
import { MessageOverlayHostProvider } from "@/components/community/messages/message-overlay-host"
import {
  buildGenUiReplyKey,
  writePersistedGenUiReply,
} from "@/components/community/messages/genui/genui-collapsed-card"
import type { FileAttachment, RenderMsg } from "@/lib/community/models/message"

const ESTIMATOR_JSX = `
const [plan, setPlan] = useState("team");
const [seats, setSeats] = useState(12);
const [annual, setAnnual] = useState(true);
const [tab, setTab] = useState("compare");
const [addons, setAddons] = useState(["edge"]);

const selectedAddons = new Set(addons);
const toggleAddon = (id) => {
  setAddons(selectedAddons.has(id) ? addons.filter((x) => x !== id) : [...addons, id]);
};

const rate = plan === "starter" ? 15 : plan === "team" ? 24 : plan === "scale" ? 42 : 68;
const discount = annual ? 0.85 : 1;
const addonCost = (selectedAddons.has("edge") ? 20 : 0) + (selectedAddons.has("audit") ? 35 : 0);
const monthly = Math.round(seats * rate * discount) + addonCost;
const yearly = monthly * 12;
const savings = annual ? Math.round(seats * rate * 0.15 * 12) : 0;
const capacityPct = Math.round((seats / 40) * 100);
const arcLen = 157;
const arcOffset = Math.round(arcLen * (1 - capacityPct / 100));

const tiers = [
  { tier: "Starter", cost: Math.round(seats * 15 * discount) + addonCost },
  { tier: "Team", cost: Math.round(seats * 24 * discount) + addonCost },
  { tier: "Scale", cost: Math.round(seats * 42 * discount) + addonCost },
  { tier: "Enterprise", cost: Math.round(seats * 68 * discount) + addonCost },
];

function CapacityGauge({ pct, seatsCount, offset }) {
  return (
    <Card tone="subtle" title="Live capacity gauge" subtitle="Declarative SVG updated by the seat slider">
      <Row justify="between">
        <svg viewBox="0 0 140 82" width="140" height="82" role="img" aria-label={\`Seat capacity \${pct}%\`}>
          <defs>
            <linearGradient id="capGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--primary)" />
              <stop offset="100%" stopColor="var(--approval-pass)" />
            </linearGradient>
          </defs>
          <path d="M 20 68 A 50 50 0 0 1 120 68" fill="none" stroke="var(--border)" strokeWidth="10" strokeLinecap="round" />
          <path d="M 20 68 A 50 50 0 0 1 120 68" fill="none" stroke="url(#capGrad)" strokeWidth="10" strokeLinecap="round" strokeDasharray="157" strokeDashoffset={offset} />
          <text x="70" y="56" textAnchor="middle" fontSize="20" fontWeight="700" fill="currentColor">{pct}%</text>
          <text x="70" y="72" textAnchor="middle" fontSize="10" fill="var(--muted-foreground)">{seatsCount} / 40 seats</text>
        </svg>
        <Column gap="xs" align="start">
          <Text size="sm" weight="semibold">Headroom: {40 - seatsCount} seats</Text>
          <Text size="xs" tone="muted">Live SVG capacity arc updates as you adjust seats.</Text>
          <Badge tone={pct >= 75 ? "warning" : "success"}>{pct >= 75 ? "Near cap" : "Healthy headroom"}</Badge>
        </Column>
      </Row>
    </Card>
  );
}

function TierOption({ title, bullets, pct, tone }) {
  return (
    <Card tone="subtle" title={title}>
      <ul>
        {bullets.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
      <Progress value={pct} max={100} tone={tone} />
    </Card>
  );
}

const planLabel = plan === "starter" ? "Starter" : plan === "team" ? "Team" : plan === "scale" ? "Scale" : "Enterprise";
const summary = \`Approved \${planLabel} plan · \${seats} seats · \${annual ? "Annual" : "Monthly"} ($\${monthly}/mo, $\${yearly}/yr)\`;

<Card title="Workspace plan estimator" subtitle="Tune seats, add-ons & billing cycle, then send your decision directly">
  <Row justify="between">
    <SegmentedControl
      value={plan}
      options={[
        { value: "starter", label: "Starter" },
        { value: "team", label: "Team" },
        { value: "scale", label: "Scale" },
        { value: "enterprise", label: "Enterprise" },
      ]}
      onChange={setPlan}
    />
    <Row gap="xs">
      <Badge tone="primary">{planLabel}</Badge>
      {annual ? <Badge tone="success">Save 15%</Badge> : <Badge tone="warning">Monthly</Badge>}
    </Row>
  </Row>

  <Slider label="Active seats" value={seats} min={4} max={40} step={2} unit=" seats" onChange={setSeats} />
  <Row gap="lg">
    <Switch label="Annual billing (15% off)" checked={annual} onChange={setAnnual} />
    <Checkbox label="Edge sync (+$20)" checked={selectedAddons.has("edge")} onChange={() => toggleAddon("edge")} />
    <Checkbox label="Audit export (+$35)" checked={selectedAddons.has("audit")} onChange={() => toggleAddon("audit")} />
  </Row>

  <Grid cols={3}>
    <Stat label="Monthly total" value={\`$\${monthly.toLocaleString()}\`} caption={\`$\${Math.round(rate * discount)}/seat\`} />
    <Stat label="Annual total" value={\`$\${yearly.toLocaleString()}\`} caption={annual ? \`Saves $\${savings.toLocaleString()}/yr\` : "No annual discount"} />
    <Stat label="Seat capacity" value={\`\${capacityPct}%\`} progress={seats} max={40} tone="primary" />
  </Grid>

  <CapacityGauge pct={capacityPct} seatsCount={seats} offset={arcOffset} />

  <Tabs value={tab} onChange={setTab}>
    <Tab value="compare" label="Comparison">
      <Grid cols={2}>
        <TierOption
          title="Recommended: Team"
          bullets={[
            <span><strong>Shared roster</strong> with up to <code>32</code> parallel runs per machine</span>,
            <span>Priority edge sync across all connected devices</span>,
          ]}
          pct={82}
          tone="success"
        />
        <TierOption
          title="Scale option"
          bullets={[
            <span><strong>Dedicated SSO</strong> and granular retention policies</span>,
            <span>Scheduled CSV/JSON compliance exports</span>,
          ]}
          pct={100}
          tone="primary"
        />
      </Grid>
      <BarChart label="Monthly cost by tier" data={tiers} xKey="tier" yKey="cost" valuePrefix="$" />
    </Tab>
    <Tab value="breakdown" label="Rate table">
      <Table>
        <TableRow header>
          <TableCell>Tier</TableCell>
          <TableCell align="right">Per seat</TableCell>
          <TableCell align="right">Monthly</TableCell>
          <TableCell>Status</TableCell>
        </TableRow>
        <TableRow>
          <TableCell>Starter</TableCell>
          <TableCell align="right" mono>$15</TableCell>
          <TableCell align="right" mono>{\`$\${Math.round(seats * 15 * discount) + addonCost}\`}</TableCell>
          <TableCell><Badge tone="neutral">Basic</Badge></TableCell>
        </TableRow>
        <TableRow>
          <TableCell>Team</TableCell>
          <TableCell align="right" mono>$24</TableCell>
          <TableCell align="right" mono>{\`$\${Math.round(seats * 24 * discount) + addonCost}\`}</TableCell>
          <TableCell><Badge tone="success">Popular</Badge></TableCell>
        </TableRow>
        <TableRow>
          <TableCell>Scale</TableCell>
          <TableCell align="right" mono>$42</TableCell>
          <TableCell align="right" mono>{\`$\${Math.round(seats * 42 * discount) + addonCost}\`}</TableCell>
          <TableCell><Badge tone="primary">Growth</Badge></TableCell>
        </TableRow>
      </Table>
    </Tab>
  </Tabs>

  <Details title="Payload preview">
    <Code>{summary}</Code>
  </Details>

  <Separator />

  <Row justify="between">
    <Text size="xs" tone="muted">Clicks send a reply attached to this message</Text>
    <Row gap="sm">
      <Button variant="ghost" size="sm" onClick={() => alook.copy(summary)}>Copy summary</Button>
      <Button variant="primary" size="sm" onClick={() => alook.sendReply(summary)}>Send proposal</Button>
    </Row>
  </Row>
</Card>
`

const OOM_GUARD_JSX = `
const huge = "x".repeat(1e8);
<Card title="Unreachable">{huge}</Card>
`

const LOOP_REJECTED_JSX = `
function spin() {
  while (true) { return 1; }
}
<Card title="Loop">{spin()}</Card>
`

const SYNTAX_ERROR_JSX = `
const [x, setX] = useState(1);
<Card title="Broken"
`

const ESTIMATOR_ATTACHMENT: FileAttachment = {
  id: "story-genui-estimator",
  kind: "file",
  name: "plan-estimator.jsx",
  url: "/preview/genui-estimator.jsx",
  size: "3 KB",
  contentType: "text/jsx",
}

const OOM_ATTACHMENT: FileAttachment = {
  id: "story-genui-oom",
  kind: "file",
  name: "oom-guard.jsx",
  url: "/preview/genui-oom-guard.jsx",
  size: "1 KB",
  contentType: "text/jsx",
}

const LOOP_ATTACHMENT: FileAttachment = {
  id: "story-genui-loop",
  kind: "file",
  name: "loop-rejected.jsx",
  url: "/preview/genui-loop-rejected.jsx",
  size: "1 KB",
  contentType: "text/jsx",
}

const SYNTAX_ATTACHMENT: FileAttachment = {
  id: "story-genui-syntax",
  kind: "file",
  name: "syntax-error.jsx",
  url: "/preview/genui-syntax-error.jsx",
  size: "1 KB",
  contentType: "text/jsx",
}

const SUBMITTED_REPLY_TEXT = "Approved Team plan · 12 seats · Annual ($265/mo, $3180/yr)"

function GenUiMessageDemo({
  narrow = false,
  includeAnsweredDecisionCard = false,
  messageId = "story-genui-msg-1",
  preSubmittedReply,
}: {
  narrow?: boolean
  includeAnsweredDecisionCard?: boolean
  messageId?: string
  preSubmittedReply?: { text: string; title: string }
}) {
  const replyKey = buildGenUiReplyKey(messageId, `${messageId}:${ESTIMATOR_ATTACHMENT.id}`, "demo-gus")
  useState(() => {
    if (preSubmittedReply) {
      writePersistedGenUiReply(replyKey, preSubmittedReply.text, preSubmittedReply.title)
    }
    return true
  })
  useEffect(() => {
    if (!preSubmittedReply) return
    writePersistedGenUiReply(replyKey, preSubmittedReply.text, preSubmittedReply.title)
    return () => {
      try {
        window.localStorage.removeItem(`alook:genui-reply:${replyKey}`)
      } catch {
        // Ignore storage errors in restricted environments.
      }
    }
  }, [preSubmittedReply, replyKey])

  const [replies, setReplies] = useState<Array<{ id: string; text: string }>>(() =>
    preSubmittedReply ? [{ id: `${messageId}-reply`, text: preSubmittedReply.text }] : [],
  )
  const decisionMessage: RenderMsg = {
    id: "story-decision-answered-1",
    type: "chat",
    seq: 41,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    createdAt: "2026-12-23T10:12:00.000Z",
    content: "@gus#1813 Confirm rollout timing and platforms",
    decisionCard: ANSWERED_DECISION_CARD,
    grouped: false,
  }
  const message: RenderMsg = {
    id: messageId,
    type: "chat",
    seq: 42,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    createdAt: "2026-12-23T10:15:00.000Z",
    content:
      "Put together an interactive estimator for the rollout — pick the tier and seat count below:\n\n"
      + "[alook-ui](story-genui-estimator)",
    attachments: [ESTIMATOR_ATTACHMENT],
    grouped: false,
  }

  return (
    <MessageOverlayHostProvider>
      <div
        data-genui-story-shell=""
        className={
          narrow
            ? "mx-auto w-97.5 max-w-full bg-background px-4 py-3"
            : "mx-auto max-w-185 bg-background px-5 py-4"
        }
      >
        <div className="flex flex-col gap-3">
          {includeAnsweredDecisionCard && (
            <Message
              m={decisionMessage}
              viewerUserId="demo-gus"
              hoverCapable={!narrow}
              onReply={() => {}}
              onReact={() => {}}
              onCopy={() => {}}
              onSubmitDecisionCard={async (targetId) => ({ replyToId: targetId })}
            />
          )}
          <Message
            m={message}
            viewerUserId="demo-gus"
            hoverCapable={!narrow}
            onReply={() => {}}
            onReact={() => {}}
            onCopy={() => {}}
            onSubmitDecisionCard={async (targetId, content) => {
              setReplies((prev) => [...prev, { id: `reply-${prev.length + 1}`, text: content }])
              return { replyToId: targetId }
            }}
          />
          {replies.map((reply) => (
            <Message
              key={reply.id}
              m={{
                id: reply.id,
                type: "chat",
                authorId: "demo-gus",
                authorName: "Gus",
                authorAvatar: "G",
                createdAt: "2026-12-23T10:16:00.000Z",
                content: reply.text,
                replyTo: { id: message.id, authorName: "Alli", text: "Interactive card" },
                grouped: false,
              }}
              viewerUserId="demo-gus"
            />
          ))}
        </div>
      </div>
    </MessageOverlayHostProvider>
  )
}

function GenUiDiagnosticsDemo() {
  return (
    <div data-genui-diagnostics-shell="" className="mx-auto flex max-w-185 flex-col gap-4 bg-background px-5 py-4">
      <Message
        m={{
          id: "story-genui-msg-oom",
          type: "chat",
          authorId: "demo-alli",
          authorName: "Alli",
          authorAvatar: "A",
          createdAt: "2026-12-23T10:20:00.000Z",
          content: "64 KiB string OOM guard stops `\"x\".repeat(1e8)` in 1 step:\n\n[alook-ui](story-genui-oom)",
          attachments: [OOM_ATTACHMENT],
          grouped: false,
        }}
      />
      <Message
        m={{
          id: "story-genui-msg-loop",
          type: "chat",
          authorId: "demo-alli",
          authorName: "Alli",
          authorAvatar: "A",
          createdAt: "2026-12-23T10:21:00.000Z",
          content: "Grammar-level loop guard rejects `while`/`for` with a fix hint:\n\n[alook-ui](story-genui-loop)",
          attachments: [LOOP_ATTACHMENT],
          grouped: false,
        }}
      />
      <Message
        m={{
          id: "story-genui-msg-syntax",
          type: "chat",
          authorId: "demo-alli",
          authorName: "Alli",
          authorAvatar: "A",
          createdAt: "2026-12-23T10:22:00.000Z",
          content: "Clean single-coordinate parse error on malformed JSX:\n\n[alook-ui](story-genui-syntax)",
          attachments: [SYNTAX_ATTACHMENT],
          grouped: false,
        }}
      />
    </div>
  )
}

const genUiHandlers = [
  http.get("*/preview/genui-estimator.jsx", () => new HttpResponse(ESTIMATOR_JSX, { headers: { "Content-Type": "text/jsx; charset=utf-8" } })),
  http.get("*/preview/genui-oom-guard.jsx", () => new HttpResponse(OOM_GUARD_JSX, { headers: { "Content-Type": "text/jsx; charset=utf-8" } })),
  http.get("*/preview/genui-loop-rejected.jsx", () => new HttpResponse(LOOP_REJECTED_JSX, { headers: { "Content-Type": "text/jsx; charset=utf-8" } })),
  http.get("*/preview/genui-syntax-error.jsx", () => new HttpResponse(SYNTAX_ERROR_JSX, { headers: { "Content-Type": "text/jsx; charset=utf-8" } })),
]

const meta = {
  title: "Web/Business/GenUI interactive surface",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: genUiHandlers },
    docs: {
      description: {
        component:
          "Native zero-eval Alook GenUI surfaces injected via `--ui` / `[alook-ui](attachment-id)` inside real Alook messages, backed by shared acorn + acorn-jsx validation/evaluation and real `@/components/ui/*` Technostalgia components.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const ANSWERED_DECISION_CARD = {
  ...buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Confirm rollout timing and platforms",
      questions: [
        {
          id: "timing",
          header: "Timing",
          question: "When should we publish the draft?",
          options: [
            { id: "today", label: "Today", description: "Publish in this release.", recommended: true },
            { id: "next_week", label: "Next week", description: "Wait for the next release." },
          ],
        },
      ],
    }),
    [{ userId: "demo-gus", handle: "gus#1813" }],
  ),
  respondedUserIds: ["demo-gus"],
}

export const EstimatorInMessage: Story = {
  render: () => <GenUiMessageDemo />,
}

export const MobileEstimator: Story = {
  render: () => <GenUiMessageDemo narrow />,
}

const PRE_SUBMITTED = { title: "Workspace plan estimator", text: SUBMITTED_REPLY_TEXT }

export const SubmittedBesideDecisionCard: Story = {
  render: () => (
    <GenUiMessageDemo
      includeAnsweredDecisionCard
      messageId="story-genui-msg-submitted"
      preSubmittedReply={PRE_SUBMITTED}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const collapsed = canvasElement.querySelector('[data-genui-surface][data-collapsed="true"]')
    await expect(collapsed).not.toBeNull()
    const showBtn = collapsed!.querySelector("[data-genui-toggle]") as HTMLElement
    await userEvent.click(showBtn)
    const hideBtn = await canvas.findByRole("button", { name: "Collapse Workspace plan estimator" })
    await expect(canvasElement.querySelector("[data-genui-review-bar]")).not.toBeNull()
    await expect(canvas.queryByRole("button", { name: "Send proposal" })).toBeNull()
    await userEvent.click(hideBtn)
    await expect(canvasElement.querySelector('[data-genui-surface][data-collapsed="true"]')).not.toBeNull()
  },
}

export const MobileSubmittedBesideDecisionCard: Story = {
  render: () => (
    <GenUiMessageDemo
      narrow
      includeAnsweredDecisionCard
      messageId="story-genui-msg-submitted-mobile"
      preSubmittedReply={PRE_SUBMITTED}
    />
  ),
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('[data-genui-surface][data-collapsed="true"]')).not.toBeNull()
  },
}

export const ExpandedReviewInMessage: Story = {
  render: () => (
    <GenUiMessageDemo
      includeAnsweredDecisionCard
      messageId="story-genui-msg-review"
      preSubmittedReply={PRE_SUBMITTED}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const collapsed = canvasElement.querySelector('[data-genui-surface][data-collapsed="true"]')
    await expect(collapsed).not.toBeNull()
    await userEvent.click(collapsed!.querySelector("[data-genui-toggle]") as HTMLElement)
    await canvas.findByRole("button", { name: "Collapse Workspace plan estimator" })
    await expect(canvasElement.querySelector("[data-genui-review-bar]")).not.toBeNull()
    await expect(canvas.queryByRole("button", { name: "Send proposal" })).toBeNull()
  },
}

export const ErrorAndBudgetDiagnostics: Story = {
  render: () => <GenUiDiagnosticsDemo />,
}
