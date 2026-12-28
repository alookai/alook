import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { DEMO_PROFILES } from "./landing-interactive-shell-data"
import { DEMO_BOT_LOGS, LandingBotLog } from "./landing-bot-log"

vi.mock("@/hooks/community/use-bot-marks", () => ({ useBotMarks: () => { throw new Error("Preview must not fetch marks") } }))

describe("landing bot logs", () => {
  it("gives every bot distinct fixed marked messages with notes and a running status", () => {
    const bots = [...DEMO_PROFILES.values()].filter((profile) => profile.kind === "bot")
    expect(Object.keys(DEMO_BOT_LOGS)).toHaveLength(bots.length)
    expect(new Set(Object.values(DEMO_BOT_LOGS).map((log) => JSON.stringify(log.marks.map((mark) => mark.note)))).size).toBe(bots.length)
    for (const bot of bots) {
      expect(DEMO_BOT_LOGS[bot.id].marks).toHaveLength(2)
      expect(bot.statusText).toBe("Working on it")
      for (const mark of DEMO_BOT_LOGS[bot.id].marks) {
        expect(mark.m.content).toBeTruthy()
        expect(mark.m.authorName).toBeTruthy()
        expect(mark.note).toBeTruthy()
      }
    }
  })

  it("renders local marks and notes with the running character indicator without fetching", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CommunityPreviewProfileOwner profiles={DEMO_PROFILES}>
          <LandingBotLog botId="demo-alli" />
        </CommunityPreviewProfileOwner>
      </QueryClientProvider>,
    )
    const region = screen.getByRole("region", { name: "Bot activity" })
    expect(region).toBeVisible()
    expect(region).toHaveAttribute("data-slot", "bot-mark-sticker")
    expect(screen.getByText(DEMO_BOT_LOGS["demo-alli"].marks[0].m.content!)).toBeVisible()
    expect(screen.getByText(DEMO_BOT_LOGS["demo-alli"].marks[0].note!)).toBeVisible()
    expect(screen.getByTestId("community-bot-audit-preview-active")).toBeVisible()
    expect(screen.queryByRole("tab")).not.toBeInTheDocument()
  })
})
