import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import festiveLights from "@/components/brand/festive-lights.module.css"
import technostalgia from "@/components/brand/technostalgia-community"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"

function isolateDefaultTheme(root: HTMLDivElement | null) {
  if (!root) return
  const surface = root.closest("[data-storybook-product-surface]")
  const ancestors = [root.ownerDocument.body, surface].filter(
    (node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains(technostalgia.theme),
  )
  for (const node of ancestors) node.classList.remove(technostalgia.theme)
  return () => {
    for (const node of ancestors) node.classList.add(technostalgia.theme)
  }
}

function SkeletonShowcaseSpecimen({
  label,
  staticMode = false,
}: {
  label: string
  staticMode?: boolean
}) {
  const staticAttr = staticMode ? { "data-skeleton-static": "true" as const } : {}
  return (
    <div className="flex w-full flex-col gap-5 rounded-xl border border-border bg-background p-5 text-foreground">
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</span>
        <span className="font-mono text-xs text-muted-foreground">{staticMode ? "static / reduced motion" : "unified sweep"}</span>
      </div>

      <div className="grid gap-5 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <SkeletonGroup className="flex flex-col gap-2 rounded-lg bg-sidebar p-3">
          <Skeleton {...staticAttr} className="mb-1 h-3 w-16 rounded" />
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="flex items-center gap-2.5 py-1">
              <Skeleton {...staticAttr} className="size-6 shrink-0 rounded-full" />
              <Skeleton
                {...staticAttr}
                className="h-3.5 rounded"
                style={{ width: `${[72, 58, 84, 64][row]}%` }}
              />
            </div>
          ))}
        </SkeletonGroup>

        <div className="flex min-w-0 flex-col gap-4">
          <SkeletonGroup data-testid="skeleton-message-group" className="flex flex-col gap-3.5">
            {[
              { author: "w-24", time: "w-14", lines: ["w-11/12", "w-3/5"] },
              { author: "w-20", time: "w-12", lines: ["w-4/5", "w-2/3", "w-2/5"] },
            ].map((row, index) => (
              <div key={index} className="flex items-start gap-3">
                <Skeleton {...staticAttr} className="size-10 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton {...staticAttr} className={`h-4 ${row.author} rounded`} />
                    <Skeleton {...staticAttr} className={`h-3 ${row.time} rounded`} />
                  </div>
                  {row.lines.map((widthClass, lineIndex) => (
                    <Skeleton {...staticAttr} key={lineIndex} className={`h-3.5 ${widthClass} rounded`} />
                  ))}
                </div>
              </div>
            ))}
          </SkeletonGroup>

          <Card className="p-4">
            <SkeletonGroup data-testid="skeleton-forum-card-group" className="flex flex-col gap-2.5">
              <Skeleton {...staticAttr} className="h-4 w-2/3 rounded" />
              <Skeleton {...staticAttr} className="h-3 w-full rounded" />
              <Skeleton {...staticAttr} className="h-3 w-4/5 rounded" />
              <div className="mt-1 flex items-center gap-2">
                <Skeleton {...staticAttr} className="size-5 shrink-0 rounded-full" />
                <Skeleton {...staticAttr} className="h-3 w-28 rounded" />
                <Skeleton {...staticAttr} className="ml-auto h-3 w-12 rounded" />
              </div>
            </SkeletonGroup>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Skeleton {...staticAttr} className="h-8 w-36 rounded-md" />
            <Skeleton className="h-8 w-36 animate-none rounded-md" />
          </div>
        </div>
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Foundations/Skeleton",
  component: Skeleton,
  tags: ["autodocs", "ai-generated"],
} satisfies Meta<typeof Skeleton>

export default meta
type Story = StoryObj<typeof meta>

export const Showcase: Story = {
  render: () => (
    <div className="w-full max-w-3xl">
      <SkeletonShowcaseSpecimen label="Technostalgia" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const group = canvasElement.querySelector<HTMLElement>('[data-testid="skeleton-message-group"]')
    await expect(group).not.toBeNull()
    const bars = group!.querySelectorAll<HTMLElement>('[data-slot="skeleton"]')
    await expect(bars.length).toBeGreaterThan(5)
    await waitFor(async () => {
      await expect(group!.style.getPropertyValue("--skeleton-sweep-width")).not.toBe("")
      await expect(group!.style.getPropertyValue("--skeleton-phase-delay")).toMatch(/^(?:-\d+ms|0ms)$/)
      const offsets = new Set(Array.from(bars, (bar) => bar.style.getPropertyValue("--skeleton-offset-x")))
      await expect(offsets.size).toBeGreaterThan(1)
    })
  },
}

export const DefaultTheme: Story = {
  parameters: { docs: { story: { inline: false } } },
  render: () => (
    <div ref={isolateDefaultTheme} className="flex w-full max-w-3xl flex-col gap-4">
      <div data-theme-mode="light" className="rounded-xl">
        <SkeletonShowcaseSpecimen label="Default Light" />
      </div>
      <div data-theme-mode="dark" className="dark rounded-xl">
        <SkeletonShowcaseSpecimen label="Default Dark" />
      </div>
    </div>
  ),
}

export const FestiveLightsTheme: Story = {
  parameters: { isolatedThemeSurface: true, docs: { story: { inline: false } } },
  globals: { theme: "dark" },
  render: () => (
    <div
      data-alook-theme="festive-lights"
      data-theme-mode="dark"
      className={`${festiveLights.theme} w-full max-w-3xl rounded-xl p-1`}
    >
      <SkeletonShowcaseSpecimen label="Festive Lights Dark" />
    </div>
  ),
}

export const ReducedMotion: Story = {
  render: () => (
    <div className="w-full max-w-3xl">
      <SkeletonShowcaseSpecimen label="Reduced motion / static calm fill" staticMode />
    </div>
  ),
}
