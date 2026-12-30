import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as useMobileModule from "@/hooks/use-mobile"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { BotAvatarPickerDialog } from "./bot-avatar-picker-dialog"

vi.mock("@/components/community/image-crop-dialog-lazy", () => ({
  LazyImageCropDialog: ({ onCropped }: { onCropped: (file: File) => void }) => (
    <button
      type="button"
      onClick={() => onCropped(new File(["x"], "cropped.png", { type: "image/png" }))}
    >
      Apply crop
    </button>
  ),
  preloadImageCropDialog: vi.fn(),
}))

describe("BotAvatarPickerDialog", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("opens the picker dialog, shuffles generated avatars, and uploads a photo draft", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:avatar-preview"),
      revokeObjectURL: vi.fn(),
    }))
    render(<BotAvatarPickerDialog image={null} onChange={onChange} />)

    await user.click(screen.getByTestId(tid.botAvatarPickerTrigger))
    const desktopDialog = document.querySelector('[data-slot="dialog-content"]')
    expect(desktopDialog).toHaveAttribute("data-own-padding", "")
    expect(screen.getByRole("heading", { name: "Choose Avatar" })).toBeVisible()
    expect(screen.getByRole("tab", { name: "Generate" })).toBeVisible()
    await user.click(screen.getByRole("button", { name: /Shuffle/i }))
    expect(onChange).toHaveBeenCalled()

    await user.click(screen.getByRole("tab", { name: "Photo" }))
    expect(screen.getByRole("button", { name: "Upload Photo" })).toBeVisible()

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, {
      target: { files: [new File(["img"], "avatar.png", { type: "image/png" })] },
    })
    fireEvent.click(screen.getByText("Apply crop"))
    expect(screen.getByRole("button", { name: "Change photo" })).toBeVisible()
  })

  it("leaves the mobile bottom-sheet branch without data-own-padding and keeps rounded-b-none", async () => {
    vi.spyOn(useMobileModule, "useIsMobile").mockReturnValue(true)
    const user = userEvent.setup()
    render(<BotAvatarPickerDialog image={null} onChange={vi.fn()} />)

    await user.click(screen.getByTestId(tid.botAvatarPickerTrigger))
    const mobileDialog = document.querySelector('[data-slot="dialog-content"]')
    expect(mobileDialog).not.toHaveAttribute("data-own-padding")
    expect(mobileDialog).toHaveClass("rounded-b-none")
  })
})
