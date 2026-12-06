import { describe, expect, test, vi } from "vitest"
import { ChannelError } from "../src/lib/channel-error"
import { ChannelErrorCategory } from "../src/lib/channel-error-codes"
import {
  COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS,
  isTransientMetaPrivateReplyError,
  sendCommentPrivateReplyWithRetry,
} from "../src/lib/shared/meta-messaging"

const transient = new Error("(#1) Please reduce the amount of data")
const permanent = new Error("(#551) This person isn't available right now")

const run = (send: () => Promise<unknown>) => {
  const sleep = vi.fn().mockResolvedValue(undefined)
  const promise = sendCommentPrivateReplyWithRetry({
    send,
    isRetryable: (error) => error === transient,
    sleep,
  })
  return { promise, sleep }
}

describe("sendCommentPrivateReplyWithRetry", () => {
  test("a DM that fails transiently then succeeds is sent once, after a backoff", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce({ message_id: "m_1" })

    const { promise, sleep } = run(send)

    await expect(promise).resolves.toEqual({ message_id: "m_1" })
    expect(send).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS[0])
  })

  test("gives up after the last backoff and throws the channel's error", async () => {
    const send = vi.fn().mockRejectedValue(transient)

    const { promise, sleep } = run(send)

    await expect(promise).rejects.toBe(transient)
    expect(send).toHaveBeenCalledTimes(
      COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS.length + 1,
    )
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([
      ...COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS,
    ])
  })

  test("a permanent refusal is not retried", async () => {
    const send = vi.fn().mockRejectedValue(permanent)

    const { promise, sleep } = run(send)

    await expect(promise).rejects.toBe(permanent)
    expect(send).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })
})

describe("isTransientMetaPrivateReplyError", () => {
  const mapped = (code: number, category: ChannelErrorCategory) =>
    new ChannelError("x", category, { code })

  test("Meta's generic transient codes retry even when the mapper says unknown", () => {
    for (const code of [1, 2]) {
      expect(
        isTransientMetaPrivateReplyError({
          error: new Error("x"),
          mapped: mapped(code, ChannelErrorCategory.UNKNOWN),
        }),
      ).toBe(true)
    }
  })

  test("rate limits retry", () => {
    expect(
      isTransientMetaPrivateReplyError({
        error: new Error("x"),
        mapped: mapped(613, ChannelErrorCategory.RATE_LIMITED),
      }),
    ).toBe(true)
  })

  test("a timeout with no Graph answer retries", () => {
    const timeout = Object.assign(new Error("timed out"), {
      name: "TimeoutError",
    })
    expect(
      isTransientMetaPrivateReplyError({
        error: timeout,
        mapped: mapped(-1, ChannelErrorCategory.UNKNOWN),
      }),
    ).toBe(true)
  })

  test("an unparseable error (code -1) and permanent answers do not retry", () => {
    expect(
      isTransientMetaPrivateReplyError({
        error: new Error("x"),
        mapped: mapped(-1, ChannelErrorCategory.UNKNOWN),
      }),
    ).toBe(false)
    expect(
      isTransientMetaPrivateReplyError({
        error: new Error("x"),
        mapped: mapped(551, ChannelErrorCategory.USER_BLOCKED),
      }),
    ).toBe(false)
    expect(
      isTransientMetaPrivateReplyError({
        error: new Error("x"),
        mapped: mapped(10, ChannelErrorCategory.PERMISSION_DENIED),
      }),
    ).toBe(false)
  })
})
