import { HTML5Backend } from "react-dnd-html5-backend"

function isCaptureOption(options?: boolean | EventListenerOptions): boolean {
  return typeof options === "boolean" ? options : Boolean(options?.capture)
}

function sortingEventRoot(root: Node): Node {
  const captureListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>()
  const bubbleListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>()
  const wrap = (listener: EventListenerOrEventListenerObject, capture: boolean) => {
    const map = capture ? captureListeners : bubbleListeners
    let wrapped = map.get(listener)
    if (!wrapped) {
      wrapped = (event) => {
        const transfer = (event as DragEvent).dataTransfer
        if (transfer && Array.from(transfer.types).includes("Files")) {
          if (!capture && (event.type === "dragover" || event.type === "drop") && !event.defaultPrevented) {
            event.preventDefault()
            transfer.dropEffect = "none"
          }
          return
        }
        if (typeof listener === "function") listener.call(root, event)
        else listener.handleEvent(event)
      }
      map.set(listener, wrapped)
    }
    return wrapped
  }
  return new Proxy(root, {
    get(target, property) {
      if (property === "addEventListener") {
        return (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) =>
          target.addEventListener(type, wrap(listener, isCaptureOption(options)), options)
      }
      if (property === "removeEventListener") {
        return (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
          const map = isCaptureOption(options) ? captureListeners : bubbleListeners
          return target.removeEventListener(type, map.get(listener) ?? listener, options)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

export const CommunityHTML5Backend: typeof HTML5Backend = (manager, context, options) => {
  const root = options?.rootElement ?? context?.document ?? globalThis.document
  return HTML5Backend(manager, context, root ? { ...options, rootElement: sortingEventRoot(root) } : options)
}
