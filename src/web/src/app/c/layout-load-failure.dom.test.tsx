import { createElement, type ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({ refetch: vi.fn(), replace: vi.fn(), reload: vi.fn(), mode: "reject" as "reject" | "hang" }))
vi.mock("next/navigation", () => ({ usePathname: () => "/c/me", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: mocks.replace }) }))
vi.mock("@/lib/auth-session", () => ({ useSession: () => ({ data: { user: { id: "viewer", email: "viewer@example.test" } }, isPending: false, error: null, refetch: mocks.refetch }), currentSessionViewer: () => "viewer" }))
vi.mock("@/lib/community/navigation/last-community-route", () => ({ retireCommunityColdEntryAttempt: vi.fn() }))
vi.mock("@/components/community/shell/community-account-pending-frame", () => ({ CommunityAccountPendingFrame: ({ children }: { children: ReactNode }) => children }))
vi.mock("@/components/ui/button", () => ({ Button: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => createElement("button", { onClick }, children) }))
vi.mock("./community-authenticated-entry", () => {
  if (mocks.mode === "hang") return new Promise(() => {})
  throw new Error("Shell chunk unavailable")
})
import { CommunityLayoutClient } from "./community-layout-client"

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  mocks.reload.mockReset()
  mocks.refetch.mockReset()
  mocks.replace.mockReset()
  if (mocks.mode === "reject") await vi.dynamicImportSettled()
})

it("offers a document reload when the deferred authenticated module cannot load", async () => {
  mocks.mode = "reject"
  const original = window
  vi.stubGlobal("window", new Proxy(original, { get: (target, key) => key === "location" ? { reload: mocks.reload } : Reflect.get(target, key) }))
  render(createElement(CommunityLayoutClient))
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the app"))
  fireEvent.click(screen.getByRole("button", { name: "Reload" }))
  expect(mocks.reload).toHaveBeenCalledOnce()
  expect(mocks.refetch).not.toHaveBeenCalled()
  expect(mocks.replace).not.toHaveBeenCalled()
})

it("offers a document reload when the deferred authenticated module stalls past 15s", async () => {
  vi.useFakeTimers()
  mocks.mode = "hang"
  const original = window
  vi.stubGlobal("window", new Proxy(original, { get: (target, key) => key === "location" ? { reload: mocks.reload } : Reflect.get(target, key) }))
  const view = render(createElement(CommunityLayoutClient))
  try {
    expect(screen.queryByRole("alert")).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the app")
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(mocks.reload).toHaveBeenCalledOnce()
  } finally {
    view.unmount()
  }
})
