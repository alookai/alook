import { Suspense } from "react"
import { GradientBackground } from "@/components/brand/gradient-background"
import SignInPageClient from "./sign-in-client"

function SignInPageBackdrop() {
  return (
    <div
      data-slot="auth-page"
      className="app-safe-auth-page relative flex min-h-svh flex-col sm:items-center sm:justify-center"
    >
      <GradientBackground />
    </div>
  )
}

export default function SignInPage() {
  return (
    <Suspense fallback={<SignInPageBackdrop />}>
      <SignInPageClient />
    </Suspense>
  )
}
