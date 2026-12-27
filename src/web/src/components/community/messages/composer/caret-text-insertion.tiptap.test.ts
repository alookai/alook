import { describe, expect, it } from "vitest"
import { Editor } from "@tiptap/react"
import {
  buildCommunityChannelRefExtension,
  EMPTY_CHANNEL_REF_STATE,
} from "@/lib/community/messages/channel-ref-extension"
import {
  buildCommunityMentionExtension,
  EMPTY_MENTION_STATE,
} from "@/lib/community/messages/mention-extension"
import {
  composerDocumentExtensions,
  serializeComposerDocument,
} from "./composer-schema"
import {
  mentionNodesForCaretInsertion,
  textNodeForCaretInsertion,
} from "./caret-text-insertion"

function makeEditor(
  content: NonNullable<ConstructorParameters<typeof Editor>[0]>["content"],
): Editor {
  return new Editor({
    element: null,
    extensions: [
      ...composerDocumentExtensions(),
      buildCommunityMentionExtension({
        editorRef: { current: null },
        canSuggest: () => false,
        membersRef: { current: [] },
        contextRef: { current: "channel" },
        popupRef: { current: EMPTY_MENTION_STATE },
        setPopup: () => {},
      }),
      buildCommunityChannelRefExtension({
        editorRef: { current: null },
        canSuggest: () => false,
        candidatesRef: { current: [] },
        popupRef: { current: EMPTY_CHANNEL_REF_STATE },
        setPopup: () => {},
      }),
    ],
    content,
  })
}

function insertAtCaret(content: string, caret: number, token: string): string {
  const editor = makeEditor({
    type: "doc",
    content: [{
      type: "paragraph",
      content: [{ type: "text", text: content }],
    }],
  })
  editor.commands.setTextSelection(caret + 1)
  editor.commands.insertContent(textNodeForCaretInsertion(token, editor.state))
  const result = serializeComposerDocument(editor)
  editor.destroy()
  return result
}

describe("caret text insertion through TipTap", () => {
  it("round-trips an HTML-shaped legal community name as literal text", () => {
    expect(insertAtCaret("helloworld", 5, "@<b>Alice</b>#0042"))
      .toBe("hello @<b>Alice</b>#0042 world")
  })

  it("round-trips an ampersand in a legal community name as literal text", () => {
    expect(insertAtCaret("saynow", 3, "@A&B#0043"))
      .toBe("say @A&B#0043 now")
  })

  it("inserts a separating space when inserting immediately after an adjacent @mention or /channelRef chip", () => {
    const mentionEditor = makeEditor({
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{ type: "mention", attrs: { id: "u1", label: "Alice#0001" } }],
      }],
    })
    mentionEditor.commands.setTextSelection(mentionEditor.state.doc.content.size - 1)
    mentionEditor.commands.insertContent(
      mentionNodesForCaretInsertion({ id: "u2", label: "Bob#0002" }, mentionEditor.state),
    )
    expect(serializeComposerDocument(mentionEditor)).toBe("@Alice#0001 @Bob#0002 ")
    mentionEditor.destroy()

    const channelEditor = makeEditor({
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{
          type: "channelRef",
          attrs: { id: "c1", label: "general", serverId: "s1", serverName: "Alook", serverDiscriminator: "5620" },
        }],
      }],
    })
    channelEditor.commands.setTextSelection(channelEditor.state.doc.content.size - 1)
    channelEditor.commands.insertContent(
      textNodeForCaretInsertion("@Bob#0002", channelEditor.state),
    )
    expect(serializeComposerDocument(channelEditor)).toBe("/Alook#5620/general @Bob#0002 ")
    channelEditor.destroy()
  })

  it("does not insert a leading space right after a hardBreak", () => {
    const editor = makeEditor({
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{ type: "text", text: "line 1" }, { type: "hardBreak" }],
      }],
    })
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    editor.commands.insertContent(
      mentionNodesForCaretInsertion({ id: "u2", label: "Bob#0002" }, editor.state),
    )
    expect(serializeComposerDocument(editor)).toBe("line 1\n@Bob#0002 ")
    editor.destroy()
  })
})
