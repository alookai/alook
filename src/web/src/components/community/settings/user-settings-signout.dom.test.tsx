import { useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  act,
  fireEvent,
  installMatchMediaMock,
  render,
  screen,
  setupUser,
  waitFor,
  within,
} from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { tid } from "@/lib/community/testids"
import { UserSettings } from "./user-settings"

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, {
    error: mocks.toastError,
    success: mocks.toast,
    warning: mocks.toast,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))
vi.mock("@/hooks/community/use-billing", () => ({ useBilling: () => ({}) }))
vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingContent: () => null }))

beforeAll(() => {
  installMatchMediaMock(false)
})

beforeEach(() => {
  vi.clearAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function NestedUserSettingsHarness({ onLogout }: { onLogout: () => void | Promise<unknown> }) {
  const [open, setOpen] = useState(true)
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }))
  return (
    <QueryClientProvider client={queryClient}>
      <CommunityTestProvider client={queryClient}>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent showCloseButton={false}>
            <UserSettings
              onClose={() => setOpen(false)}
              userId="u_1"
              userName="Alice"
              userEmail="alice@example.test"
              aboutMe=""
              avatar="A"
              statusEmoji={null}
              statusText={null}
              billingEnabled={false}
              computerUseEnabled={false}
              desktopStartupEnabled={false}
              webNotificationsEnabled={false}
              onSave={vi.fn()}
              onLogout={onLogout}
              onAccountDeleted={vi.fn().mockResolvedValue(undefined)}
            />
          </DialogContent>
        </Dialog>
      </CommunityTestProvider>
    </QueryClientProvider>
  )
}

describe("UserSettings Sign Out confirmation", () => {
  it(
    "focuses Cancel on open, closes only confirm on Escape/Cancel, locks while pending, and shows inline Alert",
    async () => {
      const user = setupUser()
      let pending = deferred<void>()
      const onLogout = vi.fn(() => pending.promise)

      render(<NestedUserSettingsHarness onLogout={onLogout} />)

      const settingsDialog = screen.getByRole("dialog")
      const signOutTrigger = within(settingsDialog).getByRole("button", { name: "Sign out" })

      // (a) Opening confirmation focuses Cancel and does not invoke onLogout.
      await user.click(signOutTrigger)
      const confirmDialog = await screen.findByRole("alertdialog", { name: "Sign out of Alook?" })
      expect(onLogout).not.toHaveBeenCalled()
      const cancelBtn = within(confirmDialog).getByRole("button", { name: "Cancel" })
      await waitFor(() => expect(cancelBtn).toHaveFocus())

      // (b) Escape closes ONLY confirm dialog, keeps UserSettings open, and restores focus to Sign out trigger.
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
      expect(screen.getByRole("dialog")).toBeVisible()
      await waitFor(() => expect(signOutTrigger).toHaveFocus())

      // Re-open and cancel via Cancel button -> keeps UserSettings open.
      await user.click(signOutTrigger)
      const confirmAgain = await screen.findByRole("alertdialog", { name: "Sign out of Alook?" })
      await user.click(within(confirmAgain).getByRole("button", { name: "Cancel" }))
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
      expect(screen.getByRole("dialog")).toBeVisible()

      // (c) Confirm locks both buttons, blocks Escape while pending, and prevents double-submit.
      await user.click(signOutTrigger)
      const pendingDialog = await screen.findByRole("alertdialog", { name: "Sign out of Alook?" })
      const confirmBtn = within(pendingDialog).getByTestId(tid.settingsLogoutConfirm)
      fireEvent.click(confirmBtn)
      fireEvent.click(confirmBtn)
      expect(onLogout).toHaveBeenCalledTimes(1)
      expect(within(pendingDialog).getByRole("button", { name: "Signing out…" })).toBeDisabled()
      expect(within(pendingDialog).getByRole("button", { name: "Cancel" })).toBeDisabled()

      fireEvent.keyDown(pendingDialog, { key: "Escape" })
      expect(screen.getByRole("alertdialog", { name: "Sign out of Alook?" })).toBeVisible()

      // (d) Rejection stays open with calm inline Alert, zero toasts, and allows retry.
      await act(async () => {
        pending.reject(new Error("network down"))
      })
      await waitFor(() => expect(within(pendingDialog).getByRole("alert")).toHaveTextContent("Failed to log out"))
      expect(mocks.toastError).not.toHaveBeenCalled()
      expect(mocks.toast).not.toHaveBeenCalled()
      expect(within(pendingDialog).getByTestId(tid.settingsLogoutConfirm)).toBeEnabled()

      pending = deferred<void>()
      fireEvent.click(within(pendingDialog).getByTestId(tid.settingsLogoutConfirm))
      expect(onLogout).toHaveBeenCalledTimes(2)
      await act(async () => {
        pending.resolve()
      })
      expect(mocks.toastError).not.toHaveBeenCalled()
    },
  )
})
