import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { Tabs, TabsList, TabsTrigger, TabsCount, TabsContent } from "@/components/ui/tabs"

function ChannelTabs({
  size = "default",
  orientation = "horizontal",
  onValueChange,
}: {
  size?: "default" | "sm"
  orientation?: "horizontal" | "vertical"
  onValueChange?: (value: unknown) => void
}) {
  return (
    <Tabs defaultValue="messages" orientation={orientation} onValueChange={onValueChange}>
      <TabsList scrollable size={size} aria-label="Channel sections">
        <TabsTrigger value="messages">
          <span>Messages</span>
          <TabsCount aria-label="3 messages">3</TabsCount>
        </TabsTrigger>
        <TabsTrigger value="members">Members</TabsTrigger>
        <TabsTrigger value="files">Files</TabsTrigger>
        <TabsTrigger value="disabled" disabled>Unavailable</TabsTrigger>
      </TabsList>
      <TabsContent value="messages">Conversation content</TabsContent>
      <TabsContent value="members">Channel members</TabsContent>
      <TabsContent value="files">Shared files</TabsContent>
    </Tabs>
  )
}

function SizesAndScrollRailPreview() {
  return (
    <div className="flex max-w-full flex-col gap-6 p-2">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Default (h-8 / 32px tray, 44px mobile hit)</span>
        <ChannelTabs size="default" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Small (h-7 / 28px tray, 44px mobile hit)</span>
        <ChannelTabs size="sm" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Scrollable rail (vertical-breathing wrapper)</span>
        <Tabs defaultValue="tab-1" className="max-w-full">
          <TabsList scrollable aria-label="Scrollable sections">
            <TabsTrigger value="tab-1">Collaboration</TabsTrigger>
            <TabsTrigger value="tab-2">Free and local</TabsTrigger>
            <TabsTrigger value="tab-3">Remote control</TabsTrigger>
            <TabsTrigger value="tab-4">Agent identity</TabsTrigger>
            <TabsTrigger value="tab-5">Automation</TabsTrigger>
            <TabsTrigger value="tab-6">Schedules</TabsTrigger>
          </TabsList>
          <TabsContent value="tab-1">Scrollable rail panel</TabsContent>
        </Tabs>
      </div>
    </div>
  )
}

async function assertConcentricInset(
  list: HTMLElement,
  indicator: HTMLElement,
  expectedTrayH: number,
  expectedPillH: number,
  edge: "left" | "right",
) {
  await waitFor(async () => {
    const lr = list.getBoundingClientRect()
    const ir = indicator.getBoundingClientRect()
    await expect(Math.abs(lr.height - expectedTrayH)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(ir.height - expectedPillH)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs((ir.top - lr.top) - 2)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs((lr.bottom - ir.bottom) - 2)).toBeLessThanOrEqual(0.5)
    const sideGap = edge === "left" ? ir.left - lr.left : lr.right - ir.right
    await expect(Math.abs(sideGap - 2)).toBeLessThanOrEqual(0.5)
  })
  await expect(getComputedStyle(list).borderRadius).toBe("999px")
  await expect(getComputedStyle(indicator).borderRadius).toBe("999px")
  await expect(getComputedStyle(indicator).boxShadow).not.toContain("0px 1.5px 0px")
}

async function assertConcentricSwitchTabs(canvasElement: HTMLElement) {
  await document.fonts.ready
  const lists = Array.from(canvasElement.querySelectorAll<HTMLElement>('[data-slot="tabs-list"]'))
  await expect(lists).toHaveLength(3)

  await waitFor(async () => {
    for (const list of lists) {
      const ind = list.querySelector<HTMLElement>('[data-slot="tabs-indicator"]')
      await expect(ind?.style.getPropertyValue("--active-tab-width")).toBeTruthy()
    }
  })

  const [defaultList, smList, scrollList] = lists
  await assertConcentricInset(defaultList!, defaultList!.querySelector('[data-slot="tabs-indicator"]')!, 32, 28, "left")
  await assertConcentricInset(smList!, smList!.querySelector('[data-slot="tabs-indicator"]')!, 28, 24, "left")

  // Keyboard focus-visible ring must remain visible on the [data-active] trigger in Light and Dark
  const firstActiveTab = defaultList!.querySelector<HTMLButtonElement>('[data-slot="tabs-trigger"][data-active]')!
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  await userEvent.tab()
  await expect(document.activeElement).toBe(firstActiveTab)
  await expect(firstActiveTab.matches(":focus-visible")).toBe(true)
  await expect(getComputedStyle(firstActiveTab).boxShadow).not.toBe("none")
  firstActiveTab.blur()

  const scrollTriggers = Array.from(scrollList!.querySelectorAll<HTMLButtonElement>('[data-slot="tabs-trigger"]'))
  const scrollIndicator = scrollList!.querySelector<HTMLElement>('[data-slot="tabs-indicator"]')!
  await assertConcentricInset(scrollList!, scrollIndicator, 32, 28, "left")
  await userEvent.click(scrollTriggers[scrollTriggers.length - 1]!)
  await assertConcentricInset(scrollList!, scrollIndicator, 32, 28, "right")
  await userEvent.click(scrollTriggers[0]!)
  scrollTriggers[0]!.blur()
}

const meta = {
  title: "Web/Foundations/Tabs",
  component: ChannelTabs,
  tags: ["autodocs", "ai-generated"],
  args: { size: "default", orientation: "horizontal", onValueChange: fn() },
  argTypes: {
    size: { control: "select", options: ["default", "sm"] },
    orientation: { control: "select", options: ["horizontal", "vertical"] },
  },
} satisfies Meta<typeof ChannelTabs>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const Small: Story = { args: { size: "sm" } }
export const Vertical: Story = { args: { orientation: "vertical" } }
export const SizesAndScrollRail: Story = {
  render: () => <SizesAndScrollRailPreview />,
  play: async ({ canvasElement }) => {
    await assertConcentricSwitchTabs(canvasElement)
  },
}
export const SizesAndScrollRailDark: Story = {
  globals: { theme: "dark" },
  render: () => <SizesAndScrollRailPreview />,
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await assertConcentricSwitchTabs(canvasElement)
  },
}
