import { useEffect, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { expect, waitFor } from "storybook/test"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"
import { overwriteGetLocale } from "../../../web/.cache/paraglide/runtime"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { PairMachineSheet } from "../../../web/src/components/community/machines/pair-machine-sheet"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import {
  resetDesktopSshSupportForTest,
  type DiscoveredSshHost, type ExistingSshMachineRef, type SshPairProgressEvent,
} from "../../../web/src/lib/community/desktop-ssh-remote"

const TOKEN = "cmt_0123456789abcdef0123456789abcdef"
const USER = {
  id: "demo-lin", email: "lin@acme.dev", name: "Lin",
  discriminator: "1813", avatar: "/landing/people/lin.webp",
}
const makeHost = (
  alias: string, hostname: string, user: string, extra?: Partial<DiscoveredSshHost>,
): DiscoveredSshHost => ({
  id: `${extra?.source ?? "ssh_config"}:${alias}`,
  alias, hostname, user, port: 22, source: "ssh_config", hasProxy: false, ...extra,
})
const HOSTS: readonly DiscoveredSshHost[] = [
  makeHost("prod-gpu-01", "10.0.1.42", "ubuntu"),
  makeHost("staging-bastion", "172.16.4.18", "deploy", { port: 2222, hasProxy: true }),
  makeHost("build-runner-04", "192.168.12.88", "ci", { source: "known_hosts" }),
]
const EXISTING: readonly ExistingSshMachineRef[] = [
  { id: "m-gpu-online", hostname: "prod-gpu-01", displayName: "Prod GPU", status: "online" },
  { id: "m-staging-off", hostname: "staging-bastion", displayName: "Staging", status: "offline" },
]
class StoryChannel<T = unknown> {
  onmessage: (payload: T) => void = () => {}
}
type Scenario = "hosts" | "progress" | "error-host-key"

function RemoteSshPreview({ scenario, locale = "en", textScale = 100, expandManual = false }: {
  scenario: Scenario
  locale?: "en" | "zh-CN"
  textScale?: 100 | 125
  expandManual?: boolean
}) {
  const [token, setToken] = useState<string | null>(TOKEN)
  const [ready, setReady] = useState(false)
  overwriteGetLocale(() => locale)

  useEffect(() => {
    overwriteGetLocale(() => locale)
    document.documentElement.lang = locale
    const prevFont = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = textScale === 125 ? "20px" : ""
    resetDesktopSshSupportForTest()
    const win = window as unknown as Record<string, unknown>
    const saved = { __TAURI__: win.__TAURI__, __ALOOK_NATIVE_RUNTIME__: win.__ALOOK_NATIVE_RUNTIME__ }
    win.__ALOOK_NATIVE_RUNTIME__ = { formFactor: "desktop", platform: "macos" }
    win.__TAURI__ = {
      core: {
        Channel: StoryChannel,
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "daemon_runtime_capability") return { available: true, reason: null, nodeVersion: "22.14.0" }
          if (cmd === "ssh_discover_hosts") return { sshAvailable: true, hosts: HOSTS }
          const runId = String(args?.runId ?? "preview")
          const ch = args?.onProgress as StoryChannel<SshPairProgressEvent> | undefined
          if (scenario === "progress") {
            setTimeout(() => ch?.onmessage({ runId, stage: "connect", status: "ok" }), 30)
            return new Promise(() => {})
          }
          return { ok: false, runId, errorCode: "unknown_host_key", recoveryCommand: "ssh -- prod-gpu-01" }
        },
      },
    }
    let disposed = false
    void Promise.resolve().then(() => { if (!disposed) setReady(true) })
    const find = <T extends HTMLElement>(sel: string, match: (t: string) => boolean) =>
      Array.from(document.querySelectorAll<T>(sel)).find((el) => match(el.textContent?.trim() ?? ""))
    const timer = setInterval(() => {
      const tabLabel = locale === "zh-CN" ? "远程 SSH" : "Remote SSH" // cjk-fixture
      const tab = find<HTMLElement>('[role="tab"]', (t) => t === tabLabel)
      if (!tab) return
      if (tab.getAttribute("data-active") === null && tab.getAttribute("aria-selected") !== "true") {
        tab.click()
        return
      }
      if (scenario === "hosts") {
        if (expandManual) {
          const label = locale === "zh-CN" ? "手动输入地址连接" : "Connect by address" // cjk-fixture
          const toggle = find<HTMLButtonElement>("button", (t) => t.includes(label))
          if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click()
        }
        if (document.querySelector('[data-ssh-view="hosts"]')) clearInterval(timer)
        return
      }
      const btn = document.querySelector<HTMLButtonElement>('[data-ssh-host="prod-gpu-01"] button')
      if (btn) {
        btn.click()
        clearInterval(timer)
      }
    }, 60)
    return () => {
      disposed = true
      clearInterval(timer)
      document.documentElement.style.fontSize = prevFont
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(win, k)
        else win[k] = v
      }
    }
  }, [expandManual, locale, scenario, textScale])

  return (
    <Fixtures accountId={USER.id}>
      <CurrentUserProvider initialUser={USER}>
        <AppSurface className="flex h-screen w-full items-center justify-center bg-background">
          {ready ? (
            <PairMachineSheet
              open onOpenChange={() => {}} pendingTokenId={token} connectedHostname={null}
              setPendingTokenId={(next) => { if (next) setToken(next) }}
              existingMachines={scenario === "hosts" && locale === "en" ? EXISTING : undefined}
            />
          ) : null}
        </AppSurface>
      </CurrentUserProvider>
    </Fixtures>
  )
}

async function assertSheetReady(selector: string) {
  const target = await waitFor(async () => {
    const el = document.querySelector<HTMLElement>(selector)
    await expect(el).not.toBeNull()
    return el!
  })
  const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!
  const tabList = sheet.querySelector<HTMLElement>('[data-slot="tabs-list"]')!
  await expect(tabList.getBoundingClientRect().width).toBeLessThan(sheet.getBoundingClientRect().width - 40)
  await expect(sheet.querySelectorAll('[data-ssh-view] hr, [data-ssh-view] [data-slot="separator"]').length).toBe(0)
  return target
}
const playFor = (selector: string) => async () => { await assertSheetReady(selector) }

const meta = {
  title: "Web/Business/Machines Remote SSH",
  component: RemoteSshPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: [
        http.post("*/api/community/machines/pair", () => communityJson({ tokenId: TOKEN })),
        http.post("*/api/community/machines/:id/reconnect", () => communityJson({ tokenId: TOKEN })),
        ...previewNetworkHandlers,
      ],
    },
  },
} satisfies Meta<typeof RemoteSshPreview>

export default meta
type Story = StoryObj<typeof meta>

export const HostDiscovery: Story = {
  args: { scenario: "hosts", expandManual: true },
  play: async () => {
    await assertSheetReady('[data-ssh-view="hosts"] form')
    await expect(document.querySelector('[data-ssh-host="prod-gpu-01"]')?.textContent).toContain("Connected")
    await expect(document.querySelector('[data-ssh-host="staging-bastion"]')?.textContent).toContain("Reconnect")
  },
}
export const ProgressSteps: Story = {
  args: { scenario: "progress" },
  play: playFor('[data-ssh-view="progress"]'),
}
export const ErrorStates: Story = {
  args: { scenario: "error-host-key" },
  play: async () => {
    const alertCard = await assertSheetReady('[data-ssh-error="unknown_host_key"] [role="alert"]')
    const pLeft = alertCard.querySelector("p")!.getBoundingClientRect().left
    const hLeft = alertCard.querySelector("h3")!.getBoundingClientRect().left
    await expect(Math.abs(pLeft - hLeft)).toBeLessThanOrEqual(1)
  },
}
export const ZhCn125: Story = {
  args: { scenario: "hosts", locale: "zh-CN", textScale: 125, expandManual: true },
  play: playFor('[data-ssh-view="hosts"] form'),
}
