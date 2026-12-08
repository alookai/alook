export type ImageDimensions = { width: number; height: number }
export type RectBounds = { left: number; top: number; width: number; height: number }

export function validImageDimensions(width?: number, height?: number): ImageDimensions | undefined {
  if (
    width === undefined
    || height === undefined
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
  ) return undefined

  return { width, height }
}

export function computePaintedImageRect({
  frame,
  natural,
  maxDimensions,
  view,
}: {
  frame: RectBounds
  natural: ImageDimensions | undefined
  maxDimensions: ImageDimensions | undefined
  view: { scale: number; x: number; y: number }
}): RectBounds | null {
  if (frame.width <= 0 || frame.height <= 0 || !natural) return null
  const boxWidth = Math.min(frame.width, maxDimensions?.width ?? frame.width)
  const boxHeight = Math.min(frame.height, maxDimensions?.height ?? frame.height)
  if (boxWidth <= 0 || boxHeight <= 0) return null
  const fitScale = Math.min(boxWidth / natural.width, boxHeight / natural.height)
  const width = natural.width * fitScale * view.scale
  const height = natural.height * fitScale * view.scale
  const left = frame.left + frame.width / 2 + view.x - width / 2
  const top = frame.top + frame.height / 2 + view.y - height / 2
  return { left, top, width, height }
}

export function isPointInsidePaintedImage({
  point,
  frame,
  natural,
  maxDimensions,
  view,
}: {
  point: { x: number; y: number }
  frame: RectBounds
  natural: ImageDimensions | undefined
  maxDimensions: ImageDimensions | undefined
  view: { scale: number; x: number; y: number }
}): boolean {
  const painted = computePaintedImageRect({ frame, natural, maxDimensions, view })
  if (!painted) return false
  return (
    point.x >= painted.left
    && point.x <= painted.left + painted.width
    && point.y >= painted.top
    && point.y <= painted.top + painted.height
  )
}
