import { Suspense } from "react"
import { GradientBackground } from "@/components/brand/gradient-background"
import MobileSignInClient from "./mobile-sign-in-client"

export default function MobileSignInPage() {
  return (
    <Suspense
      fallback={
        <div data-slot="auth-page" className="app-safe-auth-page relative flex min-h-svh flex-col">
          <GradientBackground />
        </div>
      }
    >
      <MobileSignInClient />
    </Suspense>
  )
}
