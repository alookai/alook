import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, within } from "storybook/test"
import { http } from "msw"
import { tid } from "@/lib/community/testids"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"
import { AccountFixtures, BusinessFixtures } from "../../preview/business-fixtures"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"

const rich = '## Project notes\n\nA **real renderer** with [source code](https://github.com/alookai/alook), `inline code`, a table and local image.\n\n| Item | State |\n| --- | --- |\n| Brief | Ready |\n| Review | Open |\n\n$$E = mc^2$$\n\n```mermaid\nflowchart LR\n  Brief --> Review\n  Review --> Preview\n```\n\n![Local profile artwork](/landing/people/lin.webp)'
const meta = {
  title: "Web/Business/Full message markdown",
  component: MessageBody,
  tags: ["autodocs", "ai-generated"],
  args: { text: "A short message with **emphasis** and `code`.", perspective: "neutral" },
  decorators: [(Story, { parameters }) => {
    const Fixtures = parameters.withAccount ? AccountFixtures : BusinessFixtures
    return <Fixtures><CommunityPreviewNavigation value={false}><div className="max-w-3xl"><Story /></div></CommunityPreviewNavigation></Fixtures>
  }],
  parameters: { docs: { description: { component: "Original full message renderer and its dynamically loaded math/Mermaid plugins. The homepage preview flag is disabled for this specific story so it uses the actual full renderer instead of the product's deliberately reduced demo plugin set." } } },
} satisfies Meta<typeof MessageBody>
export default meta
type Story = StoryObj<typeof meta>
export const Plain: Story = {}
export const Rich: Story = { args: { text: rich } }

let inviteInfo: PromiseWithResolvers<void>

export const NarrowInvite: Story = {
  args: { text: "/c/invite/narrow-preview", perspective: "recipient" },
  beforeEach: () => {
    inviteInfo = Promise.withResolvers<void>()
    return inviteInfo.resolve
  },
  parameters: {
    withAccount: true,
    msw: [
      http.get("*/api/community/invites/narrow-preview/info", async () => {
        await inviteInfo.promise
        return communityJson({ serverId: "other-studio", serverName: "Independent Visual Research Collective", serverIcon: null, memberCount: 97 })
      }),
      ...previewNetworkHandlers,
    ],
  },
  render: (args) => (
    <div className="w-62 max-w-full">
      <MessageBody {...args} />
      <div>Following message</div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const card = await canvas.findByTestId(tid.inviteCard("narrow-preview"))
    const next = canvas.getByText("Following message")
    await document.fonts.ready
    const before = card.getBoundingClientRect()
    const nextTop = next.getBoundingClientRect().top
    const column = card.children[1]!
    const bars = column.querySelectorAll('[data-slot="skeleton"]')
    const right = column.getBoundingClientRect().right
    const barEnds = Array.from(bars, (bar) => bar.getBoundingClientRect().right)

    inviteInfo.resolve()
    await canvas.findByRole("button", { name: "Join" })
    await expect(barEnds).toHaveLength(3)
    for (const end of barEnds) await expect(end).toBeLessThanOrEqual(right)
    const after = card.getBoundingClientRect()
    await expect(after.width).toBe(before.width)
    await expect(after.height).toBe(before.height)
    await expect(after.top).toBe(before.top)
    await expect(next.getBoundingClientRect().top).toBe(nextTop)
  },
}
