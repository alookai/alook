import * as m from "#paraglide/messages"
import "@/app/public-utilities.css"
import type { Metadata } from "next"
import { BRAND_SLOGAN } from "@/lib/brand-copy"

export const metadata: Metadata = {
  title: m.auth_meta_title(),
  description: BRAND_SLOGAN,
  robots: { index: false, follow: true },
  alternates: { canonical: "/sign-in" },
}

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <>{children}</>
}
