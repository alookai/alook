import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { describe, expect, it, vi } from "vitest"
import { EmojiPickerPopover } from "./emoji-picker"
import { CommunityPreviewNavigation } from "../shell/community-preview-navigation"

const mocks = vi.hoisted(() => ({ picker: vi.fn(), loadData: vi.fn() }))
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }))
vi.mock("@emoji-mart/react", () => ({ default: (props: { onEmojiSelect: (value: { native: string }) => void }) => {
  mocks.picker(props)
  return <button onClick={() => props.onEmojiSelect({ native: "🎉" })}>Choose emoji</button>
} }))
vi.mock("@emoji-mart/data", () => {
  mocks.loadData()
  return { default: { emojis: { tada: { skins: [{ native: "🎉" }] } } } }
})

describe("demo emoji affordance", () => {
  it("retains the original trigger without mounting a picker in preview", () => {
    const pick = vi.fn()
    render(<CommunityPreviewNavigation value={true}><EmojiPickerPopover onPick={pick}><button className="hover:bg-accent">Emoji preview</button></EmojiPickerPopover></CommunityPreviewNavigation>)
    const trigger = screen.getByRole("button", { name: "Emoji preview" })
    expect(trigger).toHaveClass("hover:bg-accent")
    act(() => trigger.click())
    expect(trigger).not.toHaveAttribute("aria-expanded")
    expect(pick).not.toHaveBeenCalled()
  })
})

describe("native emoji picker", () => {
  it("keeps full native data, theme and selection behavior", async () => {
    const pick = vi.fn()
    const open = vi.fn()
    render(<EmojiPickerPopover onPick={pick} onOpenChange={open}><button>Emoji</button></EmojiPickerPopover>)
    expect(screen.getByRole("button", { name: "Emoji" })).toBeVisible()
    act(() => screen.getByRole("button", { name: "Emoji" }).click())
    expect(open).toHaveBeenLastCalledWith(true)
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose emoji" })).toBeVisible())
    const props = mocks.picker.mock.lastCall![0]
    expect(props).toMatchObject({ theme: "dark", set: "native", previewPosition: "none", skinTonePosition: "none" })
    expect(props.data).toEqual({ emojis: { tada: { skins: [{ native: "🎉" }] } } })
    act(() => screen.getByRole("button", { name: "Choose emoji" }).click())
    expect(pick).toHaveBeenCalledWith("🎉")
    expect(open).toHaveBeenLastCalledWith(false)
  })

  it("supports controlled open state and onOpenChangeComplete", async () => {
    const pick = vi.fn()
    const onOpenChange = vi.fn()
    const onOpenChangeComplete = vi.fn()
    const view = render(
      <EmojiPickerPopover
        open={true}
        onPick={pick}
        onOpenChange={onOpenChange}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <button>Emoji</button>
      </EmojiPickerPopover>,
    )
    const option = await screen.findByRole("button", { name: "Choose emoji" })
    expect(option).toBeVisible()
    act(() => option.click())
    expect(pick).toHaveBeenCalledExactlyOnceWith("🎉")
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    view.rerender(
      <EmojiPickerPopover
        open={false}
        onPick={pick}
        onOpenChange={onOpenChange}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <button>Emoji</button>
      </EmojiPickerPopover>,
    )
    await waitFor(() => expect(screen.queryByRole("button", { name: "Choose emoji" })).toBeNull())
    expect(onOpenChangeComplete).toHaveBeenLastCalledWith(false)
  })

  it("closes on outside mouse/touch press without triggering underlying click and toggles cleanly via trigger", async () => {
    const pick = vi.fn()
    const onOutsideClick = vi.fn()
    render(
      <div>
        <button type="button" onClick={onOutsideClick}>Outside channel</button>
        <EmojiPickerPopover onPick={pick}>
          <button type="button">Emoji</button>
        </EmojiPickerPopover>
      </div>,
    )

    const trigger = screen.getByRole("button", { name: "Emoji" })
    const outside = screen.getByRole("button", { name: "Outside channel" })

    // Mouse outside press swallows click
    act(() => trigger.click())
    await screen.findByRole("button", { name: "Choose emoji" })
    const mouseDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    const mouseClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outside.dispatchEvent(mouseDown)
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
      outside.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
      outside.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }))
      outside.dispatchEvent(mouseClick)
    })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Choose emoji" })).toBeNull())
    expect(mouseDown.defaultPrevented).toBe(true)
    expect(mouseClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Touch outside press swallows tap
    act(() => trigger.click())
    await screen.findByRole("button", { name: "Choose emoji" })
    const touchStart = new Event("touchstart", { bubbles: true, cancelable: true })
    const touchClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outside.dispatchEvent(touchStart)
      const touchPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
      Object.defineProperty(touchPointerDown, "pointerType", { value: "touch" })
      outside.dispatchEvent(touchPointerDown)
      outside.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true }))
      outside.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
      outside.dispatchEvent(touchClick)
    })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Choose emoji" })).toBeNull())
    expect(touchStart.defaultPrevented).toBe(true)
    expect(touchClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Trigger toggles closed without reopening
    act(() => trigger.click())
    await screen.findByRole("button", { name: "Choose emoji" })
    act(() => {
      trigger.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      trigger.click()
    })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Choose emoji" })).toBeNull())

    // Subsequent outside click works normally
    act(() => outside.click())
    expect(onOutsideClick).toHaveBeenCalledTimes(1)
  })
})
