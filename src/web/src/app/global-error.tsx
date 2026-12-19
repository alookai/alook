"use client"

import { isTauri } from "@alook/shared/mode"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { reloadForLatestDocument } from "@/lib/business-schema-lifecycle"
import { resolveErrorHomeHref } from "@/lib/native-app-routes"

function reloadSafely() {
  try {
    void Promise.resolve(reloadForLatestDocument()).catch(() => {
      window.location.reload()
    })
  } catch {
    window.location.reload()
  }
}

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const hydrated = useHydratedClient()
  const pathname = hydrated && typeof window !== "undefined" ? window.location.pathname : null
  const homeHref = resolveErrorHomeHref(undefined, pathname, hydrated && isTauri())
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          backgroundColor: "#f7f5f2",
          color: "#1f1a15",
        }}
      >
        <main
          role="alert"
          style={{
            width: "100%",
            maxWidth: "420px",
            borderRadius: "16px",
            border: "1px solid rgba(31, 26, 21, 0.12)",
            backgroundColor: "#ffffff",
            padding: "24px",
            boxShadow: "0 8px 24px rgba(31, 26, 21, 0.08)",
          }}
        >
          <h1 style={{ margin: "0 0 8px", fontSize: "18px", fontWeight: 600, lineHeight: 1.35 }}>
            Something went wrong
          </h1>
          <p style={{ margin: "0 0 20px", fontSize: "14px", lineHeight: 1.55, color: "#5c534a" }}>
            An unexpected error occurred while loading the application. You can try again or return home.
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <button
              type="button"
              onClick={reset}
              style={{
                height: "40px",
                padding: "0 16px",
                borderRadius: "10px",
                border: "none",
                backgroundColor: "#1f1a15",
                color: "#ffffff",
                fontSize: "14px",
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              Try again
            </button>
            <button
              type="button"
              onClick={reloadSafely}
              style={{
                height: "40px",
                padding: "0 16px",
                borderRadius: "10px",
                border: "1px solid rgba(31, 26, 21, 0.16)",
                backgroundColor: "transparent",
                color: "#1f1a15",
                fontSize: "14px",
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              Reload
            </button>
            {/* Hard navigation is intentional in global-error because RootLayout/Router context may be unavailable. */}
            <a
              href={homeHref}
              style={{
                display: "inline-flex",
                alignItems: "center",
                height: "40px",
                padding: "0 16px",
                borderRadius: "10px",
                border: "1px solid rgba(31, 26, 21, 0.16)",
                backgroundColor: "transparent",
                color: "#1f1a15",
                fontSize: "14px",
                fontWeight: 500,
                textDecoration: "none",
              }}
            >
              Go home
            </a>
          </div>
        </main>
      </body>
    </html>
  )
}
