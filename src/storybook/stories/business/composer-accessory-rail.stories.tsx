import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"
import { BusinessFixtures } from "../../preview/business-fixtures"

function ComposerAccessoryRailShowcase({
  newPending = false,
  scrollError = false,
}: {
  newPending?: boolean
  scrollError?: boolean
}) {
  return (
    <BusinessFixtures>
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 p-4">
        <ComposerAccessoryRail
          typingNames={["Alli"]}
          scrollCount={4}
          scrollMode="scroll"
          scrollError={scrollError}
          onScroll={fn()}
          newVisible
          newPending={newPending}
          onNew={fn()}
        />
      </div>
    </BusinessFixtures>
  )
}

const meta = {
  title: "Web/Business/Composer accessory rail",
  component: ComposerAccessoryRailShowcase,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Deterministic ComposerAccessoryRail state mounting the semantic Jump to New pill, scroll-to-bottom control, and typing indicator.",
      },
    },
  },
} satisfies Meta<typeof ComposerAccessoryRailShowcase>

export default meta
type Story = StoryObj<typeof meta>

export const NewJumpAndScrollControls: Story = {}
