import { ChannelError } from "../channel-error"
import { ChannelErrorCategory } from "../channel-error-codes"

export const META_RESPONSE_WINDOW_MS = 24 * 60 * 60 * 1000
export const META_HUMAN_AGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Error code raised when a comment-triggered flow runs past the one anchored
 * DM Meta grants per comment and the contact has not opened a messaging window
 * of their own. Surfaces on the message row as `sendError`, so the inbox says
 * why the rest of the flow is missing.
 */
export const COMMENT_PRIVATE_REPLY_SPENT_CODE =
  "comment_private_reply_already_used"

export function normalizeLastIncomingMessageAt(
  value: Date | string | null | undefined,
): Date | null {
  if (!value) {
    return null
  }
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Whether the contact's own last inbound message still keeps Meta's 24-hour
 * standard messaging window open.
 */
export function isWithinMetaResponseWindow(props: {
  lastIncomingMessageAt: Date | string | null | undefined
  now?: Date | number
}): boolean {
  const lastIncomingMessageAt = normalizeLastIncomingMessageAt(
    props.lastIncomingMessageAt,
  )
  if (!lastIncomingMessageAt) {
    return false
  }

  let nowMs = Date.now()
  if (props.now instanceof Date) {
    nowMs = props.now.getTime()
  } else if (typeof props.now === "number") {
    nowMs = props.now
  }

  return nowMs - lastIncomingMessageAt.getTime() <= META_RESPONSE_WINDOW_MS
}

/**
 * Gate for every message of a comment-triggered private-reply flow after the
 * first one.
 *
 * Meta accepts exactly one comment_id-anchored DM per comment; the first
 * message-producing step spends it. A follow-up can only be delivered as a
 * normal DM, and Meta accepts that only inside the 24-hour window the contact
 * opened by messaging the Page — replying to a comment does not open one. Left
 * unchecked, the Send API rejects the follow-up and `sendFlowStep`'s catch
 * turns it into an opaque failure, so a two-message flow looks like it half
 * worked with no explanation. Fail loudly here instead.
 */
export function assertCommentPrivateReplyFollowUpDeliverable(props: {
  commentId: string
  lastIncomingMessageAt: Date | string | null | undefined
  now?: Date | number
}): void {
  if (isWithinMetaResponseWindow(props)) {
    return
  }

  throw new ChannelError(
    "Meta allows one private reply per comment. The rest of this flow needs the contact to message first — no reply from them in the last 24 hours.",
    ChannelErrorCategory.PAYLOAD_INVALID,
    { code: COMMENT_PRIVATE_REPLY_SPENT_CODE },
  )
}

/**
 * Waits between attempts of a comment_id-anchored private reply: three retries
 * spanning ~13 s. Meta's transient answers (code 1 "unknown error", 2 "service
 * unavailable", the rate-limit codes, a dropped connection) usually clear
 * within seconds, and the comment's 7-day window leaves room for nothing longer
 * to be worth holding a worker for.
 */
export const COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS: readonly number[] = [
  1000, 3000, 9000,
]

/**
 * Sends a comment_id-anchored private reply, retrying transient failures with
 * backoff.
 *
 * Retrying is safe here and only here: Meta accepts exactly ONE private reply
 * per comment ("Only one message can be sent to the person who commented"), so
 * an attempt whose answer was lost cannot be followed by a second DM — the
 * repeat is refused instead. That refusal then surfaces as the final error,
 * which keeps the caller from claiming a delivery it cannot prove.
 *
 * `isRetryable` is the channel's own classification (its `mapToChannelError`)
 * — a permanent answer (blocked user, expired window, bad payload) fails at
 * once.
 */
export async function sendCommentPrivateReplyWithRetry<T>(props: {
  send: () => Promise<T>
  isRetryable: (error: unknown) => boolean
  delaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void
}): Promise<T> {
  const delays = props.delaysMs ?? COMMENT_PRIVATE_REPLY_RETRY_DELAYS_MS
  const sleep =
    props.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  for (let attempt = 0; ; attempt++) {
    try {
      return await props.send()
    } catch (error) {
      const delayMs = delays[attempt]
      if (delayMs === undefined || !props.isRetryable(error)) {
        throw error
      }
      props.onRetry?.({ attempt: attempt + 1, delayMs, error })
      await sleep(delayMs)
    }
  }
}

/**
 * Meta error codes that mean "try again", whichever Meta API answered: 1
 * (unknown error, e.g. "Please reduce the amount of data you're asking for"),
 * 2 (service temporarily unavailable). The channel mappers do not all list
 * them, and they are transient on every Meta surface. Instagram's own `-1` is
 * left to its mapper on purpose: `-1` is also `UNKNOWN_ERROR.code`, the code
 * every unparseable error defaults to, so listing it here would retry
 * everything.
 */
const TRANSIENT_META_ERROR_CODES = new Set([1, 2])

/** Transport failures that carry no Graph answer at all. */
const TRANSIENT_TRANSPORT_SIGNATURES = new Set([
  "TimeoutError",
  "AbortError",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
])

const readTransportSignature = (candidate: unknown): string[] => {
  if (candidate == null || typeof candidate !== "object") {
    return []
  }
  const { name, code, cause } = candidate as {
    name?: unknown
    code?: unknown
    cause?: unknown
  }
  return [
    ...(typeof name === "string" ? [name] : []),
    ...(typeof code === "string" ? [code] : []),
    ...(cause && cause !== candidate ? readTransportSignature(cause) : []),
  ]
}

/**
 * Whether a failed comment private reply is worth another attempt: the
 * channel mapper says so (rate limited, network), Meta answered with one of
 * its generic transient codes, or no answer arrived at all.
 */
export function isTransientMetaPrivateReplyError(props: {
  error: unknown
  mapped: ChannelError
}): boolean {
  if (props.mapped.isRetryable) {
    return true
  }
  if (TRANSIENT_META_ERROR_CODES.has(Number(props.mapped.code))) {
    return true
  }
  const origin = (
    props.error as { getOriginError?: () => unknown } | null
  )?.getOriginError?.()
  return [
    ...readTransportSignature(props.error),
    ...readTransportSignature(origin),
  ].some((signature) => TRANSIENT_TRANSPORT_SIGNATURES.has(signature))
}
