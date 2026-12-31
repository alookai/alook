import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  resetCommunityDialogTriggersForTests,
  useRegisterFeatureSpotlightOpener,
} from "@/hooks/community/use-community-dialog-triggers"
import {
  FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
  type FeatureSpotlightCatalogResponse,
} from "@/lib/community/feature-spotlight-api"
import { tid } from "@/lib/community/testids"
import { QuickSwitcherDialog } from "../shell/quick-switcher-dialog"
import { UserSettings } from "../settings/user-settings"

const LATEST_SPOTLIGHT: FeatureSpotlightCatalogEntry = {
  id: "rel-26-12",
  releaseVersion: "26.12",
  status: "active",
  priority: 100,
  schemaVersion: 1,
  publishedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2026-12-15T00:00:00.000Z",
  version: 1,
  updatedAt: "2026-12-01T00:00:00.000Z",
  payload: {
    schemaVersion: 1,
    platforms: ["web"],
    minAccountAgeHours: 24,
    allowIfSentMessage: true,
    slides: [
      {
        headline: { en: "Server themes are here" },
        summary: { en: "Give each server its own look." },
        visual: {
          kind: "scene_bundle",
          assetKey: "rel-26-12/1111111111111111.html",
          alt: { en: "Themes preview" },
        },
        cta: { type: "none" },
      },
    ],
  },
}

vi.mock("@/lib/community/feature-spotlight-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community/feature-spotlight-api")>()),
  fetchFeatureSpotlightCatalog: vi.fn(async () => ({
    schemaVersion: 1 as const,
    activeSpotlights: [],
    latestSpotlight: null,
  })),
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: [],
    isDisplayReady: true,
    isInitialError: false,
    isPending: false,
    isFetching: false,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({
    directory: [],
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/lib/community/navigation/navigation", () => ({
  useCommunityHistoryRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

function OpenerSpy({ onOpen }: { readonly onOpen: () => void }) {
  useRegisterFeatureSpotlightOpener(onOpen)
  return null
}

function makeClient(latestSpotlight: FeatureSpotlightCatalogEntry | null): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  })
  qc.setQueryData<FeatureSpotlightCatalogResponse>(FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY, {
    schemaVersion: 1,
    activeSpotlights: [],
    latestSpotlight,
  })
  return qc
}

describe("Feature Spotlight manual reopen entries", () => {
  beforeEach(() => {
    resetCommunityDialogTriggersForTests()
  })

  it("shows What's New in User Settings only when latestSpotlight exists and opens spotlight on click", () => {
    const onClose = vi.fn()
    const onSpotlightOpen = vi.fn()
    const qcWithLatest = makeClient(LATEST_SPOTLIGHT)

    const view = render(
      <QueryClientProvider client={qcWithLatest}>
        <OpenerSpy onOpen={onSpotlightOpen} />
        <UserSettings
          initialTab="advanced"
          webVersion="26.12.3002"
          onClose={onClose}
          userId="u_1"
          userName="Tester"
          userEmail="tester@example.test"
          aboutMe=""
          avatar="T"
          statusEmoji={null}
          statusText={null}
          onSave={vi.fn()}
          onAccountDeleted={vi.fn(async () => {})}
        />
      </QueryClientProvider>,
    )

    const trigger = screen.getByTestId(tid.settingsWhatsNew)
    expect(trigger.textContent).toBe("What's New")
    fireEvent.click(trigger)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSpotlightOpen).toHaveBeenCalledTimes(1)
    view.unmount()

    const qcEmpty = makeClient(null)
    render(
      <QueryClientProvider client={qcEmpty}>
        <UserSettings
          initialTab="advanced"
          webVersion="26.12.3002"
          onClose={vi.fn()}
          userId="u_1"
          userName="Tester"
          userEmail="tester@example.test"
          aboutMe=""
          avatar="T"
          statusEmoji={null}
          statusText={null}
          onSave={vi.fn()}
          onAccountDeleted={vi.fn(async () => {})}
        />
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId(tid.settingsWhatsNew)).toBeNull()
  })

  it("includes What's New in Quick Switcher only when latestSpotlight exists and opens spotlight on select", async () => {
    const onOpenChange = vi.fn()
    const onSpotlightOpen = vi.fn()
    const qcWithLatest = makeClient(LATEST_SPOTLIGHT)

    const view = render(
      <QueryClientProvider client={qcWithLatest}>
        <OpenerSpy onOpen={onSpotlightOpen} />
        <QuickSwitcherDialog open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    )

    const input = await screen.findByRole("combobox")
    fireEvent.change(input, { target: { value: "what's new" } })
    const option = await screen.findByRole("button", { name: /What's New/i })
    fireEvent.click(option)
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(onSpotlightOpen).toHaveBeenCalledTimes(1)
    })
    view.unmount()

    const qcEmpty = makeClient(null)
    render(
      <QueryClientProvider client={qcEmpty}>
        <QuickSwitcherDialog open onOpenChange={vi.fn()} />
      </QueryClientProvider>,
    )
    const emptyInput = await screen.findByRole("combobox")
    fireEvent.change(emptyInput, { target: { value: "what's new" } })
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /What's New/i })).toBeNull()
    })
  })
})
