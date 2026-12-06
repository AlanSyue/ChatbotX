import { commentAutomationAnalyticsService } from "@chatbotx.io/analytics"
import {
  commentAutomationService,
  contactInboxService,
} from "@chatbotx.io/business"
import type {
  CommentReply,
  IntegrationType,
} from "@chatbotx.io/database/partials"
import type { MessengerAuthValue } from "@chatbotx.io/integration-messenger"
import {
  IntegrationJobAction,
  type IntegrationJobCommentPublicReplyAfterPrivate,
  integrationQueue,
} from "@chatbotx.io/worker-config"
import { logger } from "../../../lib/logger"
import { integrationService } from "../../../services/integrations"
import { willSendReply } from "./automation-matching"
import type { CommentAutomationChannelType } from "./channel-type"
import { executePublicReply } from "./public-reply"
import {
  type ReplyDispatchResult,
  recordAndDispatchReply,
  recordReplyFailure,
  recordWithheldPublicReply,
} from "./record"
import { withReplayPriority } from "./replay-priority"
import type { CommentReplyOutcome } from "./reply-outcome"

/**
 * Channels whose public reply waits for the same automation's private reply.
 *
 * The Meta channels, where a comment automation's public reply usually reads
 * "check your DMs" and the DM is the comment_id-anchored private reply. TikTok
 * is left out: its DM is only permitted once TikTok itself flags the comment,
 * often never, and its public reply does not promise one. Threads has no DM.
 */
const PUBLIC_REPLY_WAITS_FOR_PRIVATE_CHANNELS = new Set<string>([
  "messenger",
  "instagram",
  "instagramFacebook",
])

export type PublicReplyAfterPrivateChannelType =
  IntegrationJobCommentPublicReplyAfterPrivate["data"]["channelType"]

/**
 * Whether this automation's public reply must wait until Meta has accepted its
 * private reply. Only when both are configured and the channel can carry the
 * DM at all; otherwise there is nothing to wait for.
 */
export function publicReplyWaitsForPrivate(props: {
  channelType: CommentAutomationChannelType
  publicReply: CommentReply
  privateReply: CommentReply
  privateReplyUnsupported: boolean
}): boolean {
  return (
    PUBLIC_REPLY_WAITS_FOR_PRIVATE_CHANNELS.has(props.channelType) &&
    !props.privateReplyUnsupported &&
    willSendReply(props.publicReply) &&
    willSendReply(props.privateReply)
  )
}

export type PublicReplyDecision =
  | { action: "none" }
  | { action: "sendNow" }
  | { action: "afterPrivate" }
  | { action: "withhold"; reason: string }

/**
 * What to do with the public reply once the private branch has run.
 *
 * - No public reply configured: nothing.
 * - Not waiting for the DM (no DM configured, or a channel where the public
 *   reply does not depend on it): post it now, as always.
 * - A `text` DM Meta has just accepted: post it now.
 * - A DM that settles later (a flow, an AI reply), or one an earlier run
 *   already claimed: hand it to the job that reads the DM's row.
 * - A DM that failed, was blocked or was never sent: withhold it.
 */
export function decidePublicReply(props: {
  publicReply: CommentReply
  publicWaitsForPrivate: boolean
  privateResult: ReplyDispatchResult | null
  privateOutcome: CommentReplyOutcome | null
  privateNotDeliveredReason: string | null
}): PublicReplyDecision {
  if (!willSendReply(props.publicReply)) {
    return { action: "none" }
  }
  if (!props.publicWaitsForPrivate) {
    return { action: "sendNow" }
  }
  if (
    props.privateResult?.status === "dispatched" &&
    props.privateOutcome?.sendsInline
  ) {
    return { action: "sendNow" }
  }
  if (
    props.privateResult?.status === "dispatched" ||
    props.privateResult?.status === "duplicate"
  ) {
    return { action: "afterPrivate" }
  }
  return {
    action: "withhold",
    reason: props.privateNotDeliveredReason ?? "the private reply was not sent",
  }
}

/**
 * When the job looks at the DM's row again, after the previous look found it
 * unsettled. A flow's first message normally settles within seconds; the
 * schedule runs ~9 minutes in all, so a backlogged chat queue still gets its
 * chance before the public reply is given up on.
 */
const RECHECK_DELAYS_MS = [5000, 15_000, 30_000, 60_000, 120_000, 300_000]

export const publicReplyAfterPrivateJobId = (props: {
  automationId: string
  commentId: string
  attempt: number
}): string =>
  `comment-public-after-private-${props.automationId}-${props.commentId}-${props.attempt}`

/**
 * Schedules the check. `firstDelayMs` is the automation's `replyAfter`, which
 * the DM is also waiting out — the first look happens a few seconds after it.
 * The job id makes a second enqueue for the same attempt (a retried run) a
 * no-op.
 */
export async function enqueuePublicReplyAfterPrivate(
  data: IntegrationJobCommentPublicReplyAfterPrivate["data"] & {
    firstDelayMs?: number
  },
): Promise<void> {
  const { firstDelayMs, ...jobData } = data
  const delay =
    (RECHECK_DELAYS_MS[jobData.attempt] ?? 0) +
    (jobData.attempt === 0 ? (firstDelayMs ?? 0) : 0)
  await integrationQueue.add(
    IntegrationJobAction.commentPublicReplyAfterPrivate,
    {
      type: IntegrationJobAction.commentPublicReplyAfterPrivate,
      data: jobData,
    },
    withReplayPriority({
      delay,
      jobId: publicReplyAfterPrivateJobId(jobData),
      // This job re-enqueues itself on its own schedule; a BullMQ retry would
      // only double it. The public reply itself is claimed before it is posted.
      attempts: 1,
    }),
  )
}

/**
 * Posts a held public reply once the same automation's private reply has been
 * accepted by Meta, or withholds it for good when the DM failed or never
 * settled.
 *
 * The private reply's analytics row is the source of truth: `deliveredAt` is
 * stamped by every send site the moment Meta accepts the DM, `failedAt` when
 * the send is finally refused. Posting goes through the same claim as the main
 * pass, so a re-run never posts twice.
 */
export async function runPublicReplyAfterPrivate(
  data: IntegrationJobCommentPublicReplyAfterPrivate["data"],
): Promise<void> {
  const { automationId, commentId, workspaceId } = data

  const privateState = await commentAutomationAnalyticsService.findReplyState({
    automationId,
    commentId,
    replyChannel: "private",
  })

  if (!privateState?.deliveredAt) {
    const failed = privateState?.status === "failed" || privateState?.failedAt
    const nextAttempt = data.attempt + 1
    if (!failed && nextAttempt < RECHECK_DELAYS_MS.length) {
      await enqueuePublicReplyAfterPrivate({ ...data, attempt: nextAttempt })
      return
    }

    const reason = failed
      ? `the private reply failed: ${privateState?.errorDetail ?? "unknown error"}`
      : "the private reply was not confirmed as delivered in time"
    logger.warn(
      { automationId, commentId, workspaceId, reason },
      "Public reply withheld: the private reply was not delivered",
    )
    if (!failed && privateState) {
      // Never confirmed: say so on the DM's own row too. If the DM does land
      // later, `markDelivered` clears this failure again.
      await commentAutomationAnalyticsService.settleEvent({
        automationId,
        commentId,
        replyChannel: "private",
        status: "failed",
        errorDetail:
          "Not confirmed as delivered in time; the public reply was withheld",
      })
    }
    await withheld(data, reason)
    return
  }

  await postHeldPublicReply(data)
}

async function loadContext(
  data: IntegrationJobCommentPublicReplyAfterPrivate["data"],
) {
  const [contactInbox, automation] = await Promise.all([
    contactInboxService.findBy({ where: { id: data.contactInboxId } }),
    commentAutomationService.findActive({
      workspaceId: data.workspaceId,
      id: data.automationId,
    }),
  ])
  return { contactInbox, automation }
}

async function withheld(
  data: IntegrationJobCommentPublicReplyAfterPrivate["data"],
  reason: string,
): Promise<void> {
  const { contactInbox, automation } = await loadContext(data)
  if (!(contactInbox && automation)) {
    return
  }
  await recordWithheldPublicReply({
    workspaceId: data.workspaceId,
    automationId: data.automationId,
    contactInbox,
    commentId: data.commentId,
    postId: data.postId,
    message: data.message,
    occurredAt: new Date(data.occurredAtIso),
    replyType: automation.publicReply.type,
    reason,
  })
}

async function postHeldPublicReply(
  data: IntegrationJobCommentPublicReplyAfterPrivate["data"],
): Promise<void> {
  const { contactInbox, automation } = await loadContext(data)
  if (!contactInbox) {
    logger.warn(
      { automationId: data.automationId, commentId: data.commentId },
      "Held public reply skipped: contactInbox not found",
    )
    return
  }
  if (!automation) {
    logger.info(
      { automationId: data.automationId, commentId: data.commentId },
      "Held public reply skipped: the automation is no longer active",
    )
    return
  }

  const occurredAt = new Date(data.occurredAtIso)
  const eventContext = {
    workspaceId: data.workspaceId,
    automationId: data.automationId,
    contactInbox,
    commentId: data.commentId,
    postId: data.postId,
    message: data.message,
    occurredAt,
  }

  let outcome: CommentReplyOutcome | null = null
  try {
    const { integrationRow } =
      await integrationService.identifyInboxAndIntegrationAuthFromIdentifier(
        data.integrationType as IntegrationType,
        data.integrationIdentifier,
      )
    outcome = await executePublicReply(automation.publicReply, {
      auth: integrationRow.auth as MessengerAuthValue,
      integrationType: data.integrationType,
      integrationIdentifier: data.integrationIdentifier,
      automationId: data.automationId,
      commentId: data.commentId,
      channelType: data.channelType,
      conversationId: data.conversationId,
      contactInboxId: data.contactInboxId,
      // `replyAfter` was already waited out before the first check.
      delay: 0,
      workspaceId: data.workspaceId,
      contactInbox,
      message: data.message,
      parentMessageId: data.parentMessageId ?? null,
      parentMessageCreatedAt: data.parentMessageCreatedAtIso
        ? new Date(data.parentMessageCreatedAtIso)
        : null,
    })
  } catch (err) {
    logger.error(
      { err, automationId: data.automationId, commentId: data.commentId },
      "Failed to send held public reply",
    )
    await recordReplyFailure({
      ...eventContext,
      channelType: data.channelType,
      replyChannel: "public",
      replyType: automation.publicReply.type,
      error: err,
    })
    return
  }

  if (outcome) {
    await recordAndDispatchReply({
      ...eventContext,
      replyChannel: "public",
      outcome,
    })
  }
}
