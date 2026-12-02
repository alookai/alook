import { useLayoutEffect } from "react"
import { useDrag, useDragDropManager, useDrop } from "react-dnd"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { CommunityDndProvider } from "./community-dnd"
import { useDndContextMenu } from "./use-dnd-context-menu"

function createFileTransfer(files: File[], dropEffect: DataTransfer["dropEffect"] = "none") {
  return { types: ["Files"], files, items: [], dropEffect, getData: () => "", setData: vi.fn(), setDragImage: vi.fn() }
}

function ActiveDndNode() {
  const [, drag] = useDrag(() => ({ type: "community/test-sort", item: { id: "active" } }), [])
  return <div ref={node => { drag(node) }} data-testid="outside">outside</div>
}

describe("Community HTML5 file isolation", () => {
  it("leaves external files to Compose, prevents outside navigation, and keeps the next real backend sort working", async () => {
    const captured: {
      manager?: ReturnType<typeof useDragDropManager>
      menu?: ReturnType<typeof useDndContextMenu>
    } = {}
    const sorted = vi.fn(), attached = vi.fn(), closeMenu = vi.fn(), unmountMenu = vi.fn()
    function Sort() {
      const currentManager = useDragDropManager()
      const currentMenu = useDndContextMenu({ canOpen: true, canDrag: () => true, suppressOpen: () => false })
      useLayoutEffect(() => {
        captured.manager = currentManager
        captured.menu = currentMenu
      })
      const [, drag] = useDrag(() => ({ type: "community/test-sort", item: { id: "source" } }), [])
      const [, drop] = useDrop(() => ({ accept: "community/test-sort", drop: sorted }), [])
      return <><div ref={node => { drag(node) }} data-testid="source">source</div><div ref={node => { drop(node) }} data-testid="target">target</div></>
    }
    const view = render(<>
      <CommunityDndProvider><Sort /></CommunityDndProvider>
      <div data-testid="compose" onDragOver={event => { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy" }} onDrop={event => { event.preventDefault(); event.stopPropagation(); attached(...event.dataTransfer.files) }}>compose</div>
    </>)
    const manager = captured.manager!
    const menu = captured.menu!
    menu.actionsRef.current = { close: closeMenu, unmount: unmountMenu }
    const files = [new File(["document"], "notes.txt", { type: "text/plain" })]
    const transfer = createFileTransfer(files)
    for (const name of ["source", "target", "compose"]) {
      fireEvent.dragEnter(view.getByTestId(name), { dataTransfer: transfer })
      fireEvent.dragOver(view.getByTestId(name), { dataTransfer: transfer })
      expect(manager.getMonitor().isDragging()).toBe(false)
      const contextEvent = { preventDefault: vi.fn(), preventBaseUIHandler: vi.fn() }
      menu.triggerProps.onContextMenu?.(contextEvent as never)
      expect(contextEvent.preventDefault).not.toHaveBeenCalled()
      expect(contextEvent.preventBaseUIHandler).not.toHaveBeenCalled()
      expect(transfer.dropEffect).toBe(name === "compose" ? "copy" : "none")
      fireEvent.dragLeave(view.getByTestId(name), { dataTransfer: transfer })
    }
    expect(fireEvent.drop(view.getByTestId("target"), { dataTransfer: transfer })).toBe(false)
    expect(fireEvent.drop(document, { dataTransfer: transfer })).toBe(false)
    expect(attached).not.toHaveBeenCalled()
    fireEvent.dragEnter(view.getByTestId("compose"), { dataTransfer: transfer })
    fireEvent.drop(view.getByTestId("compose"), { dataTransfer: transfer })
    expect(attached).toHaveBeenCalledExactlyOnceWith(files[0])
    expect(manager.getMonitor().isDragging()).toBe(false)
    expect(sorted).not.toHaveBeenCalled()
    expect(closeMenu).not.toHaveBeenCalled()
    expect(unmountMenu).not.toHaveBeenCalled()

    const internal = { ...transfer, types: ["text/plain"], files: [] }
    fireEvent.dragStart(view.getByTestId("source"), { dataTransfer: internal })
    expect(manager.getMonitor().isDragging()).toBe(true)
    expect(closeMenu).toHaveBeenCalledOnce()
    expect(unmountMenu).toHaveBeenCalledOnce()
    fireEvent.dragEnter(view.getByTestId("target"), { dataTransfer: internal })
    fireEvent.dragOver(view.getByTestId("target"), { dataTransfer: internal })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    fireEvent.drop(view.getByTestId("target"), { dataTransfer: internal })
    expect(sorted).toHaveBeenCalledOnce()
    fireEvent.dragEnd(view.getByTestId("source"), { dataTransfer: internal })
    expect(manager.getMonitor().isDragging()).toBe(false)
    view.unmount()

    const reopened = render(<CommunityDndProvider><Sort /></CommunityDndProvider>)
    fireEvent.dragEnter(reopened.getByTestId("target"), { dataTransfer: transfer })
    expect(captured.manager!.getMonitor().isDragging()).toBe(false)
    reopened.unmount()
  })

  it("keeps Composer dropEffect='copy' when dragover bubbles to document while non-drop areas stay prevented with dropEffect='none'", () => {
    const attached = vi.fn()
    let defaultPreventedBeforeCompose: boolean | undefined
    const view = render(<>
      <CommunityDndProvider>
        <ActiveDndNode />
      </CommunityDndProvider>
      <div
        data-testid="compose"
        onDragOver={(event) => {
          defaultPreventedBeforeCompose = event.defaultPrevented
          event.preventDefault()
          event.dataTransfer.dropEffect = "copy"
        }}
        onDrop={(event) => {
          event.preventDefault()
          attached(...event.dataTransfer.files)
        }}
      >
        compose
      </div>
    </>)

    const files = [new File(["hello"], "drop.txt", { type: "text/plain" })]
    const composeTransfer = createFileTransfer(files, "all" as DataTransfer["dropEffect"])
    expect(fireEvent.dragOver(view.getByTestId("compose"), { dataTransfer: composeTransfer })).toBe(false)
    expect(defaultPreventedBeforeCompose).toBe(false)
    expect(composeTransfer.dropEffect).toBe("copy")

    expect(fireEvent.drop(view.getByTestId("compose"), { dataTransfer: composeTransfer })).toBe(false)
    expect(composeTransfer.dropEffect).toBe("copy")
    expect(attached).toHaveBeenCalledExactlyOnceWith(files[0])

    for (const target of [view.getByTestId("outside"), document]) {
      const outsideDragOverTransfer = createFileTransfer(files, "copy")
      expect(fireEvent.dragOver(target, { dataTransfer: outsideDragOverTransfer })).toBe(false)
      expect(outsideDragOverTransfer.dropEffect).toBe("none")

      const outsideDropTransfer = createFileTransfer(files, "copy")
      expect(fireEvent.drop(target, { dataTransfer: outsideDropTransfer })).toBe(false)
      expect(outsideDropTransfer.dropEffect).toBe("none")
    }
    view.unmount()
  })

  it("preserves dropEffect='copy' when a document-level bubble handler calls stopPropagation before HTML5Backend", () => {
    const files = [new File(["hello"], "doc-level.txt", { type: "text/plain" })]
    let composeNode: HTMLElement | null = null
    const documentComposerDragOver = (event: DragEvent) => {
      if (composeNode && event.target instanceof Node && composeNode.contains(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
      }
    }
    document.addEventListener("dragover", documentComposerDragOver)
    try {
      const view = render(<>
        <CommunityDndProvider><ActiveDndNode /></CommunityDndProvider>
        <div data-testid="compose">compose</div>
      </>)
      composeNode = view.getByTestId("compose")
      const transfer = createFileTransfer(files, "none")
      expect(fireEvent.dragOver(composeNode, { dataTransfer: transfer })).toBe(false)
      expect(transfer.dropEffect).toBe("copy")

      const outsideTransfer = createFileTransfer(files, "copy")
      expect(fireEvent.dragOver(view.getByTestId("outside"), { dataTransfer: outsideTransfer })).toBe(false)
      expect(outsideTransfer.dropEffect).toBe("none")
      view.unmount()
    } finally {
      document.removeEventListener("dragover", documentComposerDragOver)
    }
  })

  it("removes capture and bubble document listeners cleanly on unmount", () => {
    const view = render(<CommunityDndProvider><ActiveDndNode /></CommunityDndProvider>)
    const files = [new File(["hello"], "cleanup.txt", { type: "text/plain" })]
    const activeTransfer = createFileTransfer(files, "copy")
    expect(fireEvent.dragOver(document, { dataTransfer: activeTransfer })).toBe(false)
    expect(activeTransfer.dropEffect).toBe("none")

    view.unmount()

    const afterDragOver = createFileTransfer(files, "copy")
    expect(fireEvent.dragOver(document, { dataTransfer: afterDragOver })).toBe(true)
    expect(afterDragOver.dropEffect).toBe("copy")

    const afterDrop = createFileTransfer(files, "copy")
    expect(fireEvent.drop(document, { dataTransfer: afterDrop })).toBe(true)
    expect(afterDrop.dropEffect).toBe("copy")
  })
})
