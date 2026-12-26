import "../preview/styles.css"
import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Input } from "@/components/ui/input"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { TooltipProvider } from "@/components/ui/tooltip"
import { checkEditableInputFontFloor, checkMobileTouchTargets, computeEffectiveHitBox } from "./touch-target-audit"

const activeRoots: Array<{ root: Root; container: HTMLDivElement }> = []

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  flushSync(() => {
    root.render(node)
  })
  activeRoots.push({ root, container })
  return container
}

afterEach(() => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!
    flushSync(() => entry.root.unmount())
    entry.container.remove()
  }
})

describe("mobile 390px coarse-pointer primitive touch targets & 16px input font floor", () => {
  it("enforces >=44px effective hit boxes on Switch, Checkbox, Radio, SelectTrigger, Input, and Slider, and >=16px on Input default & frameless while preserving text-2xl", () => {
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true)

    const container = mount(
      <TooltipProvider>
        <div className="flex flex-col gap-6 p-6">
          <Switch aria-label="Notifications" />
          <Switch size="sm" aria-label="Compact notifications" />
          <Checkbox aria-label="Enable notifications" />
          <RadioGroup defaultValue="a" aria-label="Mode" className="gap-6">
            <RadioGroupItem value="a" aria-label="Option A" />
            <RadioGroupItem value="b" aria-label="Option B" />
          </RadioGroup>
          <Select defaultValue="general">
            <SelectTrigger aria-label="Channel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="general">General</SelectItem>
            </SelectContent>
          </Select>
          <Select defaultValue="general">
            <SelectTrigger size="sm" aria-label="Compact channel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="general">General</SelectItem>
            </SelectContent>
          </Select>
          <Input aria-label="Default input" defaultValue="hello" />
          <Input variant="frameless" aria-label="Frameless input" defaultValue="inline" />
          <Input variant="frameless" aria-label="Frameless text-base" defaultValue="base" className="text-base" />
          <Input variant="frameless" aria-label="Frameless text-sm" defaultValue="small" className="text-sm" />
          <Input variant="frameless" aria-label="Frameless heading" defaultValue="Big title" className="text-2xl font-semibold" />
          <Input variant="frameless" aria-label="Frameless hero" defaultValue="Hero title" className="text-[30px] font-medium" />
          <input type="text" aria-label="Raw touch input" defaultValue="reply" className="alook-touch-input min-h-11 text-base sm:text-sm" />
          <Slider defaultValue={50}>
            <SliderControl>
              <SliderTrack>
                <SliderRange />
              </SliderTrack>
              <SliderThumb aria-label="Volume" />
            </SliderControl>
          </Slider>
        </div>
      </TooltipProvider>,
    )

    const touchAudit = checkMobileTouchTargets(container, "mobile:390x844")
    expect(touchAudit.sampled).toBeGreaterThanOrEqual(10)
    expect(touchAudit.violations).toEqual([])

    const fontAudit = checkEditableInputFontFloor(container, "mobile:390x844")
    expect(fontAudit.sampled).toBe(7)
    expect(fontAudit.violations).toEqual([])

    const defaultInput = container.querySelector<HTMLInputElement>('input[aria-label="Default input"]')!
    const framelessInput = container.querySelector<HTMLInputElement>('input[aria-label="Frameless input"]')!
    const framelessBase = container.querySelector<HTMLInputElement>('input[aria-label="Frameless text-base"]')!
    const framelessSm = container.querySelector<HTMLInputElement>('input[aria-label="Frameless text-sm"]')!
    const framelessHeading = container.querySelector<HTMLInputElement>('input[aria-label="Frameless heading"]')!
    const framelessHero = container.querySelector<HTMLInputElement>('input[aria-label="Frameless hero"]')!
    const rawTouchInput = container.querySelector<HTMLInputElement>('input[aria-label="Raw touch input"]')!

    expect(Number.parseFloat(getComputedStyle(defaultInput).fontSize)).toBeGreaterThanOrEqual(16)
    expect(Number.parseFloat(getComputedStyle(framelessInput).fontSize)).toBeGreaterThanOrEqual(16)
    expect(Number.parseFloat(getComputedStyle(framelessBase).fontSize)).toBeGreaterThanOrEqual(16)
    expect(Number.parseFloat(getComputedStyle(framelessSm).fontSize)).toBeGreaterThanOrEqual(16)
    expect(Number.parseFloat(getComputedStyle(rawTouchInput).fontSize)).toBeGreaterThanOrEqual(16)
    expect(Number.parseFloat(getComputedStyle(framelessHeading).fontSize)).toBeGreaterThanOrEqual(23.5)
    expect(Number.parseFloat(getComputedStyle(framelessHero).fontSize)).toBeGreaterThanOrEqual(29.5)
  })

  it("unifies DialogContent and SheetContent close buttons onto compact 28x28 visual with unclipped 44x44 ::after", () => {
    mount(
      <TooltipProvider>
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Dialog title</DialogTitle>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    )
    const dialogClose = document.querySelector<HTMLElement>('[data-slot="dialog-close"]')!
    const dialogBox = computeEffectiveHitBox(dialogClose)
    expect(dialogBox.visual.width).toBeCloseTo(28, 0)
    expect(dialogBox.visual.height).toBeCloseTo(28, 0)
    expect(dialogBox.effective.width).toBeGreaterThanOrEqual(43.5)
    expect(dialogBox.effective.height).toBeGreaterThanOrEqual(43.5)
    expect(dialogBox.clippedByOverflow).toBe(false)

    while (activeRoots.length > 0) {
      const entry = activeRoots.pop()!
      flushSync(() => entry.root.unmount())
      entry.container.remove()
    }

    mount(
      <TooltipProvider>
        <Sheet defaultOpen>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>Sheet title</SheetTitle>
            </SheetHeader>
          </SheetContent>
        </Sheet>
      </TooltipProvider>,
    )
    const sheetClose = document.querySelector<HTMLElement>('[data-slot="sheet-close"]')!
    const sheetBox = computeEffectiveHitBox(sheetClose)
    expect(sheetBox.visual.width).toBeCloseTo(28, 0)
    expect(sheetBox.visual.height).toBeCloseTo(28, 0)
    expect(sheetBox.effective.width).toBeGreaterThanOrEqual(43.5)
    expect(sheetBox.effective.height).toBeGreaterThanOrEqual(43.5)
    expect(sheetBox.clippedByOverflow).toBe(false)
  })
})
