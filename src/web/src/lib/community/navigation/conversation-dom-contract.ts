export const MESSAGE_LIST_CONTENT_SELECTOR = "[data-message-list-content]"
export const READ_POSITION_READY_ATTR = "data-read-position-ready"

export const MESSAGE_ROWS_ATTR = "data-message-rows"
export const MESSAGE_ROWS_SELECTOR = "[data-message-rows]"
export const MESSAGE_TRAILING_CONTENT_SELECTOR = "[data-message-trailing-content]"
export const MESSAGE_ROW_INDEX_ATTR = "data-index"
export const MESSAGE_ROW_INDEX_SELECTOR = "[data-index]"
export const MESSAGE_ID_ATTR = "data-msg-id"
export const MESSAGE_ID_SELECTOR = "[data-msg-id]"
const MESSAGE_ROW_KEY_ATTR = "data-message-row-key"
const MESSAGE_DIVIDER_FOR_ATTR = "data-message-divider-for"
const NEW_DIVIDER_SELECTOR = "[data-new-divider]"

export const COMPOSER_OCCLUSION_ATTR = "data-composer-occlusion"

export const CONVERSATION_SURFACE_SELECTOR = '[data-slot="community-conversation-surface"]'
export const CONVERSATION_FOOTER_SLOT = "community-conversation-footer"
export const CONVERSATION_FOOTER_SELECTOR = `[data-slot="${CONVERSATION_FOOTER_SLOT}"]`
export const COMPOSER_ACCESSORY_SLOT = "community-composer-accessory-slot"
export const SELECTION_FOOTER_SLOT = "community-selection-footer-slot"
export const COMPOSER_BASE_SELECTOR = '[data-slot="community-composer-base"]'
export const COMPOSER_HEIGHT_SLOT_SELECTOR = '[data-slot="composer-height-slot"]'
export const COMPOSER_CONTENT_SELECTOR = '[data-slot="composer-content"]'
export const COMPOSER_MORPHING_ATTR = "data-composer-morphing"
export const FOOTER_SELECTION_ACTIVE_ATTR = "data-selection-active"

export const THREAD_PARENT_SELECTOR = "[data-thread-parent]"
export const READ_OBSERVATION_PAUSED_ATTR = "data-read-observation-paused"

export const KEYBOARD_GPU_LAYER_ATTR = "data-alook-kb-gpu-layer"
export const KEYBOARD_GPU_LAYER_SELECTOR = `[${KEYBOARD_GPU_LAYER_ATTR}]`
export const KEYBOARD_GPU_LAYER_UNOFFSET_SELECTOR = `[${KEYBOARD_GPU_LAYER_ATTR}]:not([data-alook-kb-gpu-offset])`

export function escapeAttrValue(value: string): string {
  return value.replace(/["\\\n\r\f]/g, "\\$&")
}

export function queryMessageBodyById(
  root: { querySelector?: ParentNode["querySelector"]; querySelectorAll?: ParentNode["querySelectorAll"] },
  messageId: string,
): HTMLElement | null {
  if (typeof root.querySelector === "function") {
    return root.querySelector<HTMLElement>(`[${MESSAGE_ID_ATTR}="${escapeAttrValue(messageId)}"]`)
  }
  if (typeof root.querySelectorAll === "function") {
    for (const element of root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)) {
      if (element.dataset.msgId === messageId) return element
    }
  }
  return null
}

export function queryRowByKey(root: Pick<HTMLElement, "querySelector">, key: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${MESSAGE_ROW_KEY_ATTR}="${escapeAttrValue(key)}"]`)
}

export function queryNewDivider(root: Pick<HTMLElement, "querySelector">, messageId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    `[${MESSAGE_DIVIDER_FOR_ATTR}="${escapeAttrValue(messageId)}"] ${NEW_DIVIDER_SELECTOR}`,
  )
}

export function findMessageRowsContainer(
  root: { firstElementChild?: Element | null; querySelector?: ParentNode["querySelector"] },
): HTMLElement | null {
  const content = root.firstElementChild as HTMLElement | null | undefined
  const rows = content?.firstElementChild as HTMLElement | null | undefined
  if (rows?.hasAttribute(MESSAGE_ROWS_ATTR)) return rows
  return typeof root.querySelector === "function"
    ? root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
    : null
}

export function rowMessageBody(wrapper: HTMLElement): HTMLElement | null {
  const row = wrapper.firstElementChild as HTMLElement | null
  if (!row) return null
  const candidate = row.firstElementChild as HTMLElement | null
  if (candidate?.hasAttribute(MESSAGE_ID_ATTR)) return candidate
  const key = row.dataset.messageRowKey
  if (
    key
    && (
      key.startsWith("rail:")
      || key.startsWith("date:")
      || key.startsWith("new:")
      || key.startsWith("divider:")
      || key.startsWith("pe:")
      || key.startsWith("private-event-fold:")
      || key.startsWith("bot-error-fold:")
    )
  ) {
    return null
  }
  return wrapper.querySelector<HTMLElement>(MESSAGE_ID_SELECTOR)
}

export function findIndexedRowRange(children: HTMLCollection): { firstIdx: number; lastIdx: number } | null {
  let firstIdx = 0
  while (firstIdx < children.length && !(children[firstIdx] as HTMLElement).hasAttribute(MESSAGE_ROW_INDEX_ATTR)) {
    firstIdx += 1
  }
  let lastIdx = children.length - 1
  while (lastIdx >= firstIdx && !(children[lastIdx] as HTMLElement).hasAttribute(MESSAGE_ROW_INDEX_ATTR)) {
    lastIdx -= 1
  }
  return firstIdx <= lastIdx ? { firstIdx, lastIdx } : null
}

export function findFirstIndexedRowBelow(
  children: HTMLCollection,
  firstIdx: number,
  lastIdx: number,
  viewportTop: number,
): number {
  let lo = firstIdx
  let hi = lastIdx
  let firstCandidate = lastIdx + 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const wrapper = children[mid] as HTMLElement
    if (wrapper.getBoundingClientRect().bottom > viewportTop) {
      firstCandidate = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return firstCandidate
}

export function findLastIndexedRowAbove(
  children: HTMLCollection,
  firstIdx: number,
  lastIdx: number,
  viewportBottom: number,
): number {
  let lo = firstIdx
  let hi = lastIdx
  let lastIndex = firstIdx - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const wrapper = children[mid] as HTMLElement
    if (wrapper.getBoundingClientRect().top < viewportBottom) {
      lastIndex = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return lastIndex
}
