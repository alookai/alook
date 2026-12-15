import type { Metadata } from "next"
import { Suspense } from "react"
import { DemoPageClient } from "./demo-page-client"

export const metadata: Metadata = { title: "Alook", robots: { index: false, follow: false } }

export default function DemoPage() {
  return (
    <Suspense fallback={null}>
      <DemoPageClient />
    </Suspense>
  )
}
