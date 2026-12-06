import { HttpResponse, http, server } from "@chatbotx.io/vitest-config/msw"
import { describe, expect, test, vi } from "vitest"

// The real retry helper, minus the real waiting: the backoff itself is covered
// in the SDK's own tests, here only which answers get another attempt.
const sleeps = vi.hoisted(() => [] as number[])
vi.mock("@chatbotx.io/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chatbotx.io/sdk")>()
  return {
    ...actual,
    sendCommentPrivateReplyWithRetry: (
      props: Parameters<typeof actual.sendCommentPrivateReplyWithRetry>[0],
    ) =>
      actual.sendCommentPrivateReplyWithRetry({
        ...props,
        sleep: (ms: number) => {
          sleeps.push(ms)
          return Promise.resolve()
        },
      }),
  }
})

import { sendPrivateReply, sendPrivateReplyMessage } from "../src/apis/comment"
import { DEFAULT_API_VERSION } from "../src/constants"
import {
  MESSENGER_MESSAGE_METADATA,
  type MessengerAuthValue,
} from "../src/schema"

const PAGE_ID = "page-1"
const COMMENT_ID = "comment-123"
const BASE = "https://graph.facebook.com"

const auth = {
  tokens: { accessToken: "PAGE_TOKEN" },
  metadata: { pageId: PAGE_ID },
} as unknown as MessengerAuthValue

function captureRequestBody(): { body: () => unknown } {
  let body: unknown = null
  server.use(
    http.post(
      `${BASE}/${DEFAULT_API_VERSION}/${PAGE_ID}/messages`,
      async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({
          recipient_id: "psid-1",
          message_id: "m_1",
        })
      },
    ),
  )
  return { body: () => body }
}

describe("sendPrivateReply", () => {
  test("stamps message.metadata so the message_echo webhook recognizes and skips it", async () => {
    const captured = captureRequestBody()

    await sendPrivateReply(auth, COMMENT_ID, "hello")

    expect(captured.body()).toEqual({
      recipient: { comment_id: COMMENT_ID },
      message: { text: "hello", metadata: MESSENGER_MESSAGE_METADATA },
      persona_id: undefined,
    })
  })
})

describe("sendPrivateReplyMessage", () => {
  test("posts an arbitrary message payload with recipient.comment_id, stamped metadata, and persona_id", async () => {
    const captured = captureRequestBody()

    await sendPrivateReplyMessage(
      auth,
      COMMENT_ID,
      {
        attachment: { type: "image", payload: { url: "https://x.com/a.jpg" } },
      },
      "persona-1",
    )

    expect(captured.body()).toEqual({
      recipient: { comment_id: COMMENT_ID },
      message: {
        attachment: { type: "image", payload: { url: "https://x.com/a.jpg" } },
        metadata: MESSENGER_MESSAGE_METADATA,
      },
      persona_id: "persona-1",
    })
  })

  test("omits persona_id when not provided", async () => {
    const captured = captureRequestBody()

    await sendPrivateReplyMessage(auth, COMMENT_ID, { text: "hi" })

    expect(captured.body()).not.toHaveProperty("persona_id")
  })
})

describe("sendPrivateReplyMessage retries", () => {
  const respondInOrder = (responses: (() => Response)[]) => {
    let calls = 0
    server.use(
      http.post(`${BASE}/${DEFAULT_API_VERSION}/${PAGE_ID}/messages`, () => {
        const respond = responses[Math.min(calls, responses.length - 1)]
        calls += 1
        return respond()
      }),
    )
    return { calls: () => calls }
  }
  const metaError =
    (code: number, status = 500) =>
    () =>
      HttpResponse.json(
        {
          error: { message: `(#${code}) error`, code, type: "OAuthException" },
        },
        { status },
      )
  const ok = () =>
    HttpResponse.json({ recipient_id: "psid-1", message_id: "m_1" })

  test("a transient Meta error (#1) is retried and the DM then goes out once", async () => {
    sleeps.length = 0
    const server = respondInOrder([metaError(1), ok])

    await expect(sendPrivateReply(auth, COMMENT_ID, "hello")).resolves.toEqual({
      recipient_id: "psid-1",
      message_id: "m_1",
    })
    expect(server.calls()).toBe(2)
    expect(sleeps).toEqual([1000])
  })

  test("a DM still failing after every backoff throws Meta's error", async () => {
    sleeps.length = 0
    const server = respondInOrder([metaError(2)])

    await expect(sendPrivateReply(auth, COMMENT_ID, "hello")).rejects.toThrow()
    expect(server.calls()).toBe(4)
    expect(sleeps).toEqual([1000, 3000, 9000])
  })

  test("a permanent refusal (#551 user unavailable) is not retried", async () => {
    sleeps.length = 0
    const server = respondInOrder([metaError(551, 400)])

    await expect(sendPrivateReply(auth, COMMENT_ID, "hello")).rejects.toThrow()
    expect(server.calls()).toBe(1)
    expect(sleeps).toEqual([])
  })
})
