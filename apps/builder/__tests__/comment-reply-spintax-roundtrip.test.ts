// @vitest-environment jsdom

import { normalizeReplyTexts } from "@chatbotx.io/database/partials"
import Mention from "@tiptap/extension-mention"
import { Editor } from "@tiptap/react"
import { afterEach, describe, expect, it } from "vitest"
import { plainTextStarterKit } from "@/components/tiptap/extensions/plain-text-starter-kit"
import {
  plainTextToParagraphHtmlWithVariableMentions,
  renderVariableMentionHTML,
  renderVariableMentionText,
} from "@/components/tiptap/extensions/variable-injection/mention"
import { updateFbCommentRequest } from "@/features/fb-comments/schema/action"
import { updateIgCommentRequest } from "@/features/ig-comments/schema/action"

// Fork data migrated by `normalize-fork-comment-replies.mjs`: the old
// variants become one spintax value in upstream's single-text reply shape. The
// comment-automation form must open and save it without losing a character.
// A variable sits outside the block: a block may not contain braces.
const spintax = "{已傳送連結給你❣️|官網連結傳給你囉 🌸} {{first_name}}"
const plainSpintax = "{已傳送連結給你❣️|官網連結傳給你囉 🌸|已私訊給你 📩}"

let editor: Editor | undefined

afterEach(() => {
  editor?.destroy()
  editor = undefined
})

describe("spintax public reply in the comment-automation form", () => {
  it.each([
    plainSpintax,
    spintax,
  ])("the reply editor loads and re-emits %s verbatim", (text) => {
    // Same extensions and load path as `TiptapEditor`: plain text is turned
    // into paragraphs (variables become mention chips), then read back with
    // `getText`, which is what `onUpdate` writes into the form.
    editor = new Editor({
      extensions: [
        plainTextStarterKit,
        Mention.configure({
          renderHTML: renderVariableMentionHTML,
          renderText: renderVariableMentionText,
        }),
      ],
      parseOptions: { preserveWhitespace: "full" },
    })
    editor.commands.setContent(
      plainTextToParagraphHtmlWithVariableMentions(text, []),
      { emitUpdate: false },
    )

    expect(editor.getText({ blockSeparator: "\n" })).toBe(text)
  })

  it.each([
    ["fb", updateFbCommentRequest],
    ["ig", updateIgCommentRequest],
  ])("the %s update request keeps the spintax value on save", (_, schema) => {
    // The edit form opens a row through `normalizeReplyTexts`, then submits
    // `publicReply` as-is.
    const opened = normalizeReplyTexts({
      type: "text",
      value: plainSpintax,
      values: [{ value: plainSpintax }],
    })
    const parsed = schema.safeParse({ publicReply: opened })

    expect(parsed.success).toBe(true)
    expect(parsed.data?.publicReply).toEqual({
      type: "text",
      value: plainSpintax,
      values: [{ value: plainSpintax }],
    })
  })
})
