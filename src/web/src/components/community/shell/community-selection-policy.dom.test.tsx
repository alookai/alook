import React from "react"
import { describe, expect, it, vi } from "vitest"
import globalsCss from "../../../app/globals.css?raw"
import botMarkStickerCss from "../social/bot-mark-sticker.module.css?raw"
import userSettingsSource from "../settings/user-settings.tsx?raw"
import { render } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { MessageBody } from "../messages/message-body"
import { MutedSystemEventRow } from "../messages/muted-system-event"
import { StandaloneMessageMenuShell, useStandaloneMessageOverlay } from "../messages/standalone-message-menu-shell"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"

vi.mock("@/components/icons/lucide", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/icons/lucide")>(),
  Check: () => React.createElement("span"),
  Copy: () => React.createElement("span"),
  CalendarDays: () => React.createElement("span"),
  ChevronRight: () => React.createElement("span"),
  InfoIcon: () => React.createElement("span"),
  Link2: () => React.createElement("span"),
  MessageSquare: () => React.createElement("span"),
  Reply: () => React.createElement("span"),
}))

function StandaloneShellProbe() {
  const { shellState } = useStandaloneMessageOverlay()
  return (
    <StandaloneMessageMenuShell
      messageId="m_1"
      row={<div data-testid="standalone-row">Row</div>}
      interactive
      swipeReplyEnabled={false}
      swipeVisual={{ active: false, offset: 0, crossed: false }}
      touchMenuActive={false}
      contextMenuEnabled
      contextRowRef={{ current: null }}
      menuHandlers={{
        onReply: vi.fn(),
        onMark: vi.fn(),
      }}
      shellState={shellState}
    />
  )
}

describe("Community /c/* text-selection policy", () => {
  it("defaults app-shell and community portals to user-select: none inside @layer base without affecting non-/c routes", () => {
    const selectNoneMatch = globalsCss.match(
      /@layer base\s*\{[\s\S]*?:where\(\[data-alook="app-shell"\]\)[\s\S]*?user-select:\s*none;[\s\S]*?\}/,
    )
    expect(selectNoneMatch).not.toBeNull()
    const baseSelectionBlock = selectNoneMatch![0]

    expect(baseSelectionBlock).toContain(':where([data-alook="app-shell"])')
    expect(baseSelectionBlock).toContain(":where([data-community-shell])")
    expect(baseSelectionBlock).toContain(":where(body:has([data-community-shell]))")
    for (const slot of [
      '[data-slot="dialog-content"]',
      '[data-slot="alert-dialog-content"]',
      '[data-slot="sheet-content"]',
      '[data-slot="popover-content"]',
      '[data-slot="dropdown-menu-content"]',
      '[data-slot="context-menu-content"]',
      '[data-slot="select-content"]',
      '[data-slot="tooltip-content"]',
      '[data-slot="message-notification-content"]',
      '[data-alook="onboarding-surface"]',
    ]) {
      expect(baseSelectionBlock).toContain(slot)
    }

    expect(baseSelectionBlock).not.toMatch(/\b(html|body)\s*\{[^}]*user-select:\s*none/)

    const inputOptInMatch = globalsCss.match(
      /:where\(\[data-alook="app-shell"\],\s*\[data-community-shell\]\)\s*:where\(input,\s*textarea,\s*\[contenteditable\]:not\(\[contenteditable="false"\]\)\)[\s\S]*?\{[^}]*user-select:\s*text;[^}]*\}/,
    )
    expect(inputOptInMatch).not.toBeNull()
    expect(inputOptInMatch![0]).toContain(":where(body:has([data-community-shell]))")
    expect(inputOptInMatch![0]).toContain("-webkit-touch-callout: default;")

    expect(globalsCss).toMatch(/\[data-community-message-body\]\s*\{[^}]*user-select:\s*text;/s)
  })

  it("matches community portals only when [data-community-shell] is mounted in the document", () => {
    const portalSelector = 'body:has([data-community-shell]) [data-slot="dialog-content"]'
    const inputSelector = 'body:has([data-community-shell]) [data-slot="dialog-content"] :where(input, textarea, [contenteditable]:not([contenteditable="false"]))'

    const marketing = render(
      <>
        <main data-testid="marketing-page">Public page prose</main>
        <div data-slot="dialog-content" data-testid="public-dialog">
          <input data-testid="public-input" />
        </div>
      </>,
    )
    expect(marketing.getByTestId("public-dialog").matches(portalSelector)).toBe(false)
    marketing.unmount()

    const community = render(
      <>
        <div data-community-shell="public">
          <div data-alook="app-shell" data-testid="app-shell">
            <input data-testid="shell-input" />
            <textarea data-testid="shell-textarea" />
            <div contentEditable suppressContentEditableWarning data-testid="shell-editable" />
            <div contentEditable={false} data-testid="shell-non-editable" />
          </div>
        </div>
        <div data-slot="dialog-content" data-testid="community-dialog">
          <input data-testid="dialog-input" />
          <textarea data-testid="dialog-textarea" />
          <div contentEditable suppressContentEditableWarning data-testid="dialog-editable" />
        </div>
      </>,
    )

    expect(community.getByTestId("app-shell").matches('[data-alook="app-shell"]')).toBe(true)
    expect(community.getByTestId("community-dialog").matches(portalSelector)).toBe(true)
    expect(community.getByTestId("dialog-input").matches(inputSelector)).toBe(true)
    expect(community.getByTestId("dialog-textarea").matches(inputSelector)).toBe(true)
    expect(community.getByTestId("dialog-editable").matches(inputSelector)).toBe(true)
    expect(
      community.getByTestId("shell-input").matches('[data-alook="app-shell"] :where(input, textarea, [contenteditable]:not([contenteditable="false"]))'),
    ).toBe(true)
    expect(
      community.getByTestId("shell-textarea").matches('[data-alook="app-shell"] :where(input, textarea, [contenteditable]:not([contenteditable="false"]))'),
    ).toBe(true)
    expect(
      community.getByTestId("shell-editable").matches('[data-alook="app-shell"] :where(input, textarea, [contenteditable]:not([contenteditable="false"]))'),
    ).toBe(true)
    expect(
      community.getByTestId("shell-non-editable").matches('[data-alook="app-shell"] :where(input, textarea, [contenteditable]:not([contenteditable="false"]))'),
    ).toBe(false)
  })

  it("keeps explicit select-text opt-ins on message bodies, muted events, standalone menu triggers, prompt previews, Build ID, and bot mark stickers", () => {
    const bodyView = renderCommunity(<MessageBody text="Copyable chat text" />)
    const messageBody = bodyView.container.querySelector<HTMLElement>("[data-community-message-body]")
    expect(messageBody).not.toBeNull()
    expect(messageBody).toHaveClass("select-text")
    bodyView.unmount()

    const richBodyView = renderCommunity(<MessageBody text="**Copyable** `markdown` text" />)
    const richMessageBody = richBodyView.container.querySelector<HTMLElement>("[data-community-message-body]")
    expect(richMessageBody).not.toBeNull()
    expect(richMessageBody).toHaveClass("select-text")
    richBodyView.unmount()

    const eventView = render(
      <MutedSystemEventRow
        event={{
          id: "evt_1",
          eventKind: "schedule",
          source: "Daily digest",
          summary: "Ran scheduled summary",
          createdAt: "2026-12-01T10:00:00.000Z",
        }}
      />,
    )
    expect(eventView.container.querySelector("[data-private-system-event]")).toHaveClass("select-text")
    eventView.unmount()

    const shellView = render(<StandaloneShellProbe />)
    expect(shellView.getByTestId("standalone-row")).toHaveClass("select-text")
    shellView.unmount()

    const promptView = render(
      <PromptCopyPreview
        value="Run alook status"
        label="Setup command"
        testId="prompt-preview"
        onCopy={vi.fn()}
      />,
    )
    expect(promptView.getByTestId("prompt-preview")).toHaveClass("select-text")
    promptView.unmount()

    expect(userSettingsSource).toMatch(/className="[^"]*\bselect-text\b[^"]*"\s+data-web-build-id=\{WEB_BUILD_ID\}/)
    expect(botMarkStickerCss).toMatch(/\.thought\s*\{[^}]*user-select:\s*text;/s)
    expect(botMarkStickerCss).toMatch(/\.markedBody\s*\{[^}]*user-select:\s*text;/s)
  })
})
