import { describe, expect, it, vi } from "vitest"
import type { EmailSendApprovalEmbed } from "@alook/shared"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { EmailSendApprovalCard } from "./email-send-approval-card"

function makeEmbed(overrides?: Partial<EmailSendApprovalEmbed>): EmailSendApprovalEmbed {
  return {
    kind: "email_send_approval",
    botId: "bot-1",
    approvalId: "emap_1",
    triggerId: "bwh_gm_1",
    accountEmail: "owner@gmail.com",
    digest: "a".repeat(64),
    expiresAt: "2026-12-22T09:00:00.000Z",
    status: "pending",
    decidedAt: null,
    summary: {
      to: ["alice@example.com"],
      cc: ["ops@example.com"],
      bcc: [],
      subject: "Re: Q2 launch checklist",
      attachmentCount: 2,
      attachments: [
        { filename: "q2-launch-checklist.pdf", contentType: "application/pdf", size: 145_408 },
        { filename: "rollout-timeline.csv", contentType: "text/csv", size: 18_432 },
      ],
      snippet: "Hi Alice, here is the launch summary preview...",
      bodyTruncated: true,
      bodyCharLength: 2_450,
    },
    ...overrides,
  }
}

describe("EmailSendApprovalCard", () => {
  it("renders truncation warning with total char count and real attachment filenames/sizes when bodyTruncated is true", () => {
    const view = render(<EmailSendApprovalCard embed={makeEmbed()} botName="Maia" canDecide />)
    expect(view.getByText(/Preview truncated — 2,450 chars total/)).toBeInTheDocument()
    expect(view.getByText("q2-launch-checklist.pdf")).toBeInTheDocument()
    expect(view.getByText("142 KB")).toBeInTheDocument()
    expect(view.getByText("rollout-timeline.csv")).toBeInTheDocument()
    expect(view.getByText("18 KB")).toBeInTheDocument()
    expect(view.getByTestId(tid.emailSendApprove)).toBeInTheDocument()
    expect(view.getByTestId(tid.emailSendDecline)).toBeInTheDocument()
  })

  it("hides truncation warning when bodyTruncated is false and forwards approve/reject decisions", async () => {
    const onDecision = vi.fn(async () => undefined)
    const embed = makeEmbed({
      summary: {
        ...makeEmbed().summary,
        bodyTruncated: false,
        bodyCharLength: 47,
        attachmentCount: 0,
        attachments: [],
      },
    })
    const view = render(
      <EmailSendApprovalCard embed={embed} botName="Maia" canDecide onDecision={onDecision} />,
    )
    expect(view.queryByText(/Preview truncated/)).toBeNull()

    fireEvent.click(view.getByTestId(tid.emailSendApprove))
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("approve"))

    fireEvent.click(view.getByTestId(tid.emailSendDecline))
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("reject"))
  })

  it("hides decision buttons when canDecide is false", () => {
    const view = render(<EmailSendApprovalCard embed={makeEmbed()} botName="Maia" canDecide={false} />)
    expect(view.queryByTestId(tid.emailSendApprove)).toBeNull()
    expect(view.queryByTestId(tid.emailSendDecline)).toBeNull()
    expect(view.getByText(/Waiting for your owner's decision/)).toBeInTheDocument()
  })
})
