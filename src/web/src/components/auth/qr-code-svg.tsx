"use client"

import { encodeQrCode } from "@/lib/community/qr-code"

const DEFAULT_QR_SIZE = 192
const QR_WRAP =
  "inline-flex items-center justify-center rounded-xl border border-border/70 bg-white p-3.5 shadow-xs"

const QR_ERR =
  "flex items-center justify-center rounded-xl border border-border/80 "
  + "bg-muted/30 p-4 text-center text-xs text-muted-foreground"

export function QrCodeSvg({
  value,
  size = DEFAULT_QR_SIZE,
  ariaLabel,
  errorLabel,
  testId,
}: {
  value: string
  size?: number
  ariaLabel: string
  errorLabel: string
  testId?: string
}) {
  let matrix: ReturnType<typeof encodeQrCode> | null = null
  try {
    matrix = encodeQrCode(value)
  } catch {
    matrix = null
  }

  if (!matrix) {
    return (
      <div style={{ width: size, height: size }} className={QR_ERR}>
        {errorLabel}
      </div>
    )
  }

  return (
    <div className={QR_WRAP}>
      <svg
        data-testid={testId}
        role="img"
        aria-label={ariaLabel}
        viewBox={`0 0 ${matrix.size} ${matrix.size}`}
        width={size}
        height={size}
        shapeRendering="crispEdges"
        className="text-black"
      >
        <rect width={matrix.size} height={matrix.size} className="fill-white" />
        <path d={matrix.pathData} fill="currentColor" />
      </svg>
    </div>
  )
}
