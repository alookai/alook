import {
  community_onboarding_no_agents_refreshing,
} from "#paraglide/messages/community_onboarding_no_agents_refreshing"
import {
  errors_update_retries_paused_reload,
} from "#paraglide/messages/errors_update_retries_paused_reload"
import {
  errors_update_taking_longer_reload,
} from "#paraglide/messages/errors_update_taking_longer_reload"
import { setLocale } from "#paraglide/runtime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { BusinessSchemaUpdateOverlayContent } from "./business-schema-update-overlay"

describe("BusinessSchemaUpdateOverlayContent localization", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    setLocale("en", { reload: false })
    vi.unstubAllGlobals()
  })

  it("localizes refreshing, budget-exhausted, and timeout fallback status copy", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })

      const readyView = render(
        <BusinessSchemaUpdateOverlayContent
          phase="updating"
          ready
          onRetry={vi.fn()}
          onReload={vi.fn()}
        />,
      )
      expect(screen.getByText(community_onboarding_no_agents_refreshing())).toBeInTheDocument()
      readyView.unmount()

      const pausedView = render(
        <BusinessSchemaUpdateOverlayContent
          phase="updating"
          budgetExhausted
          onRetry={vi.fn()}
          onReload={vi.fn()}
        />,
      )
      expect(screen.getByText(errors_update_retries_paused_reload())).toBeInTheDocument()
      pausedView.unmount()

      const slowView = render(
        <BusinessSchemaUpdateOverlayContent
          phase="updating"
          initialElapsedMs={30_000}
          onRetry={vi.fn()}
          onReload={vi.fn()}
        />,
      )
      expect(screen.getByText(errors_update_taking_longer_reload())).toBeInTheDocument()
      slowView.unmount()
    }
  })
})
