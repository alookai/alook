import { machineResourceFixture } from "@/test/community-resource-fixtures"
import { machineObservationsOptions } from "@/lib/community/bots/machines"
import { handleMachineCreated } from "@/lib/community/ws/presence-machine-events"
import React from "react"
import { IsRestoringProvider } from "@tanstack/react-query"
import { beforeEach, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { communityKeys } from "@/lib/query-keys"
import { MachineList } from "./machine-list"

const load = vi.hoisted(() => vi.fn())
const leaf = vi.hoisted(() => ({ sheet: null as React.ComponentProps<typeof import("./pair-machine-sheet").PairMachineSheet> | null }))
vi.mock("@/lib/api/client", () => ({ apiFetch: load, getErrorMessage: () => "Unavailable" }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock("@/hooks/community/use-bots", () => ({ useBots: () => ({ bots: [] }) }))
vi.mock("./pair-machine-sheet", () => ({ PairMachineSheet: (props: React.ComponentProps<typeof import("./pair-machine-sheet").PairMachineSheet>) => { leaf.sheet = props; return null } }))
vi.mock("./machine-card", async original => ({ ...await original<typeof import("./machine-card")>(), MachineCard: ({ machine, onReconnect }: { machine: { id: string }; onReconnect: () => void }) => <button onClick={onReconnect}>Reconnect {machine.id}</button> }))
vi.mock("@/components/community/onboarding/community-onboarding-form", () => ({
  CommunityOnboardingForm: () => <section data-testid="onboarding-surface">Connect your first computer</section>,
}))
vi.mock("@/lib/community-onboarding", () => ({ useCommunityOnboarding: () => null }))
vi.mock("@/lib/utils", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/utils")>(), getAppMode: () => "dev" }))

beforeEach(() => { load.mockReset(); leaf.sheet = null })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it.each([false, true])("keeps the real empty target unknown until its list is available (restoring=%s)", async restoring => {
  const { client } = await createCommunityQueryOwner()
  const primary = deferred<{ machines: []; complete: true }>()
  const observations = deferred<{ quotas: []; machineCapacity: { plan: { id: string; displayName: string }; isFounder: boolean; limit: number; ownedCount: number; onlineCount: number } }>()
  load.mockImplementation((url: string) => url.endsWith("view=list") ? primary.promise : observations.promise)
  const node = (restore: boolean) => <CommunityTestProvider client={client}>
    <IsRestoringProvider value={restore}>
      <CommunityModuleRouteContext value={{ href: "/c/me/machines", routeCommitted: false }}><MachineList /></CommunityModuleRouteContext>
    </IsRestoringProvider>
  </CommunityTestProvider>
  const view = render(node(restoring))
  expect(view.queryByText("Connect your first computer")).toBeNull()
  expect(view.queryByRole("button", { name: "Connect a machine" })).toBeNull()
  expect(view.container.querySelector('[data-slot="community-machines-heading"] [data-slot="skeleton"]')).not.toBeNull()
  view.rerender(node(false))
  await waitFor(() => expect(load).toHaveBeenCalledWith("/api/community/machines?view=list", expect.anything()))
  expect(client.getQueryState(communityKeys.machines())).toMatchObject({ status: "pending", fetchStatus: "fetching", data: undefined })
  expect(view.queryByText("Connect your first computer")).toBeNull()
  await act(async () => { primary.resolve({ machines: [], complete: true }) })
  expect(await view.findByText("Connect your first computer")).toBeVisible()
  expect(view.queryByRole("button", { name: "Connect a machine" })).toBeNull()
  expect(view.getByRole("button", { name: "Online machines loading" })).toBeDisabled()
  await act(async () => { observations.resolve({ quotas: [], machineCapacity: { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 0, onlineCount: 0 } }) })
  await waitFor(() => expect(view.queryByRole("button", { name: "Online machines loading" })).toBeNull())
})

it.each([false, true])("shows a complete cached empty list while its capacity remains unknown (restoring=%s)", async restoring => {
  const { client } = await createCommunityQueryOwner()
  const primary = deferred<{ machines: []; complete: true }>()
  const observations = deferred<{ quotas: [] }>()
  client.setQueryData(communityKeys.machines(), { machines: [], complete: true, observed: false, source: "restored_idb" })
  load.mockImplementation((url: string) => url.endsWith("view=list") ? primary.promise : observations.promise)
  const node = (restore: boolean) => <CommunityTestProvider client={client}>
    <IsRestoringProvider value={restore}>
      <CommunityModuleRouteContext value={{ href: "/c/me/machines", routeCommitted: false }}><MachineList /></CommunityModuleRouteContext>
    </IsRestoringProvider>
  </CommunityTestProvider>
  const view = render(node(restoring))
  const empty = view.getByText("Connect your first computer")
  expect(empty).toBeVisible()
  expect(view.queryByRole("button", { name: "Connect a machine" })).toBeNull()
  expect(view.getByRole("button", { name: "Online machines loading" })).toBeDisabled()
  view.rerender(node(false))
  await waitFor(() => expect(load).toHaveBeenCalledWith("/api/community/machines?view=list", expect.anything()))
  expect(view.getByText("Connect your first computer")).toBe(empty)
  await act(async () => { primary.resolve({ machines: [], complete: true }); observations.resolve({ quotas: [] }) })
  expect(view.getByText("Connect your first computer")).toBe(empty)
})

it.each(["pair", "reconnect"] as const)("requires the exact local token and accepted machine for %s", async mode => {
  const { client, registry } = await createCommunityQueryOwner()
  const unrelated = machineResourceFixture({ id: "unrelated", hostname: "Other", status: "online", lastSeenAt: "2026-01-01T00:00:00Z" })
  const expected = machineResourceFixture({ id: "expected", hostname: "Expected", status: "offline", lastSeenAt: null })
  client.setQueryData(communityKeys.machines(), { machines: [unrelated, expected], complete: true, observed: true, source: "network" })
  client.setQueryData(machineObservationsOptions().queryKey, { quotas: [], machineCapacity: { plan: { id: "studio", displayName: "Studio" }, isFounder: false, limit: 10, ownedCount: 2, onlineCount: 1 } })
  load.mockImplementation(() => new Promise(() => {}))
  const view = render(<CommunityTestProvider client={client} registry={registry}><CommunityModuleRouteContext value={{ href: "/c/me/machines", routeCommitted: false }}><MachineList /></CommunityModuleRouteContext></CommunityTestProvider>)
  if (mode === "pair") fireEvent.click(view.getByRole("button", { name: "Connect a machine" }))
  else fireEvent.click(view.getByRole("button", { name: "Reconnect expected" }))
  expect(leaf.sheet?.open).toBe(true)
  act(() => leaf.sheet!.setPendingTokenId("current-token"))
  act(() => registry.runtime.ui.actions.setAcceptedMachinePairing({ tokenId: "other-token", machineId: "unrelated" }))
  expect(leaf.sheet?.pendingTokenId).toBe("current-token")
  expect(leaf.sheet?.connectedHostname).toBeNull()
  if (mode === "reconnect") {
    act(() => registry.runtime.ui.actions.setAcceptedMachinePairing({ tokenId: "current-token", machineId: "unrelated" }))
    expect(leaf.sheet?.connectedHostname).toBeNull()
  }
  act(() => registry.runtime.ui.actions.setAcceptedMachinePairing({ tokenId: "current-token", machineId: "expected" }))
  expect(leaf.sheet?.connectedHostname).toBeNull()
  await act(async () => { await handleMachineCreated({ type: "community:machine.created", tokenId: "current-token", machine: { ...expected, status: "online", lastSeenAt: "2026-01-01T00:00:01Z" } }, { queryClient: client }) })
  await waitFor(() => expect(leaf.sheet?.connectedHostname).toBe("Expected"))
  expect(leaf.sheet?.pendingTokenId).toBe("current-token")
})
