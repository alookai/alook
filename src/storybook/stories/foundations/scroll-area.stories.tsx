import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { ScrollArea } from "@/components/ui/scroll-area"

function ScrollAreaExample({ orientation = "vertical" }: { orientation?: "vertical" | "horizontal" | "both" }) {
  if (orientation === "horizontal") {
    return (
      <ScrollArea orientation="horizontal" className="w-72 max-w-full rounded-lg border border-border bg-card">
        <div className="flex w-max gap-2 p-3">
          {Array.from({ length: 12 }, (_, index) => (
            <div key={index} className="flex h-12 w-24 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-medium text-foreground">
              Item {index + 1}
            </div>
          ))}
        </div>
      </ScrollArea>
    )
  }

  return (
    <ScrollArea orientation={orientation} className="h-48 w-72 max-w-full rounded-lg border border-border bg-card">
      <div className={orientation === "both" ? "flex w-120 flex-col gap-1.5 p-3" : "flex flex-col gap-1.5 p-3"}>
        {Array.from({ length: 14 }, (_, index) => (
          <div key={index} className="rounded-md bg-muted/60 px-3 py-2 text-sm text-foreground">
            Scrollable row {index + 1} — zero-gutter overlay scrollbar
          </div>
        ))}
      </div>
    </ScrollArea>
  )
}

const meta = {
  title: "Web/Foundations/Scroll area",
  component: ScrollAreaExample,
  tags: ["autodocs", "ai-generated"],
  args: { orientation: "vertical" },
  argTypes: {
    orientation: { control: "select", options: ["vertical", "horizontal", "both"] },
  },
} satisfies Meta<typeof ScrollAreaExample>

export default meta
type Story = StoryObj<typeof meta>

export const Vertical: Story = {}
export const Horizontal: Story = { args: { orientation: "horizontal" } }
export const BothAxes: Story = { args: { orientation: "both" } }
