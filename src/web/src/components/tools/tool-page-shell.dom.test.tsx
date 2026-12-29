import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  ToolAuditScoreCard,
  ToolEmbedDisclosure,
  ToolPageFrame,
  ToolSecretBanner,
  ToolShareButton,
  ToolTextInputCard,
} from "./tool-page-shell"

const copyMock = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: copyMock }))

describe("tool-page-shell Paraglide chrome", () => {
  it("renders Clear, Share link, Embed disclosure, Secret banner, Audit fix, and embed frame labels", async () => {
    const onClear = vi.fn()
    const onCopyEmbed = vi.fn()
    const onSanitize = vi.fn()
    window.history.replaceState(null, "", "/tools/demo?embed=1")

    const { rerender } = render(
      <ToolPageFrame
        embedTitle="Demo Tool"
        embedUrl="https://alook.ai/tools/demo"
        embedSubtitle="Local utility"
        embedPoweredBy="Powered by Alook"
        header={<div />}
        hero={<div />}
        guide={<div />}
        footer={<div />}
        workbench={
          <>
            <ToolTextInputCard
              stepNumber={1}
              stepTitle="Paste"
              presetTriggerLabel="Examples"
              presetMenuLabel="Samples"
              presetTriggerTestId="demo-preset"
              presetItems={[]}
              onSelectPreset={vi.fn()}
              accept=".txt"
              uploadAriaLabel="Upload file"
              uploadLabel="Upload"
              inputId="demo-input"
              inputLabel="Input"
              placeholder="Paste here"
              value="hello"
              onChange={vi.fn()}
              onClear={onClear}
            />
            <ToolEmbedDisclosure
              label="Embed snippet"
              snippet="<iframe />"
              testId="demo-embed"
              copied={false}
              onCopy={onCopyEmbed}
            />
            <ToolSecretBanner
              secretCount={2}
              actionLabel="Scrub"
              onAction={onSanitize}
              actionTestId="demo-scrub"
              bannerTestId="demo-secret-banner"
              done={false}
              doneText="Done"
            />
            <ToolAuditScoreCard
              score={70}
              grade="B"
              scoreLabel="/ 100"
              progressLabel="Score"
              summary="1 warning"
              metaText="1 line"
              checks={[{ id: "c1", status: "warning", title: "Check", detail: "Detail", fix: "Apply fix" }]}
              emptyHint="Empty"
            />
          </>
        }
      />,
    )

    expect(screen.getByText("Open full guide")).toBeVisible()
    expect(screen.getByText("2 hardcoded secrets found in input")).toBeVisible()
    expect(screen.getByText("Grade B")).toBeVisible()
    expect(screen.getByText("Fix:")).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(onClear).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "Copy embed code" }))
    expect(onCopyEmbed).toHaveBeenCalledTimes(1)

    window.history.replaceState(null, "", "/tools/demo")
    rerender(
      <>
        <ToolShareButton fallbackUrl="https://alook.ai/tools/demo" getHash={() => "#cfg=1"} testId="demo-share" />
        <ToolEmbedDisclosure
          label="Embed snippet"
          snippet="<iframe />"
          testId="demo-embed"
          copied={true}
          onCopy={onCopyEmbed}
        />
      </>,
    )

    fireEvent.click(screen.getByText("Embed snippet"))
    expect(screen.getByText("Embed code copied")).toBeVisible()
    fireEvent.click(screen.getByTestId("demo-share"))
    await waitFor(() => {
      expect(screen.getByText("Link copied")).toBeVisible()
    })
  })
})
