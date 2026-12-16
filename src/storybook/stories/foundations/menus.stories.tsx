import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { useState } from "react"
import * as D from "@/components/ui/dropdown-menu"
import * as C from "@/components/ui/context-menu"
import { Button } from "@/components/ui/button"

function Menus({ onAction }: { onAction: (name: string) => void }) { const [checked, setChecked] = useState(true); const [level, setLevel] = useState("mentions"); return <div className="flex flex-wrap items-start gap-6"><D.DropdownMenu><D.DropdownMenuTrigger render={<Button variant="outline" />}>Channel menu</D.DropdownMenuTrigger><D.DropdownMenuContent><D.DropdownMenuGroup><D.DropdownMenuLabel>Channel</D.DropdownMenuLabel><D.DropdownMenuItem onClick={() => onAction("Copy link")}>Copy link<D.DropdownMenuShortcut>⌘K</D.DropdownMenuShortcut></D.DropdownMenuItem><D.DropdownMenuItem disabled>Manage channel</D.DropdownMenuItem></D.DropdownMenuGroup><D.DropdownMenuSeparator /><D.DropdownMenuCheckboxItem checked={checked} onCheckedChange={setChecked}>Show in sidebar</D.DropdownMenuCheckboxItem><D.DropdownMenuSub><D.DropdownMenuSubTrigger>Notifications</D.DropdownMenuSubTrigger><D.DropdownMenuSubContent><D.DropdownMenuRadioGroup value={level} onValueChange={setLevel}><D.DropdownMenuRadioItem value="all">All messages</D.DropdownMenuRadioItem><D.DropdownMenuRadioItem value="mentions">Only mentions</D.DropdownMenuRadioItem></D.DropdownMenuRadioGroup></D.DropdownMenuSubContent></D.DropdownMenuSub></D.DropdownMenuContent></D.DropdownMenu><C.ContextMenu><C.ContextMenuTrigger className="rounded-md border border-dashed border-border p-8 text-sm">Right-click or long-press here</C.ContextMenuTrigger><C.ContextMenuContent><C.ContextMenuGroup><C.ContextMenuLabel>Message</C.ContextMenuLabel><C.ContextMenuItem onClick={() => onAction("Reply")}>Reply<C.ContextMenuShortcut>R</C.ContextMenuShortcut></C.ContextMenuItem><C.ContextMenuItem disabled>Delete</C.ContextMenuItem></C.ContextMenuGroup><C.ContextMenuSeparator /><C.ContextMenuCheckboxItem checked={checked} onCheckedChange={setChecked}>Mark</C.ContextMenuCheckboxItem><C.ContextMenuSub><C.ContextMenuSubTrigger>Notifications</C.ContextMenuSubTrigger><C.ContextMenuSubContent><C.ContextMenuRadioGroup value={level} onValueChange={setLevel}><C.ContextMenuRadioItem value="all">All</C.ContextMenuRadioItem><C.ContextMenuRadioItem value="mentions">Mentions</C.ContextMenuRadioItem></C.ContextMenuRadioGroup></C.ContextMenuSubContent></C.ContextMenuSub></C.ContextMenuContent></C.ContextMenu></div> }
const meta = { title: "Web/Foundations/Menus", component: Menus, tags: ["autodocs", "ai-generated"], args: { onAction: fn() } } satisfies Meta<typeof Menus>
export default meta
type Story = StoryObj<typeof meta>
function DirectItemsDropdown({ onAction }: { onAction: (name: string) => void }) {
  const [checked, setChecked] = useState(true)
  return (
    <div className="flex min-h-64 items-start p-4">
      <D.DropdownMenu>
        <D.DropdownMenuTrigger render={<Button variant="outline" />}>Actions</D.DropdownMenuTrigger>
        <D.DropdownMenuContent>
          <D.DropdownMenuItem onClick={() => onAction("Copy link")}>Copy link<D.DropdownMenuShortcut>⌘K</D.DropdownMenuShortcut></D.DropdownMenuItem>
          <D.DropdownMenuCheckboxItem checked={checked} onCheckedChange={setChecked}>Show in sidebar</D.DropdownMenuCheckboxItem>
          <D.DropdownMenuSeparator />
          <D.DropdownMenuItem variant="destructive" onClick={() => onAction("Delete")}>Delete channel</D.DropdownMenuItem>
        </D.DropdownMenuContent>
      </D.DropdownMenu>
    </div>
  )
}

function DirectItemsContextMenu({ onAction }: { onAction: (name: string) => void }) {
  return (
    <div className="flex min-h-64 items-start p-4">
      <C.ContextMenu>
        <C.ContextMenuTrigger className="rounded-md border border-dashed border-border p-8 text-sm">
          Right-click message surface
        </C.ContextMenuTrigger>
        <C.ContextMenuContent>
          <C.ContextMenuItem onClick={() => onAction("Reply")}>Reply<C.ContextMenuShortcut>R</C.ContextMenuShortcut></C.ContextMenuItem>
          <C.ContextMenuItem onClick={() => onAction("Copy")}>Copy text</C.ContextMenuItem>
          <C.ContextMenuSeparator />
          <C.ContextMenuItem variant="destructive" onClick={() => onAction("Delete")}>Delete message</C.ContextMenuItem>
        </C.ContextMenuContent>
      </C.ContextMenu>
    </div>
  )
}

export const DropdownAndContext: Story = {}

export const DropdownOpenHighlighted: Story = {
  render: (args) => <DirectItemsDropdown onAction={args.onAction} />,
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Actions" })
    await userEvent.click(trigger)
    const firstItem = await within(document.body).findByRole("menuitem", { name: /Copy link/ })
    await waitFor(async () => {
      await expect(firstItem).toBeVisible()
    })
    await userEvent.hover(firstItem)
  },
}

export const ContextMenuOpenHighlighted: Story = {
  render: (args) => <DirectItemsContextMenu onAction={args.onAction} />,
  play: async ({ canvasElement }) => {
    const surface = within(canvasElement).getByText("Right-click message surface")
    await userEvent.pointer({ keys: "[MouseRight]", target: surface })
    const firstItem = await within(document.body).findByRole("menuitem", { name: /Reply/ })
    await waitFor(async () => {
      await expect(firstItem).toBeVisible()
    })
    await userEvent.hover(firstItem)
  },
}
