import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { COMMUNITY_VIEWPORT_CONTENT } from "@/lib/native-app-routes"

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
    document.head.querySelectorAll('meta[name="viewport"]').forEach((el) => el.remove())
  })

  afterEach(() => {
    document.head.querySelectorAll('meta[name="viewport"]').forEach((el) => el.remove())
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

  it.each(["/sign-in", "/c/invite/tok-123", "/c/invite-shell", "/c/demo"])(
    "locks viewport and deduplicates viewport meta tags on native dual-use route %s",
    (pathname) => {
      const first = document.createElement("meta")
      first.setAttribute("name", "viewport")
      first.setAttribute("content", "width=device-width, initial-scale=1")
      const duplicate = document.createElement("meta")
      duplicate.setAttribute("name", "viewport")
      duplicate.setAttribute("content", "width=device-width, initial-scale=1")
      document.head.appendChild(first)
      document.head.appendChild(duplicate)

      mocks.tauri = true
      mocks.pathname = pathname

      const mounted = render(
        <NativeRouteContainmentGuard>
          <main>Native dual-use</main>
        </NativeRouteContainmentGuard>,
      )

      const metas = document.head.querySelectorAll('meta[name="viewport"]')
      expect(metas).toHaveLength(1)
      expect(metas[0]?.getAttribute("content")).toBe(COMMUNITY_VIEWPORT_CONTENT)

      mocks.pathname = "/c/preview/doc-1"
      mounted.rerender(
        <NativeRouteContainmentGuard>
          <main>Preview content</main>
        </NativeRouteContainmentGuard>,
      )
      expect(metas[0]?.getAttribute("content")).toBe("width=device-width, initial-scale=1")
    },
  )

  it.each(["/sign-in", "/c/invite/tok-123", "/c/demo"])(
    "does not mutate public viewport meta on regular web browser route %s",
    (pathname) => {
      const baseMeta = document.createElement("meta")
      baseMeta.setAttribute("name", "viewport")
      baseMeta.setAttribute("content", "width=device-width, initial-scale=1")
      document.head.appendChild(baseMeta)

      mocks.tauri = false
      mocks.pathname = pathname

      render(
        <NativeRouteContainmentGuard>
          <main>Public dual-use</main>
        </NativeRouteContainmentGuard>,
      )

      expect(baseMeta.getAttribute("content")).toBe("width=device-width, initial-scale=1")
      expect(baseMeta.dataset.alookBaseViewport).toBeUndefined()
    },
  )
})
