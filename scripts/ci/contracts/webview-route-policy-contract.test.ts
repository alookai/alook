import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import {
  classifyWebViewDocumentPolicy,
  shouldLockNativeViewport,
  shouldPreventWebViewGesture,
  webviewGestureContainmentBootstrapScript,
} from "../../../src/web/src/lib/native-app-routes"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const webAppRoot = resolve(repositoryRoot, "src/web/src/app")

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    return entry.isDirectory() ? listFiles(full) : [full]
  })
}

function routePathFromAppPage(absFilePath: string): string {
  const rel = toPosix(relative(webAppRoot, absFilePath))
  const dir = rel.replace(/(?:^|\/)page\.tsx$/, "")
  const segments = dir
    .split("/")
    .filter((segment) => segment.length > 0 && !(segment.startsWith("(") && segment.endsWith(")")))
  return segments.length === 0 ? "/" : `/${segments.join("/")}`
}

function runGestureBootstrap(pathname: string, options: { nativeRuntime: boolean; isTopFrame: boolean }): boolean {
  let listener: ((event: { preventDefault: () => void }) => void) | null = null
  const topObj = {}
  const winObj: Record<string, unknown> = {
    top: options.isTopFrame ? undefined : topObj,
    ...(options.nativeRuntime ? { __ALOOK_NATIVE_RUNTIME__: { platform: "ios", formFactor: "mobile" } } : {}),
  }
  if (options.isTopFrame) winObj.top = winObj

  runInNewContext(webviewGestureContainmentBootstrapScript, {
    window: winObj,
    location: { pathname },
    document: {
      addEventListener: (eventName: string, fn: (event: { preventDefault: () => void }) => void) => {
        if (eventName === "gesturestart") listener = fn
      },
    },
  })

  expect(listener).not.toBeNull()
  let prevented = false
  listener!({ preventDefault: () => { prevented = true } })
  return prevented
}

describe("WebView route policy and gesture containment contract", () => {
  it("classifies every App Router page explicitly and preserves public SEO/WCAG zoom", () => {
    const pageFiles = listFiles(webAppRoot)
      .filter((file) => toPosix(file).endsWith("/page.tsx"))
      .sort()
    expect(pageFiles.length).toBeGreaterThan(20)

    for (const file of pageFiles) {
      const route = routePathFromAppPage(file)
      const policy = classifyWebViewDocumentPolicy(route)
      if (route === "/c" || route.startsWith("/c/me")) {
        expect(policy, route).toBe("community-app")
      } else if (
        route === "/sign-in"
        || route === "/sign-in/mobile"
        || route === "/c/invite-shell"
      ) {
        expect(policy, route).toBe("dual-use-native")
      } else {
        expect(policy, route).toBe("public-web")
      }
    }
  })

  it("matches bootstrap script gesturestart prevention across public, native top-frame, and native iframe contexts", () => {
    const matrix: Array<{
      pathname: string
      expectedPolicy: ReturnType<typeof classifyWebViewDocumentPolicy>
      publicPrevent: boolean
      nativeTopPrevent: boolean
      nativeIframePrevent: boolean
    }> = [
      { pathname: "/c", expectedPolicy: "community-app", publicPrevent: true, nativeTopPrevent: true, nativeIframePrevent: true },
      { pathname: "/c/me", expectedPolicy: "community-app", publicPrevent: true, nativeTopPrevent: true, nativeIframePrevent: true },
      { pathname: "/c/channels/s1", expectedPolicy: "community-app", publicPrevent: true, nativeTopPrevent: true, nativeIframePrevent: true },
      { pathname: "/sign-in", expectedPolicy: "dual-use-native", publicPrevent: false, nativeTopPrevent: true, nativeIframePrevent: false },
      { pathname: "/sign-in/", expectedPolicy: "dual-use-native", publicPrevent: false, nativeTopPrevent: true, nativeIframePrevent: false },
      {
        pathname: "/sign-in/mobile",
        expectedPolicy: "dual-use-native",
        publicPrevent: false,
        nativeTopPrevent: true,
        nativeIframePrevent: false,
      },
      { pathname: "/c/invite/tok123456", expectedPolicy: "dual-use-native", publicPrevent: false, nativeTopPrevent: true, nativeIframePrevent: false },
      { pathname: "/c/invite-shell", expectedPolicy: "dual-use-native", publicPrevent: false, nativeTopPrevent: true, nativeIframePrevent: false },
      { pathname: "/c/demo", expectedPolicy: "dual-use-native", publicPrevent: false, nativeTopPrevent: true, nativeIframePrevent: false },
      { pathname: "/c/preview/abc", expectedPolicy: "preview", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/p/abc", expectedPolicy: "preview", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/auth/native/return", expectedPolicy: "auth-transport", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/api/auth/session", expectedPolicy: "auth-transport", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/", expectedPolicy: "public-web", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/demo", expectedPolicy: "public-web", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/contact", expectedPolicy: "public-web", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/c-fake", expectedPolicy: "public-web", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
      { pathname: "/sign-in-fake", expectedPolicy: "public-web", publicPrevent: false, nativeTopPrevent: false, nativeIframePrevent: false },
    ]

    for (const row of matrix) {
      expect(classifyWebViewDocumentPolicy(row.pathname), row.pathname).toBe(row.expectedPolicy)
      expect(shouldPreventWebViewGesture(row.pathname, false), `${row.pathname} public`).toBe(row.publicPrevent)
      expect(shouldPreventWebViewGesture(row.pathname, true), `${row.pathname} native top`).toBe(row.nativeTopPrevent)
      expect(shouldLockNativeViewport(row.pathname, false), `${row.pathname} public viewport`).toBe(false)
      expect(shouldLockNativeViewport(row.pathname, true), `${row.pathname} native viewport`).toBe(
        row.expectedPolicy === "dual-use-native",
      )

      expect(runGestureBootstrap(row.pathname, { nativeRuntime: false, isTopFrame: true }), `${row.pathname} vm public`).toBe(row.publicPrevent)
      expect(runGestureBootstrap(row.pathname, { nativeRuntime: true, isTopFrame: true }), `${row.pathname} vm native top`).toBe(row.nativeTopPrevent)
      expect(runGestureBootstrap(row.pathname, { nativeRuntime: true, isTopFrame: false }), `${row.pathname} vm native iframe`).toBe(row.nativeIframePrevent)
    }
  })

  it("forbids legacy 100vh / min-h-screen / h-screen utilities on declared /c, /sign-in, and /c/invite-shell app roots", () => {
    const legacyViewportHeightRe = /\b(?:min-h-screen|h-screen)\b|(?:\b(?:min-h|h)-\[100vh\])|(?:(?:min-)?height\s*:\s*100vh\b)/
    const guardedAppRootDirs = [
      resolve(webAppRoot, "c"),
      resolve(webAppRoot, "(auth)"),
      resolve(webAppRoot, "(public-community)"),
    ]
    const violations: string[] = []
    for (const dir of guardedAppRootDirs) {
      for (const file of listFiles(dir)) {
        const rel = toPosix(relative(repositoryRoot, file))
        if (!/\.(?:tsx|ts|css)$/.test(rel) || /\.(?:test|spec)\./.test(rel)) continue
        const lines = readFileSync(file, "utf8").split(/\r?\n/)
        lines.forEach((line, index) => {
          if (legacyViewportHeightRe.test(line)) {
            violations.push(`${rel}:${index + 1}: ${line.trim()}`)
          }
        })
      }
    }
    expect(violations).toEqual([])
  })
})
