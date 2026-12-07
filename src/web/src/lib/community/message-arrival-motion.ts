const ARRIVAL_DURATION_MS = 220
const ARRIVAL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)"
const MESSAGE_ARRIVAL_KEYFRAMES: Keyframe[] = [
  { opacity: 0, transform: "translate3d(0, 10px, 0)" },
  { opacity: 1, transform: "translate3d(0, 0, 0)" },
]

function prefersReducedMotion(element: Element | null | undefined): boolean {
  return Boolean(element?.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
}

export function playMessageMotion(
  element: Element | null | undefined,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
) {
  if (prefersReducedMotion(element)) return
  return element?.animate?.(frames, options)
}

export function playMessageArrivalMotion(
  element: Element | null | undefined,
  running?: Set<Animation>,
) {
  const animation = playMessageMotion(element, MESSAGE_ARRIVAL_KEYFRAMES, {
    duration: ARRIVAL_DURATION_MS,
    easing: ARRIVAL_EASING,
    fill: "backwards",
  })
  if (animation && running) {
    running.add(animation)
    const remove = () => { running.delete(animation) }
    void animation.finished.then(remove, remove)
  }
  return animation
}
