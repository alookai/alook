import { useEffect, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type { MachineCapacitySummary } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import {
  MobileSignInDialog,
  MobileSignInDialogBody,
} from "../../../web/src/components/community/machines/mobile-sign-in-dialog"
import { SignInMobileCode } from "../../../web/src/app/(auth)/sign-in/sign-in-mobile-code"
import MobileSignInClient from "../../../web/src/app/(auth)/sign-in/mobile/mobile-sign-in-client"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { Card, CardContent } from "../../../web/src/components/ui/card"
import type { DesktopHandoffState } from "../../../web/src/hooks/use-mobile-sign-in-handoff"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { MachineSummary } from "../../../web/src/lib/community/bots/machines"

const FRESH = { updatedAt: Date.now() + 365 * 86_400_000 }
const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const STORY_USER = {
  id: "demo-lin",
  email: "lin@acme.dev",
  name: "Lin",
  discriminator: "1813",
  avatar: "/landing/people/lin.webp",
}

const SAMPLE_MACHINE: MachineSummary = {
  id: "m-work-mbp",
  displayName: "Work MacBook",
  hostname: "work-macbook.local",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.2.0",
  daemonVersion: "0.1.110",
  status: "online",
  lastSeenAt: minsAgo(0),
  createdAt: minsAgo(43_200),
  updatedAt: minsAgo(1),
  availableRuntimes: [
    {
      id: "claude",
      version: "1.0.5",
      status: "healthy",
      installMethod: "native",
      updateCapability: "supported",
    },
  ],
}

const SAMPLE_QR_URL = `https://alook.ai/sign-in/mobile#t=${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v"}`

const WAITING_STATE: DesktopHandoffState = {
  phase: "waiting",
  sessionId: "sess_preview_0123456789",
  qrUrl: SAMPLE_QR_URL,
  code: "482910",
  expiresAt: Date.now() + 58_000,
  remainingSec: 58,
}

const CONFIRM_STATE: DesktopHandoffState = {
  phase: "confirm",
  sessionId: "sess_preview_0123456789",
  deviceHint: "iPhone",
  expiresAt: Date.now() + 28_000,
  remainingSec: 28,
  approving: false,
}

const SUCCESS_STATE: DesktopHandoffState = {
  phase: "approved",
}

const EXPIRED_STATE: DesktopHandoffState = {
  phase: "terminal",
  reason: "expired",
}

function seedMachines(
  client: NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>["queryClient"],
  machines: MachineSummary[],
) {
  const capacity: MachineCapacitySummary = {
    isFounder: false,
    plan: { id: "house", displayName: "House" },
    limit: 3,
    ownedCount: machines.length,
    onlineCount: machines.length,
  }
  client.setQueryData(
    communityKeys.machines(),
    { machines, complete: true, observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(
    [...communityKeys.machines(), "observations"],
    { quotas: [], machineCapacity: capacity },
    FRESH,
  )
  client.setQueryData(
    communityKeys.bots(),
    { bots: [{ id: "bot-1", name: "Livia", machineId: SAMPLE_MACHINE.id }], observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(["community", "latest-daemon-version"], { version: "0.1.110" }, FRESH)
}

function SeededMachines({
  machines,
  children,
}: {
  machines: MachineSummary[]
  children: ReactNode
}) {
  const registry = useOptionalCommunityDbRegistry()
  const client = registry?.queryClient
  useState(() => {
    if (client) seedMachines(client, machines)
    return true
  })
  useEffect(() => {
    if (client) seedMachines(client, machines)
  }, [client, machines])
  return <>{children}</>
}

function MachinesColumn({ machines }: { machines: MachineSummary[] }) {
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <SeededMachines machines={machines}>
          <AppSurface className="flex h-160 w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border/80">
            <MachineList />
          </AppSurface>
        </SeededMachines>
      </CurrentUserProvider>
    </Fixtures>
  )
}

function ModalFrame({
  label,
  state,
}: {
  label: string
  state: DesktopHandoffState
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="grid gap-4 rounded-xl bg-background p-6 text-sm ring-1 ring-foreground/10">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-base leading-none font-medium text-foreground">
            Sign in on mobile
          </h2>
          {state.phase === "waiting" ? (
            <p className="text-sm text-muted-foreground">
              Scan with your phone or enter this code on Alook.
            </p>
          ) : null}
        </div>
        <MobileSignInDialogBody
          state={state}
          onRefresh={fn()}
          onApprove={fn()}
          onReject={fn()}
          onClose={fn()}
        />
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/Mobile Sign-In Handoff",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Desktop-to-mobile QR and 6-digit code sign-in handoff: "
          + "/c/me/machines entry, 4-state modal, /sign-in 6-digit fallback, "
          + "and /sign-in/mobile trampoline + already-signed-in notice.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const MachinesEntry: Story = {
  render: () => (
    <div className="grid min-h-screen grid-cols-1 gap-6 bg-background p-6 xl:grid-cols-2">
      <MachinesColumn machines={[]} />
      <MachinesColumn machines={[SAMPLE_MACHINE]} />
    </div>
  ),
}

export const ModalFourStates: Story = {
  render: () => (
    <div className="grid min-h-screen grid-cols-1 items-start gap-6 bg-muted/30 p-8 sm:grid-cols-2">
      <ModalFrame label="1. Waiting (QR + 6-digit code)" state={WAITING_STATE} />
      <ModalFrame label="2. Desktop confirm" state={CONFIRM_STATE} />
      <ModalFrame label="3. Success" state={SUCCESS_STATE} />
      <ModalFrame label="4. Expired" state={EXPIRED_STATE} />
    </div>
  ),
}

export const ModalDialogLive: Story = {
  render: () => (
    <div className="min-h-screen bg-background p-6">
      <MobileSignInDialog open onOpenChange={fn()} previewState={WAITING_STATE} />
    </div>
  ),
}

export const SignInSixDigitAndNotice: Story = {
  render: () => (
    <div className="grid min-h-screen grid-cols-1 items-start gap-6 bg-muted/30 p-6 lg:grid-cols-3">
      <Card className="overflow-hidden rounded-xl bg-card p-0 shadow-xs ring-1 ring-foreground/10">
        <CardContent className="p-0">
          <SignInMobileCode onBack={fn()} previewState={{ phase: "idle" }} />
        </CardContent>
      </Card>
      <div className="overflow-hidden rounded-xl ring-1 ring-foreground/10">
        <MobileSignInClient previewMode="already-signed-in" />
      </div>
      <div className="overflow-hidden rounded-xl ring-1 ring-foreground/10">
        <MobileSignInClient previewMode="trampoline" />
      </div>
    </div>
  ),
}
