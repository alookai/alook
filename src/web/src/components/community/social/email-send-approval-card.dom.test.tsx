import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import type { EmailSendApprovalEmbed } from "@alook/shared"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  publishFields: vi.fn(),
}))

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    apiFetch: mocks.request,
  }
})

vi.mock("@/lib/community-db/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/sync")>()
  return {
    ...actual,
    completeCommunityPublication: async (_client: unknown, fn: () => unknown) => await fn(),
    publishCommunityMessageFields: mocks.publishFields,
  }
})

import { EmailSendApprovalCard, LiveEmailSendApprovalCard } from "./email-send-approval-card"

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
  beforeEach(() => {
    mocks.request.mockReset()
    mocks.publishFields.mockReset()
  })

  it("renders truncation warning with total char count and real attachment filenames/sizes when bodyTruncated is true", () => {
    const view = render(<EmailSendApprovalCard embed={makeEmbed()} botName="Maia" canDecide />)
    expect(view.getByText(/Preview truncated — 2,450 chars total/)).toBeInTheDocument()
    expect(view.getByText("q2-launch-checklist.pdf")).toBeInTheDocument()
    expect(view.getByText("142.0 KB")).toBeInTheDocument()
    expect(view.getByText("rollout-timeline.csv")).toBeInTheDocument()
    expect(view.getByText("18.0 KB")).toBeInTheDocument()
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
    await waitFor(() => expect(view.getByTestId(tid.emailSendDecline)).not.toBeDisabled())

    fireEvent.click(view.getByTestId(tid.emailSendDecline))
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("reject"))
  })

  it("hides decision buttons when canDecide is false", () => {
    const view = render(<EmailSendApprovalCard embed={makeEmbed()} botName="Maia" canDecide={false} />)
    expect(view.queryByTestId(tid.emailSendApprove)).toBeNull()
    expect(view.queryByTestId(tid.emailSendDecline)).toBeNull()
    expect(view.getByText(/Waiting for the bot's owner to approve/)).toBeInTheDocument()
  })

  it("renders Expired badge and non-sent notice when approval status is expired", () => {
    const view = render(
      <EmailSendApprovalCard embed={makeEmbed({ status: "expired" })} botName="Helper" canDecide={false} />,
    )
    expect(view.getByText("Expired")).toBeInTheDocument()
    expect(view.getByText("Approval expired — email was not sent.")).toBeInTheDocument()
  })

  it("syncs local embed to expired on 410 and invalidates channel messages on 409 (P1-5)", async () => {
    const embed = makeEmbed()
    const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries")
    try {
      mocks.request.mockRejectedValueOnce(new ApiError("This email approval card has expired.", 410))
      const view = renderCommunity(
        <LiveEmailSendApprovalCard embed={embed} messageId="msg-exp-1" botName="Maia" canDecide />,
      )

      fireEvent.click(view.getByTestId(tid.emailSendApprove))
      await waitFor(() =>
        expect(mocks.publishFields).toHaveBeenCalledWith(
          expect.anything(),
          "msg-exp-1",
          { embeds: [{ ...embed, status: "expired" }] },
          expect.anything(),
        ),
      )

      mocks.request.mockRejectedValueOnce(new ApiError("Already decided.", 409))
      fireEvent.click(view.getByTestId(tid.emailSendDecline))
      await waitFor(() => expect(invalidateSpy).toHaveBeenCalled())

      // Happy path: 200 approved publishes approved status + sentMessageId locally
      mocks.publishFields.mockReset()
      mocks.request.mockResolvedValueOnce({ ok: true, status: "approved", messageId: "<sent@example.com>" })
      fireEvent.click(view.getByTestId(tid.emailSendApprove))
      await waitFor(() =>
        expect(mocks.publishFields).toHaveBeenCalledWith(
          expect.anything(),
          "msg-exp-1",
          {
            embeds: [
              expect.objectContaining({
                approvalId: embed.approvalId,
                status: "approved",
                sentMessageId: "<sent@example.com>",
              }),
            ],
          },
          expect.anything(),
        ),
      )
    } finally {
      invalidateSpy.mockRestore()
    }
  })

  it("renders attachment counts, sent timestamps, and declined status copy", () => {
    const view = render(
      <EmailSendApprovalCard
        embed={makeEmbed({
          status: "approved",
          decidedAt: "2026-12-08T10:05:00.000Z",
          summary: {
            ...makeEmbed().summary,
            attachmentCount: 1,
            attachments: [],
          },
        })}
        botName="Maia"
        canDecide={false}
      />,
    )
    expect(view.getByText("1 attachment")).toBeInTheDocument()
    expect(view.getByText(/^Sent · /)).toBeInTheDocument()

    view.rerender(
      <EmailSendApprovalCard
        embed={makeEmbed({
          status: "approved",
          decidedAt: null,
          summary: {
            ...makeEmbed().summary,
            attachmentCount: 2,
            attachments: [],
          },
        })}
        botName="Maia"
        canDecide={false}
      />,
    )
    expect(view.getByText("2 attachments")).toBeInTheDocument()
    expect(view.getAllByText("Sent")).toHaveLength(2)

    view.rerender(
      <EmailSendApprovalCard
        embed={makeEmbed({ status: "rejected", decidedAt: "2026-12-08T10:06:00.000Z" })}
        botName="Maia"
        canDecide={false}
      />,
    )
    expect(view.getByText("Declined — email was not sent.")).toBeInTheDocument()

    // Resolved card collapses full preview behind Show details and expands on click
    const detailsBtn = view.getByRole("button", { name: "Show details" })
    expect(detailsBtn).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByText(/launch summary preview/)).toBeNull()
    fireEvent.click(detailsBtn)
    expect(view.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText(/launch summary preview/)).toBeInTheDocument()

    // Pending card with count-only attachment fallback renders attachment chip inline
    view.rerender(
      <EmailSendApprovalCard
        embed={makeEmbed({
          status: "pending",
          summary: {
            ...makeEmbed().summary,
            attachmentCount: 1,
            attachments: [],
          },
        })}
        botName="Maia"
        canDecide
      />,
    )
    expect(view.getByText("1 attachment")).toBeInTheDocument()
    view.unmount()
  })

  it("omits recipient and attachment summary chips on resolved cards when both are empty", () => {
    const view = render(
      <EmailSendApprovalCard
        embed={makeEmbed({
          approvalId: "emap_empty_resolved",
          status: "approved",
          decidedAt: "2026-12-08T10:10:00.000Z",
          summary: {
            ...makeEmbed().summary,
            to: [],
            attachmentCount: 0,
            attachments: [],
          },
        })}
        botName="Maia"
        canDecide={false}
      />,
    )
    expect(view.queryByText(/^To:/)).toBeNull()
    expect(view.queryByText(/attachment/i)).toBeNull()
    const detailsBtn = view.getByRole("button", { name: "Show details" })
    expect(detailsBtn).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(detailsBtn)
    expect(view.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText(/launch summary preview/)).toBeInTheDocument()
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes non-reply eyebrow, fallback errors, and locale-aware truncation counts", async () => {
    setLocale("zh-CN", { reload: false })
    const onDecision = vi
      .fn()
      .mockRejectedValueOnce("non-error-approve")
      .mockRejectedValueOnce("non-error-reject")
    const embed = makeEmbed({
      summary: {
        ...makeEmbed().summary,
        subject: "Q2 launch checklist",
        bodyTruncated: true,
        bodyCharLength: 12_345,
      },
    })
    const view = render(
      <EmailSendApprovalCard embed={embed} botName="Maia" canDecide onDecision={onDecision} />,
    )
    expect(view.getByText(m.community_social_email_approval_aria())).toBeInTheDocument()
    expect(
      view.getByText(
        m.community_social_email_preview_truncated({ count: (12_345).toLocaleString("zh-CN") }),
      ),
    ).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.emailSendApprove))
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(m.community_social_email_approval_err_send()),
    )

    fireEvent.click(view.getByTestId(tid.emailSendDecline))
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(
        m.community_social_email_approval_err_decline(),
      ),
    )
    view.unmount()
  })

  it("reveals hidden Bidi, BOM, ANSI, and zero-width chars before trimming and keeps raw payload", async () => {
    const cleanView = render(
      <EmailSendApprovalCard embed={makeEmbed()} botName="Maia" canDecide />,
    )
    expect(cleanView.queryByTestId(tid.approvalHiddenCharsNotice)).toBeNull()
    cleanView.unmount()

    const onDecision = vi.fn(async () => undefined)
    const spoofingEmbed = makeEmbed({
      summary: {
        ...makeEmbed().summary,
        subject: "\ufeffRe: Invoice \u202efdp.exe",
        snippet: "\u000bHi\r\n\t\x1b[31mWire now\x1b[0m\u200b",
        attachments: [
          {
            filename: "invoice\u202efdp.exe",
            contentType: "application/octet-stream",
            size: 4096,
          },
        ],
        bodyTruncated: true,
      },
    })
    const view = render(
      <EmailSendApprovalCard
        embed={spoofingEmbed}
        botName="Maia"
        canDecide
        onDecision={onDecision}
      />,
    )
    expect(view.getByTestId(tid.approvalHiddenCharsNotice)).toHaveAttribute("role", "note")
    expect(view.getByText("[U+FEFF]Re: Invoice [U+202E]fdp.exe")).toBeInTheDocument()
    expect(view.getByText(/\[U\+000B\]Hi/)).toBeInTheDocument()
    expect(view.getByText(/\[U\+001B\]\[31mWire now\[U\+001B\]\[0m\[U\+200B\]/)).toBeInTheDocument()
    expect(view.getByText("invoice[U+202E]fdp.exe")).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.emailSendApprove))
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("approve"))
    view.unmount()

    const collapsedResolved = makeEmbed({
      status: "approved",
      decidedAt: "2026-12-22T09:05:00.000Z",
      summary: {
        ...makeEmbed().summary,
        subject: "Clean subject",
        snippet: `Hidden tag${String.fromCodePoint(0xe0001)}`,
        attachments: [],
        attachmentCount: 0,
      },
    })
    const resolvedView = render(
      <EmailSendApprovalCard embed={collapsedResolved} botName="Maia" canDecide={false} />,
    )
    expect(resolvedView.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()
    resolvedView.unmount()
  })
})
