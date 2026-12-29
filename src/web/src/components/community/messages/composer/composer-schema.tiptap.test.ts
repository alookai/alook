import { createRequire } from "node:module"
import { MAX_MESSAGE_CONTENT_LENGTH } from "@alook/shared"
import { Editor } from "@tiptap/react"
import { DOMParser as PMDOMParser, Slice } from "@tiptap/pm/model"
import { afterEach, describe, expect, it } from "vitest"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string) => { window: { document: Document } }
}
import {
  buildCommunityChannelRefExtension,
  EMPTY_CHANNEL_REF_STATE,
} from "@/lib/community/messages/channel-ref-extension"
import {
  buildCommunityMentionExtension,
  EMPTY_MENTION_STATE,
} from "@/lib/community/messages/mention-extension"
import { migrateLegacyComposerDraft } from "@/lib/community/messages/composer-draft"
import { buildPasteDom } from "@/lib/community/messages/paste-plain-text"
import { insertQuoteChip, resolveInferredQuoteReplyToId } from "@/lib/community/messages/quote-chip-extension"
import {
  composerDocumentExtensions,
  hasSendableContent,
  isVisuallyBareEmpty,
  normalizeComposerPaste,
  serializeComposerDocument,
  serializeComposerTextWithoutQuotes,
} from "./composer-schema"

const editors: Editor[] = []

type EditorContent = NonNullable<ConstructorParameters<typeof Editor>[0]>["content"]

function createComposerEditor(
  content: EditorContent = { type: "doc", content: [{ type: "paragraph" }] },
): Editor {
  const editor = new Editor({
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
  editors.push(editor)
  return editor
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy())
})

describe("composer allowlist schema", () => {
  it("registers the exact allowlist of ProseMirror nodes and zero marks", () => {
    const editor = createComposerEditor()
    expect(Object.keys(editor.schema.nodes).sort()).toEqual([
      "channelRef",
      "doc",
      "hardBreak",
      "mention",
      "paragraph",
      "quoteChip",
      "text",
    ])
    expect(Object.keys(editor.schema.marks)).toEqual([])
  })

  it("keeps markdown syntax, URLs, and Cmd+U as literal plain text with zero auto-conversion", () => {
    const editor = createComposerEditor()
    const samples = [
      "1. ordered item",
      "- bullet item",
      "> quoted text",
      "```ts",
      "# heading",
      "https://example.com/path?a=1",
    ]
    for (const sample of samples) {
      editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] })
      editor.commands.insertContent({ type: "text", text: sample })
      expect(editor.state.doc.childCount).toBe(1)
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph")
      expect(serializeComposerDocument(editor)).toBe(sample)
    }

    // No underline or link mark commands exist in the schema.
    expect("toggleUnderline" in editor.commands).toBe(false)
    expect("setLink" in editor.commands).toBe(false)
    expect("toggleBold" in editor.commands).toBe(false)
    expect("toggleOrderedList" in editor.commands).toBe(false)
  })

  it("serializes paragraphs, hard breaks, mentions, and channel refs losslessly", () => {
    const editor = createComposerEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "1. Ping " },
            { type: "mention", attrs: { id: "u1", label: "Alice#0001" } },
            { type: "hardBreak" },
            { type: "text", text: "2. Check " },
            {
              type: "channelRef",
              attrs: {
                id: "c1",
                label: "general",
                serverId: "s1",
                serverName: "Alook",
                serverDiscriminator: "5620",
              },
            },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "Closing paragraph" }],
        },
      ],
    })
    expect(serializeComposerDocument(editor)).toBe(
      "1. Ping @Alice#0001\n2. Check /Alook#5620/general\n\nClosing paragraph",
    )
  })

  it("hydrates migrated legacy orderedList/mark drafts with errorOnInvalidContent enabled", () => {
    const legacy = {
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: 3 },
          content: [
            {
              type: "listItem",
              content: [{
                type: "paragraph",
                content: [
                  { type: "mention", attrs: { id: "u1", label: "Alice#0001" } },
                  { type: "text", text: " review ", marks: [{ type: "underline" }] },
                  { type: "text", text: "https://example.com", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
                ],
              }],
            },
            {
              type: "listItem",
              content: [{
                type: "paragraph",
                content: [{ type: "text", text: "follow up" }],
              }],
            },
          ],
        },
      ],
    }
    const migrated = migrateLegacyComposerDraft(legacy)
    const editor = createComposerEditor()
    expect(() =>
      editor.commands.setContent(migrated as Parameters<typeof editor.commands.setContent>[0], {
        emitUpdate: false,
        errorOnInvalidContent: true,
      }),
    ).not.toThrow()
    expect(serializeComposerDocument(editor)).toBe(
      "3. @Alice#0001 review https://example.com\n\n4. follow up",
    )
  })

  it("normalizes external HTML via text/plain while leaving internal ProseMirror pill slices intact", () => {
    const domDoc = new JSDOM("<!doctype html><html><body></body></html>").window.document
    const editor = createComposerEditor()
    const view = {
      dom: { ownerDocument: domDoc },
      get state() { return editor.state },
      dispatch: (tr: Parameters<typeof editor.state.apply>[0]) => {
        editor.view.updateState(editor.state.apply(tr))
      },
    } as unknown as Parameters<typeof normalizeComposerPaste>[0]

    const externalHandled = normalizeComposerPaste(
      view,
      "1. Alpha\n2. Beta\n\nGamma",
      "<h1>1. Alpha</h1><ul><li><b>2. Beta</b></li></ul><p><a href='https://x.test'>Gamma</a></p>",
      Slice.empty,
    )
    expect(externalHandled).toBe(true)
    expect(serializeComposerDocument(editor)).toBe("1. Alpha\n2. Beta\n\nGamma")

    const internalHandled = normalizeComposerPaste(
      view,
      "@Alice#0001",
      '<span data-pm-slice="1 1 []" data-type="mention" data-id="u1" data-label="Alice#0001">@Alice</span>',
      Slice.empty,
    )
    expect(internalHandled).toBe(false)

    const internalQuoteHandled = normalizeComposerPaste(
      view,
      "> quoted",
      '<span data-type="quoteChip" data-message-id="m1" data-quote-kind="text" data-quote-preview="quoted" data-quoted-text="quoted">quoted</span>',
      Slice.empty,
    )
    expect(internalQuoteHandled).toBe(false)
  })

  it("round-trips plain-text pastes with leading and trailing newlines through DOMParser", () => {
    const domDoc = new JSDOM("<!doctype html><html><body></body></html>").window.document
    const editor = createComposerEditor()
    const samples = ["\n", "\nleading", "trailing\n", "\n\nblank-before", "blank-after\n\n"]
    for (const sample of samples) {
      editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] })
      const dom = buildPasteDom(sample, domDoc)
      const slice = PMDOMParser.fromSchema(editor.schema).parseSlice(dom, {
        preserveWhitespace: true,
        context: editor.state.selection.$from,
      })
      editor.view.updateState(editor.state.apply(editor.state.tr.replaceSelection(slice)))
      expect(serializeComposerDocument(editor)).toBe(sample)
    }
  })
})

describe("composer dual doc predicates", () => {
  it("distinguishes visually bare empty docs from blank lines, whitespace, and sendable content", () => {
    const cases: Array<{
      name: string
      content: EditorContent
      bareEmpty: boolean
      sendable: boolean
    }> = [
      {
        name: "bare empty paragraph",
        content: { type: "doc", content: [{ type: "paragraph" }] },
        bareEmpty: true,
        sendable: false,
      },
      {
        name: "spaces only",
        content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "   " }] }] },
        bareEmpty: false,
        sendable: false,
      },
      {
        name: "single Shift+Enter hardBreak",
        content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "hardBreak" }] }] },
        bareEmpty: false,
        sendable: false,
      },
      {
        name: "double Shift+Enter or mobile/forum Enter blank paragraphs",
        content: { type: "doc", content: [{ type: "paragraph" }, { type: "paragraph" }] },
        bareEmpty: false,
        sendable: false,
      },
      {
        name: "literal ordered list marker 1. ",
        content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "1. " }] }] },
        bareEmpty: false,
        sendable: true,
      },
      {
        name: "mention pill only",
        content: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "u1", label: "Alice#0001" } }] }],
        },
        bareEmpty: false,
        sendable: true,
      },
      {
        name: "channelRef pill only",
        content: {
          type: "doc",
          content: [{
            type: "paragraph",
            content: [{
              type: "channelRef",
              attrs: { id: "c1", label: "general", serverId: "s1", serverName: "Alook", serverDiscriminator: "5620" },
            }],
          }],
        },
        bareEmpty: false,
        sendable: true,
      },
      {
        name: "quoteChip atom only",
        content: {
          type: "doc",
          content: [{
            type: "paragraph",
            content: [{
              type: "quoteChip",
              attrs: { messageId: "m1", kind: "text", preview: "quoted", quotedText: "quoted" },
            }],
          }],
        },
        bareEmpty: false,
        sendable: true,
      },
    ]

    for (const testCase of cases) {
      const editor = createComposerEditor(testCase.content)
      expect(isVisuallyBareEmpty(editor.state.doc), `${testCase.name}: bareEmpty`).toBe(testCase.bareEmpty)
      expect(hasSendableContent(editor.state.doc), `${testCase.name}: sendable`).toBe(testCase.sendable)
    }
  })

  it("inserts quoteChips inline at caret, serializes single-line text inline with prose and rich/standalone quotes as blockquotes, resolves smart replyToId, and omits quotes from mention detection", () => {
    const editor = createComposerEditor()
    expect(insertQuoteChip(editor, {
      messageId: "m1",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch-1",
      kind: "text",
      preview: "Quoted @everyone line",
      quotedText: "Quoted @everyone line",
    })).toBe(true)
    editor.commands.insertContent({ type: "text", text: "First comment" })

    expect(editor.state.doc.childCount).toBe(1)
    expect(resolveInferredQuoteReplyToId(editor.state.doc)).toBe("m1")
    expect(serializeComposerTextWithoutQuotes(editor)).toBe("First comment")
    expect(serializeComposerDocument(editor)).toBe(
      '[[> /Alook#5620/general#42 "Quoted @everyone line"]] First comment',
    )

    // Second quote from same message inserts inline at caret (no forced new paragraph), keeps single inferred replyToId, and serializes rich code block as a Markdown blockquote card
    expect(insertQuoteChip(editor, {
      messageId: "m1",
      sourceRef: "#9581",
      sourceSeq: 9581,
      sourceChannelId: "dm-1",
      kind: "code",
      preview: "ts · const x = 1",
      quotedText: "```ts\nconst x = 1\n```",
    })).toBe(true)
    editor.commands.insertContent({ type: "text", text: "Second comment" })
    expect(editor.state.doc.childCount).toBe(1)
    expect(resolveInferredQuoteReplyToId(editor.state.doc)).toBe("m1")

    // Third quote without sourceRef clears inferred replyToId across multiple sources and serializes html chip inline
    expect(insertQuoteChip(editor, {
      messageId: "m2",
      kind: "html",
      preview: "report.html",
      quotedText: "[HTML preview: report.html]",
    })).toBe(true)
    expect(editor.state.doc.childCount).toBe(1)
    expect(resolveInferredQuoteReplyToId(editor.state.doc)).toBeUndefined()
    expect(serializeComposerDocument(editor)).toBe([
      '[[> /Alook#5620/general#42 "Quoted @everyone line"]] First comment',
      "> #9581\n> ```ts\n> const x = 1\n> ```",
      'Second comment [[> "[HTML preview: report.html]"]]',
    ].join("\n\n"))
  })

  it("supports multiple inline quoteChips in one sentence with smart boundary spacing and no character cutoff", () => {
    const editor = createComposerEditor()
    editor.commands.insertContent({ type: "text", text: "Compare and ship." })
    // Place caret right after "Compare" (pos 1 + 7 = 8)
    editor.commands.setTextSelection(8)

    const longSingleLine = "L".repeat(260)
    expect(insertQuoteChip(editor, {
      messageId: "m1",
      sourceRef: "/Alook#5620/general#10",
      sourceSeq: 10,
      sourceChannelId: "ch-1",
      kind: "text",
      preview: longSingleLine,
      quotedText: longSingleLine,
    })).toBe(true)

    // Move caret right before "." (at end minus 1)
    const beforePeriod = editor.state.doc.content.size - 2
    editor.commands.setTextSelection(beforePeriod)
    expect(insertQuoteChip(editor, {
      messageId: "m2",
      sourceRef: "/Alook#5620/fix/#12#3",
      sourceSeq: 3,
      sourceChannelId: "ch-2",
      kind: "text",
      preview: 'second "quoted" chip',
      quotedText: 'second "quoted" chip',
    })).toBe(true)

    expect(editor.state.doc.childCount).toBe(1)
    expect(serializeComposerDocument(editor)).toBe(
      `Compare [[> /Alook#5620/general#10 "${longSingleLine}"]] and ship [[> /Alook#5620/fix/#12#3 "second \\"quoted\\" chip"]].`,
    )
  })

  it("keeps standalone single-line, Shift+Enter standalone, multiline text, and rich block quoteChips as Markdown blockquote cards", () => {
    // 1. Standalone single-line text chip (no sibling prose) -> blockquote card
    const standalone = createComposerEditor()
    expect(insertQuoteChip(standalone, {
      messageId: "m1",
      sourceRef: "/Alook#5620/general#5",
      sourceSeq: 5,
      sourceChannelId: "ch-1",
      kind: "text",
      preview: "Standalone line",
      quotedText: "Standalone line",
    })).toBe(true)
    expect(serializeComposerDocument(standalone)).toBe(
      "> /Alook#5620/general#5\n> Standalone line",
    )

    // 2. Two single-line text chips with no sibling prose -> two blockquote cards
    expect(insertQuoteChip(standalone, {
      messageId: "m2",
      sourceRef: "#99",
      sourceSeq: 99,
      sourceChannelId: "dm-1",
      kind: "text",
      preview: "Second standalone",
      quotedText: "Second standalone",
    })).toBe(true)
    expect(serializeComposerDocument(standalone)).toBe(
      "> /Alook#5620/general#5\n> Standalone line\n\n> #99\n> Second standalone",
    )

    // 3. Standalone line before Shift+Enter hardBreak + comment -> blockquote card + comment
    const hardBreakDoc = createComposerEditor({
      type: "doc",
      content: [{
        type: "paragraph",
        content: [
          {
            type: "quoteChip",
            attrs: {
              messageId: "m1",
              sourceRef: "/Alook#5620/general#5",
              sourceSeq: 5,
              sourceChannelId: "ch-1",
              kind: "text",
              preview: "Standalone before hardBreak",
              quotedText: "Standalone before hardBreak",
            },
          },
          { type: "hardBreak" },
          { type: "text", text: "Comment on next line" },
        ],
      }],
    })
    expect(serializeComposerDocument(hardBreakDoc)).toBe(
      "> /Alook#5620/general#5\n> Standalone before hardBreak\n\nComment on next line",
    )

    // 4. Multi-line text chip sharing a paragraph with text -> blockquote card
    const multiline = createComposerEditor()
    expect(insertQuoteChip(multiline, {
      messageId: "m1",
      sourceRef: "/Alook#5620/general#6",
      sourceSeq: 6,
      sourceChannelId: "ch-1",
      kind: "text",
      preview: "line one line two",
      quotedText: "line one\nline two",
    })).toBe(true)
    multiline.commands.insertContent({ type: "text", text: "Trailing note" })
    expect(serializeComposerDocument(multiline)).toBe(
      "> /Alook#5620/general#6\n> line one\n> line two\n\nTrailing note",
    )
  })

  it("serializes html quoteChips as inline pills with trailingText stacking and sourceRef", () => {
    const ed = createComposerEditor()
    expect(insertQuoteChip(ed, {
      messageId: "m1", sourceRef: "/Alook#5620/general#12", kind: "html",
      preview: "<button> Save", quotedText: "attachment:att_1 <button> #buy (Save)",
      trailingText: "Increase contrast",
    })).toBe(true)
    expect(insertQuoteChip(ed, {
      messageId: null, kind: "html",
      preview: "<h1> Hero", quotedText: "http://localhost:3000/pricing <h1> h1",
      trailingText: "Tighten\nspacing",
    })).toBe(true)
    expect(serializeComposerDocument(ed)).toBe([
      '[[> /Alook#5620/general#12 "attachment:att_1 <button> #buy (Save)"]] Increase contrast',
      '[[> "http://localhost:3000/pricing <h1> h1"]] Tighten spacing',
    ].join("\n"))

    // Standalone and multi-line html quoteChips still stay compact single-line inline pills (never blockquote)
    const standalone = createComposerEditor()
    expect(insertQuoteChip(standalone, {
      messageId: null, kind: "html", preview: "report.html", quotedText: "line1\nline2",
    })).toBe(true)
    expect(serializeComposerDocument(standalone)).toBe('[[> "line1 line2"]]')
    expect(insertQuoteChip(standalone, {
      messageId: null, kind: "html", preview: "<p> Next", quotedText: "attachment:a1 <p> p", trailingText: "Fix",
    })).toBe(true)
    expect(serializeComposerDocument(standalone)).toBe('[[> "line1 line2"]]\n\n[[> "attachment:a1 <p> p"]] Fix')

    const text = createComposerEditor()
    expect(insertQuoteChip(text, {
      messageId: "m1", kind: "text", preview: "Long text", quotedText: "x".repeat(1_500),
    })).toBe(true)
    expect(serializeComposerDocument(text)).toBe(`> ${"x".repeat(999)}…`)
  })
})
