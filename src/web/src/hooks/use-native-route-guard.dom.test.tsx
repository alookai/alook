import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  tauri: false,
  pathname: "/" as string | null,
  replace: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => mocks.tauri,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ replace: mocks.replace }),
}))

import { NativeRouteContainmentGuard } from "./use-native-route-guard"

describe("NativeRouteContainmentGuard", () => {
  beforeEach(() => {
    mocks.tauri = false
    mocks.pathname = "/"
    mocks.replace.mockReset()
  })

  it.each(["/", "/pricing", "/download", "/terms", "/privacy", "/blog", "/c-fake"])(
    "suppresses public route %s and redirects to /c/me when isTauri() is true",
    (pathname) => {
      mocks.tauri = true
      mocks.pathname = pathname

      render(
        <NativeRouteContainmentGuard>
          <main>Public marketing page</main>
        </NativeRouteContainmentGuard>,
      )

      expect(screen.queryByText("Public marketing page")).toBeNull()
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    },
  )

  it.each(["/c", "/c/me", "/c/channels/s1/c1", "/sign-in", "/auth/native/start", "/api/auth/callback/github"])(
    "renders children without redirecting for allowed native path %s",
    (pathname) => {
      mocks.tauri = true
      mocks.pathname = pathname

      render(
        <NativeRouteContainmentGuard>
          <main>Allowed app content</main>
        </NativeRouteContainmentGuard>,
      )

      expect(screen.getByText("Allowed app content")).toBeVisible()
      expect(mocks.replace).not.toHaveBeenCalled()
    },
  )

  it.each(["/", "/pricing", "/download"])(
    "leaves public route %s untouched in a regular browser",
    (pathname) => {
      mocks.tauri = false
      mocks.pathname = pathname

      render(
        <NativeRouteContainmentGuard>
          <main>Public browser content</main>
        </NativeRouteContainmentGuard>,
      )

      expect(screen.getByText("Public browser content")).toBeVisible()
      expect(mocks.replace).not.toHaveBeenCalled()
    },
  )
})
