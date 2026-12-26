import type { ReactNode } from "react"
import { caveat, dmMono, dmSans, literata } from "@/app/fonts"
import technostalgia from "@/components/brand/technostalgia-community"
import "./globals.css"

export default function ReadmeCaptureLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      data-tn-mode="light"
      className={`${dmSans.variable} ${dmMono.variable} ${caveat.variable} ${literata.variable} h-full antialiased`}
    >
      <body className={technostalgia.theme}>{children}</body>
    </html>
  )
}
