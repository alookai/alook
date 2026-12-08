import { describe, expect, it, vi } from "vitest"
import {
  MESSAGE_ID_ATTR,
  MESSAGE_ROW_INDEX_ATTR,
  MESSAGE_ROWS_ATTR,
  escapeAttrValue,
  findFirstIndexedRowBelow,
  findIndexedRowRange,
  findLastIndexedRowAbove,
  findMessageRowsContainer,
  queryMessageBodyById,
  queryNewDivider,
  queryRowByKey,
  rowMessageBody,
} from "./conversation-dom-contract"

function makeIndexedWrapper(index: number, top: number, bottom: number, child?: HTMLElement) {
  const wrapper = document.createElement("div")
  wrapper.setAttribute(MESSAGE_ROW_INDEX_ATTR, String(index))
  wrapper.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: top, width: 300, height: bottom - top })
  if (child) wrapper.append(child)
  return wrapper
}

describe("conversation DOM contract helpers", () => {
  it("escapes attribute selectors with quotes, backslashes, and control characters", () => {
    expect(escapeAttrValue('msg:"a"\\b\nc')).toBe('msg:\\"a\\"\\\\b\\\nc')
  })

  it("queries message bodies, row keys, and new dividers with safe escaping and fallback", () => {
    const root = document.createElement("div")
    const row = document.createElement("div")
    row.dataset.messageRowKey = 'msg:"quoted"'
    const body = document.createElement("div")
    body.setAttribute(MESSAGE_ID_ATTR, 'm:"1"\\x')
    row.append(body)

    const dividerRow = document.createElement("div")
    dividerRow.dataset.messageDividerFor = 'm:"1"\\x'
    const divider = document.createElement("div")
    divider.setAttribute("data-new-divider", "")
    dividerRow.append(divider)

    root.append(row, dividerRow)

    expect(queryMessageBodyById(root, 'm:"1"\\x')).toBe(body)
    expect(queryRowByKey(root, 'msg:"quoted"')).toBe(row)
    expect(queryNewDivider(root, 'm:"1"\\x')).toBe(divider)

    const queryAllOnlyRoot = {
      querySelectorAll: () => [body] as unknown as NodeListOf<HTMLElement>,
    }
    expect(queryMessageBodyById(queryAllOnlyRoot, 'm:"1"\\x')).toBe(body)
    expect(queryMessageBodyById(queryAllOnlyRoot, "missing")).toBeNull()
  })

  it("locates the rows container via fast child path and fallback query", () => {
    const root = document.createElement("div")
    const content = document.createElement("div")
    const rows = document.createElement("div")
    rows.setAttribute(MESSAGE_ROWS_ATTR, "")
    content.append(rows)
    root.append(content)
    expect(findMessageRowsContainer(root)).toBe(rows)

    const nestedRoot = document.createElement("div")
    const wrapper = document.createElement("div")
    const inner = document.createElement("div")
    const nestedRows = document.createElement("div")
    nestedRows.setAttribute(MESSAGE_ROWS_ATTR, "")
    inner.append(nestedRows)
    wrapper.append(inner)
    nestedRoot.append(wrapper)
    expect(findMessageRowsContainer(nestedRoot)).toBe(nestedRows)
  })

  it("resolves message bodies and skips non-message rail/divider wrappers", () => {
    const msgWrapper = document.createElement("div")
    const msgRow = document.createElement("div")
    msgRow.dataset.messageRowKey = "msg:m1"
    const msgBody = document.createElement("div")
    msgBody.setAttribute(MESSAGE_ID_ATTR, "m1")
    msgRow.append(msgBody)
    msgWrapper.append(msgRow)
    expect(rowMessageBody(msgWrapper)).toBe(msgBody)

    for (const prefix of ["rail:leading", "date:2026-11-29", "new:m2", "divider:m2", "pe:ev1", "private-event-fold:g1", "bot-error-fold:e1"]) {
      const nonMsgWrapper = document.createElement("div")
      const nonMsgRow = document.createElement("div")
      nonMsgRow.dataset.messageRowKey = prefix
      nonMsgWrapper.append(nonMsgRow)
      const spy = vi.spyOn(nonMsgWrapper, "querySelector")
      expect(rowMessageBody(nonMsgWrapper)).toBeNull()
      expect(spy).not.toHaveBeenCalled()
    }
  })

  it("finds indexed row ranges and binary-searches viewport boundaries", () => {
    const rows = document.createElement("div")
    const leadingSpacer = document.createElement("div")
    const r0 = makeIndexedWrapper(0, -120, -20)
    const r1 = makeIndexedWrapper(1, -20, 80)
    const r2 = makeIndexedWrapper(2, 80, 180)
    const r3 = makeIndexedWrapper(3, 180, 280)
    const tailSpacer = document.createElement("div")
    rows.append(leadingSpacer, r0, r1, r2, r3, tailSpacer)

    const range = findIndexedRowRange(rows.children)
    expect(range).toEqual({ firstIdx: 1, lastIdx: 4 })
    expect(findFirstIndexedRowBelow(rows.children, range!.firstIdx, range!.lastIdx, 0)).toBe(2)
    expect(findLastIndexedRowAbove(rows.children, range!.firstIdx, range!.lastIdx, 180)).toBe(3)
    expect(findLastIndexedRowAbove(rows.children, range!.firstIdx, range!.lastIdx, -200)).toBe(0)

    const emptyRows = document.createElement("div")
    emptyRows.append(document.createElement("div"))
    expect(findIndexedRowRange(emptyRows.children)).toBeNull()
  })
})
