import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"

function FullBleedHeroFixture() {
  return (
    <div className="min-h-screen w-full bg-background">
      <Dialog defaultOpen>
        <DialogContent fullBleed className="max-h-[calc(100%-2rem)] sm:max-w-md">
          <div
            data-testid="full-bleed-hero-stage"
            className="relative flex h-56 shrink-0 flex-col items-center justify-center border-b border-border bg-muted px-6"
          >
            <div className="grid w-64 grid-cols-3 gap-2 rounded-xl border border-border bg-card p-3 shadow-sm">
              <div className="col-span-1 flex flex-col gap-1.5 rounded-lg bg-muted p-2">
                <span className="h-2 w-8 rounded-full bg-primary/70" />
                <span className="h-1.5 w-10 rounded-full bg-muted-foreground/30" />
                <span className="h-1.5 w-7 rounded-full bg-muted-foreground/20" />
              </div>
              <div className="col-span-2 flex flex-col gap-2 p-1">
                <span className="h-2 w-16 rounded-full bg-foreground/70" />
                <span className="h-1.5 w-full rounded-full bg-muted-foreground/30" />
                <span className="h-1.5 w-4/5 rounded-full bg-muted-foreground/20" />
                <div className="mt-2 flex items-center justify-between rounded-full border border-border bg-muted/60 px-2 py-1">
                  <span className="h-1.5 w-12 rounded-full bg-muted-foreground/30" />
                  <span className="size-2.5 rounded-full bg-primary" />
                </div>
              </div>
            </div>
          </div>

          <ScrollArea
            className="min-h-0 flex-1"
            viewportClassName="min-h-0 flex-1"
            contentClassName="flex flex-col items-center gap-4 px-6 pt-5 pb-7 text-center"
          >
            <DialogHeader className="items-center gap-1.5 text-center">
              <DialogTitle className="text-lg font-semibold tracking-tight text-foreground">
                Full-bleed dialog surface
              </DialogTitle>
              <DialogDescription className="max-w-sm text-sm text-muted-foreground">
                Hero artwork hugs the inner edge in both Technostalgia and Clean.
              </DialogDescription>
            </DialogHeader>

            <div className="flex w-full items-center gap-2">
              <Popover>
                <PopoverTrigger
                  render={
                    <Button type="button" variant="outline" size="lg" className="shrink-0" />
                  }
                >
                  Inspect
                </PopoverTrigger>
                <PopoverContent data-testid="full-bleed-story-popover" className="w-56 text-xs">
                  Portaled popovers escape the masked dialog surface cleanly.
                </PopoverContent>
              </Popover>

              <DialogClose render={<Button type="button" size="lg" className="flex-1" />}>
                Continue
              </DialogClose>
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </div>
  )
}

async function assertFullBleedGeometry({
  expectTechnostalgiaMask,
}: {
  expectTechnostalgiaMask: boolean
}) {
  const content = await waitFor(async () => {
    const el = document.querySelector<HTMLElement>(
      '[data-slot="dialog-content"][data-alook="bleed-dialog"]',
    )
    await expect(el).not.toBeNull()
    return el!
  })
  const surface = content.querySelector<HTMLElement>(':scope > [data-slot="dialog-surface"]')
  const closeBtn = content.querySelector<HTMLElement>(':scope > [data-slot="dialog-close"]')
  await expect(surface).not.toBeNull()
  await expect(closeBtn).not.toBeNull()
  await expect(surface!.contains(closeBtn!)).toBe(false)

  const contentStyle = window.getComputedStyle(content)
  const surfaceStyle = window.getComputedStyle(surface!)
  await expect(contentStyle.paddingTop).toBe("0px")

  const contentRect = content.getBoundingClientRect()
  const surfaceRect = surface!.getBoundingClientRect()
  await expect(Math.abs(surfaceRect.top - contentRect.top)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(surfaceRect.left - contentRect.left)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(surfaceRect.right - contentRect.right)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(surfaceRect.bottom - contentRect.bottom)).toBeLessThanOrEqual(0.5)

  if (expectTechnostalgiaMask) {
    const maskSource =
      surfaceStyle.getPropertyValue("mask-border-source")
      || surfaceStyle.getPropertyValue("-webkit-mask-box-image-source")
    await expect(maskSource).toContain("data:image/svg+xml")
  } else {
    await expect(Number.parseFloat(surfaceStyle.borderTopLeftRadius)).toBeGreaterThan(0)
  }

  const inspectBtn = within(content).getByRole("button", { name: "Inspect" })
  await userEvent.click(inspectBtn)
  await waitFor(async () => {
    const popover = document.querySelector('[data-testid="full-bleed-story-popover"]')
    await expect(popover).not.toBeNull()
    await expect(surface!.contains(popover)).toBe(false)
  })
  await userEvent.keyboard("{Escape}")
}

const meta = {
  title: "Web/Foundations/Dialog",
  component: Dialog,
  tags: ["autodocs", "ai-generated"],
  args: { onOpenChange: fn() },
  render: (args) => (
    <Dialog {...args}>
      <DialogTrigger render={<Button />}>Open dialog</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit channel</DialogTitle>
          <DialogDescription>Changes stay inside this local preview.</DialogDescription>
        </DialogHeader>
        <Input aria-label="Channel name" defaultValue="general" />
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
} satisfies Meta<typeof Dialog>

export default meta
type Story = StoryObj<typeof meta>

export const OpenAndClose: Story = {}

export const Open: Story = {
  args: { defaultOpen: true },
}

export const FullBleedHero: Story = {
  globals: { theme: "light" },
  parameters: { layout: "fullscreen" },
  render: () => <FullBleedHeroFixture />,
  play: async () => {
    await assertFullBleedGeometry({ expectTechnostalgiaMask: true })
  },
}

export const FullBleedHeroDark: Story = {
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen" },
  render: () => <FullBleedHeroFixture />,
  play: async () => {
    await assertFullBleedGeometry({ expectTechnostalgiaMask: true })
  },
}

export const FullBleedHeroClean: Story = {
  globals: { theme: "light" },
  parameters: { layout: "fullscreen", isolatedThemeSurface: true },
  render: () => <FullBleedHeroFixture />,
  play: async () => {
    await assertFullBleedGeometry({ expectTechnostalgiaMask: false })
  },
}

export const FullBleedHeroCleanDark: Story = {
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen", isolatedThemeSurface: true },
  render: () => <FullBleedHeroFixture />,
  play: async () => {
    await assertFullBleedGeometry({ expectTechnostalgiaMask: false })
  },
}
