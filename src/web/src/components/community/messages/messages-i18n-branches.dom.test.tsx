import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { webSdk } from "@/lib/alook-sdk"
import * as apiClient from "@/lib/api/client"
import * as memeMedia from "@/lib/community/memes/meme-media"
import { createQuoteChipExtension } from "@/lib/community/messages/quote-chip-extension"
import { useFileDownload } from "@/lib/file-download"
import * as fileSave from "@/lib/file-save"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { Composer } from "./composer/composer"
import { QuickPickRow } from "./forward-picker-rows"
import { AttachmentContextMenu } from "./media/attachment-context-menu"
import { CodeBlockSheet } from "./media/code-block-sheet"
import { useMemesPanel } from "@/hooks/community/use-memes"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

afterEach(() => {
  setLocale("en", { reload: false })
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("PR 2B localized message branch coverage", () => {
  it("localizes group_dm meta labels in QuickPickRow with and without subtitle", () => {
    setLocale("zh-CN", { reload: false })
    const withSub = render(
      <QuickPickRow
        target={{
          id: "grp_1",
          kind: "group_dm",
          label: "Crew",
          subtitle: "4 members",
          href: "/c/channels/@me/grp_1",
          canWrite: true,
          activityAt: "2026-12-27T00:00:00.000Z",
        }}
        selected={false}
        testId="row-1"
        onSelect={vi.fn()}
      />,
    )
    expect(withSub.container.textContent).toContain(
      m.community_messages_forward_group_meta({ count: "4 members" }),
    )
    withSub.unmount()

    const noSub = render(
      <QuickPickRow
        target={{
          id: "grp_2",
          kind: "group_dm",
          label: "Crew 2",
          href: "/c/channels/@me/grp_2",
          canWrite: true,
          activityAt: "2026-12-27T00:00:00.000Z",
        }}
        selected={false}
        testId="row-1"
        onSelect={vi.fn()}
      />,
    )
    expect(noSub.container.textContent).toContain(
      m.community_messages_forward_group_meta({ count: m.community_shell_inbox_group_chat() }),
    )
    noSub.unmount()
  })

  it("localizes multi-line CodeBlockSheet description and AttachmentContextMenu default downloadLabel", () => {
    setLocale("zh-CN", { reload: false })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const codeView = render(
      <QueryClientProvider client={client}>
        <CodeBlockSheet open onOpenChange={vi.fn()} code={"const a = 1\nconst b = 2"} language="ts" />
      </QueryClientProvider>,
    )
    expect(document.body.textContent).toContain(m.community_messages_media_lines_many({ count: "2" }))
    codeView.unmount()
    client.clear()

    const menuView = render(
      <AttachmentContextMenu
        attachmentName="doc.txt"
        trigger={<button type="button">Open</button>}
        onDownload={vi.fn()}
      />,
    )
    expect(menuView.getByRole("button", { name: "Open" })).toBeTruthy()
    menuView.unmount()
  })

  it("localizes useMemes upload success and remove failure feedback", async () => {
    setLocale("zh-CN", { reload: false })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: React.PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    vi.spyOn(webSdk.memes, "list").mockResolvedValue({ memes: [] })
    vi.spyOn(memeMedia, "prepareMemeUpload").mockResolvedValueOnce({
      blob: new Blob(["img"], { type: "image/png" }),
      filename: "cat.png",
      mime: "image/png",
      width: 100,
      height: 100,
      thumbnailBlob: null,
    } as never)
    vi.spyOn(webSdk.memes, "create").mockResolvedValueOnce({
      deduped: false,
      meme: {
        id: "m1",
        attachmentId: "att1",
        url: "/m1.png",
        thumbnailUrl: null,
        mime: "image/png",
        width: 100,
        height: 100,
        createdAt: "2026-12-27T00:00:00.000Z",
        lastUsedAt: null,
      },
    } as never)
    vi.spyOn(webSdk.memes, "delete").mockRejectedValueOnce(new Error("delete failed"))
    const toastApiErrorSpy = vi.spyOn(apiClient, "toastApiError").mockImplementation(() => {})

    const { result, unmount } = renderHook(() => useMemesPanel(true), { wrapper })
    await waitFor(() => expect(result.current.query.isLoading).toBe(false))

    await act(async () => {
      await result.current.upload.mutateAsync(new File(["img"], "cat.png", { type: "image/png" }))
    })
    expect(toast).toHaveBeenCalledWith(m.community_messages_meme_added())

    await act(async () => {
      await result.current.remove.mutateAsync("m1").catch(() => undefined)
    })
    expect(toastApiErrorSpy).toHaveBeenCalledWith(
      expect.any(Error),
      m.community_messages_meme_remove_error(),
      expect.objectContaining({ map: expect.any(Object) }),
    )
    unmount()
    client.clear()
  })

  it("localizes empty quote-chip fallback preview and useFileDownload unexpected error fallback", async () => {
    setLocale("zh-CN", { reload: false })

    // Exercise quote-chip-extension.ts fallback when both preview and quotedText are empty
    const host = document.createElement("div")
    document.body.appendChild(host)
    const editor = new Editor({
      element: host,
      extensions: [StarterKit, createQuoteChipExtension()],
      content: "",
    })
    try {
      editor.commands.setContent({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "quoteChip", attrs: { preview: "", quotedText: "", kind: "text" } }],
          },
        ],
      })
      expect(host.textContent).toContain(m.community_messages_action_quote())
    } finally {
      editor.destroy()
      host.remove()
    }

    // Exercise composer.tsx DM default placeholder in deferred shell
    const composerView = render(
      <Composer
        channel="Alice"
        context="dm"
        members={[]}
        deferEditorMount
        sendContract="accepted"
        onAcceptSend={() => true}
      />,
    )
    expect(composerView.container.innerHTML).toContain(
      m.community_channels_thread_composer_placeholder({ name: "Alice" }),
    )
    composerView.unmount()

    // Exercise file-download.ts non-abort unexpected error catch fallback
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    vi.spyOn(fileSave, "downloadUrl").mockResolvedValueOnce({ status: "started" })
    const wrapper = ({ children }: React.PropsWithChildren) => (
      <CommunityTestProvider client={client}>{children}</CommunityTestProvider>
    )
    const { result, unmount } = renderHook(
      () => useFileDownload({ name: "report.pdf", url: "/attachments/report-err.pdf" }),
      { wrapper },
    )
    let receipt: unknown
    await act(async () => {
      receipt = await result.current.start(() => {
        throw new Error("unexpected callback failure")
      })
    })
    expect(receipt).toEqual({
      status: "error",
      message: m.community_messages_transfer_save_file_error(),
    })
    unmount()
    client.clear()
  })
})
