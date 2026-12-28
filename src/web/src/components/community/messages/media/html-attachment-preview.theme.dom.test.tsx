import { afterEach, expect, it, vi } from "vitest"
import { ThemeProvider, useTheme } from "next-themes"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { applicationKey, ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import { tid } from "@/lib/community/testids"
import { writeHtmlPreviewMemorySource } from "@/lib/community/media/html-preview-source-cache"
import { HtmlAttachmentPreview } from "./html-attachment-preview"

const storageKey = "html-preview-theme-regression"
const owners: ReturnType<typeof createApplicationOwner>[] = []
function seedToken(owner: ReturnType<typeof createApplicationOwner>, id: string, url: string) {
  writeHtmlPreviewMemorySource(owner.queryClient, id, "<!doctype html><html><body><p>Themed</p></body></html>")
  owner.queryClient.setQueryData(
    applicationKey(owner, "html-preview-token", id, url, "", 0),
    {
      previewUrl: `https://preview.alook.page/_att/tok_${id}.sig`,
      origin: "https://preview.alook.page",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    },
  )
}
afterEach(() => {
  for (const owner of owners.splice(0)) owner.queryClient.clear()
  localStorage.removeItem(storageKey)
  vi.restoreAllMocks()
})

function ThemeControls() {
  const { setTheme } = useTheme()
  return <><button onClick={() => setTheme("light")}>Light</button><button onClick={() => setTheme("dark")}>Dark</button></>
}

it("syncs the loaded iframe scheme and committed CSS tokens through the real theme provider in both directions", async () => {
  const root = document.documentElement
  const originalClass = root.getAttribute("class"), originalStyle = root.getAttribute("style")
  const sheet = document.createElement("style")
  sheet.textContent = ":root{--background:#ffffff;--foreground:#102030;--card:#f1f2f3;--secondary:#e1e2e3;--primary:#112233}:root.dark{--background:#121314;--foreground:#e1e2e3;--card:#222324;--secondary:#323334;--primary:#f1f2f3}"
  document.head.appendChild(sheet)
  localStorage.setItem(storageKey, "light")
  const owner = createApplicationOwner("theme-viewer")
  owners.push(owner)
  seedToken(owner, "theme-html", "/api/community/channels/c1/attachments/theme-html")
  try {
    const view = render(<ApplicationOwnerProvider owner={owner}><ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} storageKey={storageKey}><ThemeControls /><HtmlAttachmentPreview attachment={{ id: "theme-html", kind: "file", name: "theme.html", url: "/api/community/channels/c1/attachments/theme-html", contentType: "text/html", size: "100 B" }} /></ThemeProvider></ApplicationOwnerProvider>)
    const frame = view.getByTestId(tid.htmlPreviewFrame("theme-html")) as HTMLIFrameElement
    expect(frame).not.toHaveClass("scheme-light")
    expect(frame).toHaveClass("opacity-0")
    expect(frame.style.colorScheme).toBe("light")
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        data: { type: "alook-html-shell-ready" },
        source: frame.contentWindow,
        origin: "null",
      }))
    })
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "alook-html-render", html: expect.stringContaining("Themed") }),
      "*",
    )
    fireEvent.load(frame)
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "alook-html-theme", dark: false }), "*")
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-ready" }, source: frame.contentWindow, origin: "null" }))
    })
    expect(frame).toHaveClass("opacity-0")
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-theme-applied", colorScheme: "light" }, source: frame.contentWindow, origin: "null" }))
    })
    expect(frame).not.toHaveClass("opacity-0")
    expect(frame.style.colorScheme).toBe("light")
    for (const mode of ["dark", "light"] as const) {
      fireEvent.click(view.getByRole("button", { name: mode === "dark" ? "Dark" : "Light" }))
      await waitFor(() => expect(root).toHaveClass(mode))
      await waitFor(() => {
        const style = getComputedStyle(root)
        const variables = Object.fromEntries(["background", "foreground", "card", "secondary", "primary"].map((name) => [`--${name}`, style.getPropertyValue(`--${name}`).trim()]))
        expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: "alook-html-theme", dark: mode === "dark", variables: expect.objectContaining(variables) }), "*")
      })
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-theme-applied", colorScheme: mode }, source: frame.contentWindow, origin: "null" }))
      })
      await waitFor(() => expect(frame.style.colorScheme).toBe(mode))
      expect(view.getByTestId(tid.htmlPreviewFrame("theme-html"))).toBe(frame)
    }
  } finally {
    sheet.remove()
    if (originalClass === null) root.removeAttribute("class"); else root.setAttribute("class", originalClass)
    if (originalStyle === null) root.removeAttribute("style"); else root.setAttribute("style", originalStyle)
  }
})

it("keeps dark-mode frames hidden until theme-synced, honors reported author scheme, and resets on off-viewport remount", async () => {
  const root = document.documentElement
  const originalClass = root.getAttribute("class"), originalStyle = root.getAttribute("style")
  let intersect: IntersectionObserverCallback | undefined
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  localStorage.setItem(storageKey, "dark")
  const owner = createApplicationOwner("dark-theme-viewer")
  owners.push(owner)
  seedToken(owner, "dark-html", "/api/community/channels/c1/attachments/dark-html")
  try {
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false} storageKey={storageKey}>
          <HtmlAttachmentPreview attachment={{ id: "dark-html", kind: "file", name: "dark.html", url: "/api/community/channels/c1/attachments/dark-html", contentType: "text/html", size: "100 B" }} />
        </ThemeProvider>
      </ApplicationOwnerProvider>,
    )
    const preview = view.getByTestId(tid.htmlPreview("dark-html"))
    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const frame = view.getByTestId(tid.htmlPreviewFrame("dark-html")) as HTMLIFrameElement
    expect(frame).not.toHaveClass("scheme-light")
    expect(frame).toHaveClass("opacity-0")
    await waitFor(() => expect(frame.style.colorScheme).toBe("dark"))

    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-theme-applied", colorScheme: "light" }, source: frame.contentWindow, origin: "null" }))
    })
    expect(frame.style.colorScheme).toBe("light")
    expect(frame).toHaveClass("opacity-0")

    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-ready" }, source: frame.contentWindow, origin: "null" }))
    })
    expect(frame).not.toHaveClass("opacity-0")
    expect(frame.style.colorScheme).toBe("light")

    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-scheme", colorScheme: "dark" }, source: frame.contentWindow, origin: "null" }))
    })
    expect(frame.style.colorScheme).toBe("dark")

    act(() => intersect!([{ target: preview, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(view.queryByTestId(tid.htmlPreviewFrame("dark-html"))).toBeNull()

    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const remounted = view.getByTestId(tid.htmlPreviewFrame("dark-html")) as HTMLIFrameElement
    expect(remounted).toHaveClass("opacity-0")
    expect(remounted.style.colorScheme).toBe("dark")
  } finally {
    vi.unstubAllGlobals()
    if (originalClass === null) root.removeAttribute("class"); else root.setAttribute("class", originalClass)
    if (originalStyle === null) root.removeAttribute("style"); else root.setAttribute("style", originalStyle)
  }
})

it("reveals legacy cached frames after the fallback timer when alook-html-theme-applied never arrives, and clears it on remount", () => {
  vi.useFakeTimers()
  const root = document.documentElement
  const originalClass = root.getAttribute("class"), originalStyle = root.getAttribute("style")
  let intersect: IntersectionObserverCallback | undefined
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  localStorage.setItem(storageKey, "dark")
  const owner = createApplicationOwner("legacy-cache-viewer")
  owners.push(owner)
  seedToken(owner, "cached-html", "/api/community/channels/c1/attachments/cached-html")
  try {
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false} storageKey={storageKey}>
          <HtmlAttachmentPreview attachment={{ id: "cached-html", kind: "file", name: "cached.html", url: "/api/community/channels/c1/attachments/cached-html", contentType: "text/html", size: "100 B" }} />
        </ThemeProvider>
      </ApplicationOwnerProvider>,
    )
    const preview = view.getByTestId(tid.htmlPreview("cached-html"))
    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const frame = view.getByTestId(tid.htmlPreviewFrame("cached-html")) as HTMLIFrameElement
    expect(frame).toHaveClass("opacity-0")

    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-ready" }, source: frame.contentWindow, origin: "null" }))
    })
    act(() => { vi.advanceTimersByTime(279) })
    expect(frame).toHaveClass("opacity-0")
    act(() => { vi.advanceTimersByTime(1) })
    expect(frame).not.toHaveClass("opacity-0")

    // Unmounting before the fallback timer fires must cancel it for the remounted frame
    act(() => intersect!([{ target: preview, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const remounted = view.getByTestId(tid.htmlPreviewFrame("cached-html")) as HTMLIFrameElement
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "alook-html-ready" }, source: remounted.contentWindow, origin: "null" }))
    })
    act(() => { vi.advanceTimersByTime(100) })
    act(() => intersect!([{ target: preview, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const thirdFrame = view.getByTestId(tid.htmlPreviewFrame("cached-html")) as HTMLIFrameElement
    act(() => { vi.advanceTimersByTime(300) })
    expect(thirdFrame).toHaveClass("opacity-0")
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    if (originalClass === null) root.removeAttribute("class"); else root.setAttribute("class", originalClass)
    if (originalStyle === null) root.removeAttribute("style"); else root.setAttribute("style", originalStyle)
  }
})

it("defers THEME_PACK_CHANGE_EVENT postTheme reads to rAF during an active ViewTransition", async () => {
  const { THEME_PACK_CHANGE_EVENT } = await import("@/lib/theme/registry-core")
  const {
    holdThemeSwitchGuardForTransition,
    releaseThemeSwitchGuardForTransition,
    resetThemeSwitchGuardForTest,
  } = await import("@/lib/theme/theme-switch-guard")
  const rafQueue: FrameRequestCallback[] = []
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
  let intersect: IntersectionObserverCallback | undefined
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const owner = createApplicationOwner("vt-defer-viewer")
  owners.push(owner)
  seedToken(owner, "vt-html", "/api/community/channels/c1/attachments/vt-html")
  const post = vi.fn()
  try {
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} storageKey={storageKey}>
          <ThemeControls />
          <HtmlAttachmentPreview
            attachment={{
              id: "vt-html",
              kind: "file",
              name: "vt.html",
              url: "/api/community/channels/c1/attachments/vt-html",
              contentType: "text/html",
              size: "100 B",
            }}
          />
        </ThemeProvider>
      </ApplicationOwnerProvider>,
    )
    const preview = view.getByTestId(tid.htmlPreview("vt-html"))
    act(() => {
      intersect!(
        [{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
    })
    const frame = view.getByTestId(tid.htmlPreviewFrame("vt-html")) as HTMLIFrameElement
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: { postMessage: post } })
    fireEvent.load(frame)
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        data: { type: "alook-html-theme-applied", colorScheme: "light" },
        source: frame.contentWindow,
        origin: "null",
      }))
      window.dispatchEvent(new MessageEvent("message", {
        data: { type: "alook-html-ready" },
        source: frame.contentWindow,
        origin: "null",
      }))
    })
    act(() => {
      for (const cb of rafQueue.splice(0)) cb(16)
    })
    post.mockClear()

    // While a ViewTransition is active, toggling theme and firing THEME_PACK_CHANGE_EVENT must defer
    // postTheme until the transition settles so getComputedStyle never fires mid-ViewTransition.
    holdThemeSwitchGuardForTransition(42)
    fireEvent.click(view.getByRole("button", { name: "Dark" }))
    act(() => {
      const eventDetail = { detail: { packId: "technostalgia", mode: "dark" } }
      window.dispatchEvent(new CustomEvent(THEME_PACK_CHANGE_EVENT, eventDetail))
      window.dispatchEvent(new CustomEvent(THEME_PACK_CHANGE_EVENT, eventDetail))
    })
    expect(post).not.toHaveBeenCalled()
    expect(rafQueue).toHaveLength(0)

    act(() => {
      releaseThemeSwitchGuardForTransition(42)
    })
    expect(post).not.toHaveBeenCalled()
    expect(rafQueue).toHaveLength(1)

    act(() => {
      for (const cb of rafQueue.splice(0)) cb(32)
    })
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "alook-html-theme" }), "*")

    view.unmount()
  } finally {
    resetThemeSwitchGuardForTest()
    rafSpy.mockRestore()
    cancelSpy.mockRestore()
    vi.unstubAllGlobals()
  }
})
