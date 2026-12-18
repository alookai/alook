import React, { useEffect } from "react"
import { expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { useCommunityViewSource } from "./use-community-view-source"

it("resumes a mounted effect after confirmation and retires its eligible signal on account loss", async () => {
  const owner = await createCommunityQueryOwner()
  owner.registry.bindAuthentication(() => undefined, async () => {})
  const accepted = vi.fn()
  const cleanup = vi.fn()
  const hook = renderHook(() => {
    const source = useCommunityViewSource("restored-effect")
    useEffect(() => {
      const assert = source.tryCapture()
      if (!assert) return
      accepted(assert)
      return cleanup
    }, [source])
    return source
  }, { wrapper: ({ children }: React.PropsWithChildren) => <CommunityTestProvider client={owner.client} registry={owner.registry}>{children}</CommunityTestProvider> })
  const signal = hook.result.current.signal
  expect(accepted).not.toHaveBeenCalled()
  expect(hook.result.current.tryCapture()).toBeUndefined()
  expect(() => hook.result.current.capture()()).toThrow(expect.objectContaining({ name: "AbortError" }))
  act(() => {
    owner.registry.bindAuthentication(() => "viewer", async () => {})
    owner.registry.confirmAuthentication()
  })
  expect(accepted).toHaveBeenCalledOnce()
  expect(signal.aborted).toBe(true)
  const confirmedSignal = hook.result.current.signal
  const assert = accepted.mock.calls[0][0] as () => void
  expect(assert).not.toThrow()
  act(() => owner.registry.bindAuthentication(() => undefined, async () => {}))
  expect(hook.result.current.tryCapture()).toBeTypeOf("function")
  expect(hook.result.current.signal).toBe(confirmedSignal)
  expect(accepted).toHaveBeenCalledOnce()
  act(() => owner.registry.bindAuthentication(() => "B", async () => {}))
  expect(cleanup).toHaveBeenCalledOnce()
  expect(confirmedSignal.aborted).toBe(true)
  expect(hook.result.current.tryCapture()).toBeUndefined()
  expect(assert).toThrow(expect.objectContaining({ name: "AbortError" }))
  hook.unmount()
  expect(signal.aborted).toBe(true)
})

it("declines a capture after retirement and preserves unexpected errors", async () => {
  const owner = await createCommunityQueryOwner()
  const hook = renderHook(() => useCommunityViewSource("capture-errors"), {
    wrapper: ({ children }: React.PropsWithChildren) => <CommunityTestProvider client={owner.client} registry={owner.registry}>{children}</CommunityTestProvider>,
  })
  const check = vi.spyOn(owner.registry, "assertOnlineAccount").mockImplementation(() => { throw new Error("Unexpected guard failure") })
  expect(() => hook.result.current.tryCapture()).toThrow("Unexpected guard failure")
  check.mockRestore()
  act(() => hook.result.current.retire())
  expect(hook.result.current.tryCapture()).toBeUndefined()
  expect(() => hook.result.current.capture()()).toThrow(expect.objectContaining({ name: "AbortError" }))
})

it("publishes a fresh non-aborted render-time signal under StrictMode and after retire/restore", async () => {
  const owner = await createCommunityQueryOwner()
  const renderedSignals: AbortSignal[] = []
  let latestSource!: ReturnType<typeof useCommunityViewSource>
  function StrictProbe({ enabled }: { enabled: boolean }) {
    const source = useCommunityViewSource("strict-community", enabled)
    renderedSignals.push(source.signal)
    latestSource = source
    return null
  }
  const view = renderHook(
    ({ enabled }: { enabled: boolean }) => {
      const source = useCommunityViewSource("strict-hook", enabled)
      renderedSignals.push(source.signal)
      return source
    },
    {
      initialProps: { enabled: true },
      wrapper: ({ children }: React.PropsWithChildren) => (
        <React.StrictMode>
          <CommunityTestProvider client={owner.client} registry={owner.registry}>
            <StrictProbe enabled />
            {children}
          </CommunityTestProvider>
        </React.StrictMode>
      ),
    },
  )
  const currentSignal = view.result.current.signal
  expect(currentSignal.aborted).toBe(false)
  expect(currentSignal).toBe(view.result.current.capture().signal)
  expect(latestSource.signal.aborted).toBe(false)
  expect(latestSource.signal).toBe(latestSource.capture().signal)

  act(() => view.result.current.retire())
  expect(currentSignal.aborted).toBe(true)
  view.rerender({ enabled: false })
  view.rerender({ enabled: true })
  const restoredSignal = view.result.current.signal
  expect(restoredSignal.aborted).toBe(false)
  expect(restoredSignal).not.toBe(currentSignal)
  expect(restoredSignal).toBe(view.result.current.capture().signal)
  view.unmount()
})
