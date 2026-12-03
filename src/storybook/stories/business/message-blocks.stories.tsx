import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { HtmlAttachmentPreview } from "@/components/community/messages/html-attachment-preview"
import { ChannelPill, MentionPill, ServerPill } from "@/components/community/messages/inline-marks"
import { MessageBody } from "@/components/community/messages/message-body"
import { MessageBlockActionsContext } from "@/components/community/messages/message-block-action-bar"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { ScrollArea } from "@/components/ui/scroll-area"

const shortHtml = {
  id: "storybook-html-short",
  kind: "file" as const,
  name: "attachment.html",
  url: "/preview/attachment.html",
  size: "1 KB",
  contentType: "text/html",
}

const tallHtml = {
  id: "storybook-html-tall",
  kind: "file" as const,
  name: "architecture-review.html",
  url: "/preview/attachment-tall.html",
  size: "2 KB",
  contentType: "text/html",
}

const tableMarkdown = [
  "| Module | Owner | Channel | Server | Latency p95 | Notes |",
  "| --- | --- | --- | --- | --- | --- |",
  "| routing | @Alli#0001 | /Studio#1000/general | /Studio#1000 | 18ms | Inline mention, channel, and server pills inside table cells |",
  "| sync | @MorganLongDisplayName#0042 | /Studio#1000/engineering-release-planning | /Studio#1000 | 24ms | Narrow-cell truncation check for long ref pills |",
  ...Array.from({ length: 12 }, (_, index) => (
    `| service-${index + 3} | @Alli#0001 | /Studio#1000/general | /Studio#1000 | ${28 + index * 3}ms | Benchmark sample row ${index + 3} with wide column detail |`
  )),
].join("\n")

const codeMarkdown = [
  "```ts",
  "export interface SyncState {",
  "  cursor: string",
  "  connected: boolean",
  "  retries: number",
  "}",
  "",
  ...Array.from({ length: 34 }, (_, index) => (
    `export function step${index + 1}(state: SyncState): SyncState { return { ...state, retries: state.retries + ${index % 3} } }`
  )),
  "```",
].join("\n")

const mermaidMarkdown = [
  "```mermaid",
  "flowchart TD",
  "  A[Incoming event] --> B{Authenticated?}",
  "  B -->|No| C[Reject 401]",
  "  B -->|Yes| D[Validate schema]",
  "  D --> E[Persist record]",
  "  E --> F[Publish delta]",
  "  F --> G[Merge client cache]",
  "  G --> H[Reconcile scroll]",
  "  H --> I[Paint frame]",
  "  I --> J[Update unread badge]",
  "  J --> K[Archive telemetry]",
  "```",
].join("\n")

const meta = {
  title: "Web/Business/Embedded message blocks",
  tags: ["ai-generated"],
  decorators: [
    (Story) => (
      <BusinessFixtures>
        <CommunityPreviewNavigation value={false}>
          <MessageBlockActionsContext value={true}>
            <div className="max-w-3xl">
              <Story />
            </div>
          </MessageBlockActionsContext>
        </CommunityPreviewNavigation>
      </BusinessFixtures>
    ),
  ],
  parameters: {
    docs: {
      description: {
        component:
          "Unified top-right action bars and Lightbox-style fullscreen modals across HTML Preview, Markdown Table, Code Block, and Mermaid Diagram blocks.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const HtmlPreview: Story = {
  render: () => (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">Short HTML preview (Fullscreen only)</div>
        <div className="rounded-lg border border-border p-2">
          <HtmlAttachmentPreview attachment={shortHtml} />
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">Tall HTML preview (Expand + Fullscreen)</div>
        <ScrollArea className="h-115 rounded-lg border border-border" contentClassName="p-2">
          <HtmlAttachmentPreview attachment={tallHtml} />
        </ScrollArea>
      </div>
    </div>
  ),
}

export const Table: Story = {
  render: () => (
    <div className="flex flex-col gap-6">
      <MessageBody text={tableMarkdown} />
      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">Narrow fixed-layout cells with inline ref pills</div>
        <table className="w-80 table-fixed border-collapse border border-border text-sm">
          <thead>
            <tr className="bg-muted text-left">
              <th className="w-24 border-b border-border px-2 py-1">Mention</th>
              <th className="w-28 border-b border-border px-2 py-1">Channel</th>
              <th className="w-28 border-b border-border px-2 py-1">Server</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="border-b border-border px-2 py-1.5">
                <MentionPill>@VeryLongDisplayNameUser</MentionPill>
              </td>
              <td className="border-b border-border px-2 py-1.5">
                <ChannelPill serverPrefix="VeryLongWorkspaceName">engineering-release-planning</ChannelPill>
              </td>
              <td className="border-b border-border px-2 py-1.5">
                <ServerPill>VeryLongWorkspaceServerName</ServerPill>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  ),
}

export const Code: Story = {
  render: () => <MessageBody text={codeMarkdown} />,
}

export const Mermaid: Story = {
  render: () => <MessageBody text={mermaidMarkdown} />,
}

export const AllBlocks: Story = {
  render: () => (
    <div className="flex flex-col gap-6">
      <ScrollArea className="h-110 rounded-lg border border-border" contentClassName="p-3">
        <HtmlAttachmentPreview attachment={tallHtml} />
      </ScrollArea>
      <MessageBody text={[tableMarkdown, "", codeMarkdown, "", mermaidMarkdown].join("\n")} />
    </div>
  ),
}
