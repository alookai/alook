import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  useRuntimeModels: vi.fn(),
  modelField: vi.fn(),
}))

vi.mock("@/hooks/community/use-runtime-models", () => ({
  useRuntimeModels: (...args: unknown[]) => mocks.useRuntimeModels(...args),
}))

vi.mock("../bots/model-field", () => ({
  ModelField: (props: Record<string, unknown>) => {
    mocks.modelField(props)
    return <div data-testid="model-field-stub" data-has-discovery={String(Boolean(props.discovery))} />
  },
}))

import { OnboardingModelDialog } from "./onboarding-model-dialog"
import { OnboardingSurface } from "./onboarding-surface"

describe("OnboardingModelDialog", () => {
  it("wires live runtime model discovery when machineId is provided", () => {
    mocks.useRuntimeModels.mockReset()
    mocks.modelField.mockReset()
    const discovery = { models: [{ id: "claude-sonnet-4-6" }], isPending: false }
    mocks.useRuntimeModels.mockReturnValue(discovery)

    render(
      <OnboardingSurface>
        <OnboardingModelDialog
          machineId="machine-1"
          runtime={{ id: "claude" }}
          model="claude-sonnet-4-6"
          onModelChange={() => {}}
          onContinue={() => {}}
          onExit={() => {}}
        />
      </OnboardingSurface>,
    )

    expect(mocks.useRuntimeModels).toHaveBeenCalledWith("machine-1", "claude")
    expect(screen.getByTestId("model-field-stub")).toHaveAttribute("data-has-discovery", "true")
    expect(mocks.modelField.mock.calls.at(-1)?.[0]).toMatchObject({ discovery })
  })

  it("renders ModelField directly without discovery when machineId is omitted", () => {
    mocks.useRuntimeModels.mockReset()
    mocks.modelField.mockReset()

    render(
      <OnboardingSurface>
        <OnboardingModelDialog
          runtime={{ id: "claude" }}
          model={null}
          onModelChange={() => {}}
          onContinue={() => {}}
          onExit={() => {}}
        />
      </OnboardingSurface>,
    )

    expect(mocks.useRuntimeModels).not.toHaveBeenCalled()
    expect(screen.getByTestId("model-field-stub")).toHaveAttribute("data-has-discovery", "false")
  })
})
