import { gsap } from "gsap"

export type ConnectReplayTimeline = gsap.core.Timeline

const INLINE_TARGETS = "[data-demo-frame],[data-demo-pointer],[data-command-text],[data-terminal-caret],[data-terminal-newline],[data-paste-key],[data-enter-key]"

export function clearConnectMachineInlineStyles(root: HTMLElement): void {
  const targets = root.querySelectorAll<HTMLElement>(INLINE_TARGETS)
  if (targets.length > 0) gsap.set(targets, { clearProps: "all" })
  root.removeAttribute("data-demo-action")
}

export function createConnectMachineScene(root: HTMLElement, onComplete: () => void): ConnectReplayTimeline {
  const frames = root.querySelectorAll<HTMLElement>("[data-demo-frame]")
  const pointer = root.querySelector<HTMLElement>("[data-demo-pointer]")
  const command = root.querySelector<HTMLElement>("[data-command-text]")
  const caret = root.querySelector<HTMLElement>("[data-terminal-caret]")
  const newline = root.querySelector<HTMLElement>("[data-terminal-newline]")
  const pasteKey = root.querySelector<HTMLElement>("[data-paste-key]")
  const enterKey = root.querySelector<HTMLElement>("[data-enter-key]")
  const terminalHeader = root.querySelector<HTMLElement>("[data-terminal-header]")
  const entry = frames[0]?.querySelector<HTMLElement>("[data-connect-entry]") ?? null
  const copy = frames[1]?.querySelector<HTMLElement>('[aria-label="Copy command"]') ?? null

  const timeline = gsap.timeline({ paused: true, onComplete })
  if (frames.length < 4 || !pointer || !command || !caret || !newline || !pasteKey || !enterKey || !terminalHeader || !entry || !copy) {
    return timeline
  }

  gsap.set(frames, { autoAlpha: 0, scale: 1, x: 0, y: 0, transformOrigin: "top left" })
  gsap.set(frames[0], { autoAlpha: 1 })
  timeline
    .set(frames, { autoAlpha: 0, scale: 1, x: 0, y: 0, transformOrigin: "top left" })
    .set(frames[0], { autoAlpha: 1 })
    .set(pointer, { autoAlpha: 1, x: 30, y: 60, scale: 1 })
    .set([command, newline], { display: "none" })
    .set(caret, { autoAlpha: 1 })
    .set([pasteKey, enterKey], { autoAlpha: 0 })

  const move = (target: Element, at: number) => {
    const pos = () => {
      const b = root.getBoundingClientRect(), r = target.getBoundingClientRect()
      return { x: r.left - b.left + r.width / 2, y: r.top - b.top + r.height / 2 }
    }
    timeline.to(pointer, { x: () => pos().x, y: () => pos().y, duration: 0.8, ease: "power2.inOut" }, at)
  }
  const click = (target: Element, at: number) => {
    move(target, at)
    timeline.to(pointer, { scale: 0.78, duration: 0.12 }, at + 0.9).to(pointer, { scale: 1, duration: 0.18 }, at + 1.02)
  }
  const swap = (from: number, to: number, at: number) => timeline.to(frames[from], { autoAlpha: 0, duration: 0.3 }, at).to(frames[to], { autoAlpha: 1, duration: 0.3 }, at)
  const act = (name: string, at: number) => timeline.set(root, { attr: { "data-demo-action": name } }, at)

  act("open-connect", 0); click(entry, 1.4); swap(0, 1, 3.8)
  act("copy-command", 5.2); click(copy, 5.2); swap(1, 2, 7.2)
  act("paste-command", 7.7); move(terminalHeader, 7.7)
  timeline.to(caret, { autoAlpha: 0, duration: 0.08, repeat: 10, repeatDelay: 0.3, yoyo: true }, 7.5)
  timeline.to(pasteKey, { autoAlpha: 1, duration: 0.1 }, 8.6).set(command, { display: "inline" }, 8.8).to(pasteKey, { autoAlpha: 0, duration: 0.1 }, 9.8)
  act("press-enter", 10.3); timeline.to(enterKey, { autoAlpha: 1, duration: 0.1 }, 10.3).to(enterKey, { autoAlpha: 0, duration: 0.1 }, 11.3).set(newline, { display: "inline" }, 10.5)
  swap(2, 3, 12); act("machine-online", 12); timeline.to({}, { duration: 2.5 }, 12.3)
  return timeline
}
