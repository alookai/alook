import * as React from "react"
import { renderToReadableStream } from "react-dom/server.browser"
import { hydrateRoot, type Root } from "react-dom/client"
import { act } from "@/test/react-dom-harness"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("@/hooks/community/use-me-route-memory", () => ({ useMeRouteMemory: () => {}, useLegacyWorkRedirect: () => {} }))
vi.mock("./community-me-routes-bundle", () => ({
  FriendsRoute: () => null,
  BotsRoute: () => null,
  MachinesRoute: () => null,
  WorkThreadsRoute: () => null,
  MessageRoute: () => null,
  PrivacyRoute: () => null,
  ScheduleRoute: () => null,
  ServerSettingsRoute: () => null,
  MeSidebar: () => null,
}))
vi.mock("./community-pending-frame", () => ({ CommunityPendingFrame: () => <div>Loading target</div> }))

function conversationConsumer(useFrame: typeof import("./community-route-context").useCommunityRouteFrame) {
  return function ServerConversationRoute({ channelId }: { channelId: string }) {
    const { breakpoint } = useFrame()
    return <main data-channel={channelId} data-breakpoint={breakpoint}><input aria-label="Composer" defaultValue="SSR draft" /></main>
  }
}

function Application({ Route, Frame, href, breakpoint }: { Route: React.ComponentType<{ href: string; routeCommitted: boolean }>; Frame: typeof import("./community-route-context").CommunityRouteContext; href: string; breakpoint: "unknown" | "desktop" }) {
  const value = React.useMemo(() => ({ breakpoint }), [breakpoint])
  return <Frame value={value as never}><Route href={href} routeCommitted /></Frame>
}

let root: Root | undefined
let container: HTMLDivElement | undefined
let releaseLoading = () => {}
let clientRead: Promise<void> | undefined
afterEach(async () => {
  releaseLoading()
  await clientRead
  await act(async () => { root?.unmount() })
  container?.remove()
  root = undefined
  container = undefined
  clientRead = undefined
  for (const path of ["../channels/server-conversation-route", "./community-me-routes-bundle"]) vi.doUnmock(path)
  vi.resetModules()
})

it.each([
  ["ordinary-thread", "/c/channels/server/ordinary-thread", "../channels/server-conversation-route", "ServerConversationRoute"],
  ["forum-child", "/c/channels/server/forum-child", "../channels/server-conversation-route", "ServerConversationRoute"],
  ["friends", "/c/me/friends", "./community-me-routes-bundle", "FriendsRoute"],
  ["bots", "/c/me/bots", "./community-me-routes-bundle", "BotsRoute"],
  ["machines", "/c/me/machines", "./community-me-routes-bundle", "MachinesRoute"],
])("keeps the original %s SSR input while the client consumer module loads", async (_shape, href, path, exportName) => {
  vi.resetModules()
  const serverFrame = await import("./community-route-context")
  vi.doMock(path, () => ({ [exportName]: conversationConsumer(serverFrame.useCommunityRouteFrame) }))
  const server = await import("./community-module-route")
  const stream = await renderToReadableStream(<Application Route={server.CommunityModuleRoute} Frame={serverFrame.CommunityRouteContext} href={href} breakpoint="unknown" />)
  await stream.allReady
  const html = await new Response(stream).text()
  container = document.createElement("div")
  container.innerHTML = html
  document.body.appendChild(container)
  const composer = container.querySelector("input")!
  expect(composer).not.toBeNull()
  composer.value = "Early user draft"
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  releaseLoading = release
  let started!: () => void
  const loading = new Promise<void>(resolve => { started = resolve })
  vi.resetModules()
  const clientFrame = await import("./community-route-context")
  vi.doUnmock(path)
  vi.doMock(path, async () => {
    started()
    await gate
    return { [exportName]: conversationConsumer(clientFrame.useCommunityRouteFrame) }
  })
  const recoveries: unknown[] = []
  let clientModule!: typeof import("./community-module-route")
  clientRead = import("./community-module-route").then(module => {
    clientModule = module
    act(() => {
      root = hydrateRoot(container!, <Application Route={module.CommunityModuleRoute} Frame={clientFrame.CommunityRouteContext} href={href} breakpoint="unknown" />, {
        onRecoverableError: error => { recoveries.push(error) },
      })
    })
  })
  await loading
  await act(async () => {})
  expect(container.querySelector("input")).toBe(composer)
  expect(composer.value).toBe("Early user draft")
  await act(async () => { release(); await clientRead; await Promise.resolve() })
  await act(async () => {
    root?.render(<Application Route={clientModule.CommunityModuleRoute} Frame={clientFrame.CommunityRouteContext} href={href} breakpoint="desktop" />)
  })
  expect(container.querySelector("input")).toBe(composer)
  expect(composer.value).toBe("Early user draft")
  expect(container.querySelector("main")).toHaveAttribute("data-breakpoint", "desktop")
  expect(recoveries).toEqual([])
})
