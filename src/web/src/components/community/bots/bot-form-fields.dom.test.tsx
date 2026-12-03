import { describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import type { AvatarDraft } from "@/components/avatar"
import { BotFormFields } from "./bot-form-fields"

vi.mock("@/components/avatar", async (original) => ({
  ...await original<typeof import("@/components/avatar")>(),
  BotAvatarPickerDialog: () => null,
}))

function Harness({ initialDescription }: { initialDescription: string }) {
  const [description, setDescription] = useState(initialDescription)
  return (
    <BotFormFields
      avatarDraft={{ kind: "photo", file: null, previewUrl: "blob:avatar" } as AvatarDraft}
      onAvatarChange={() => {}}
      name="Helper"
      setName={() => {}}
      onShuffle={() => {}}
      description={description}
      setDescription={setDescription}
    />
  )
}

describe("BotFormFields long description warning", () => {
  it("warns about token cost only above 2000 characters without marking the field invalid", () => {
    render(<Harness initialDescription={"d".repeat(2000)} />)
    const textarea = screen.getByPlaceholderText("What is this bot for?")
    expect(screen.queryByText(/Long descriptions are sent on every bot reply/)).toBeNull()

    fireEvent.change(textarea, { target: { value: "d".repeat(2001) } })
    const warning = screen.getByText(/Long descriptions are sent on every bot reply\. Keep under 2000 characters/)
    expect(warning).toHaveClass("text-warning")
    expect(textarea.getAttribute("aria-describedby")).toContain(warning.id)
    expect(textarea).not.toHaveAttribute("aria-invalid")

    fireEvent.change(textarea, { target: { value: "d".repeat(1500) } })
    expect(screen.queryByText(/Long descriptions are sent on every bot reply/)).toBeNull()
  })
})
