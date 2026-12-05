/**
 * One-shot data move for databases from the AlanSyue/ChatbotX fork's production
 * line: copies the fork-only `StoryReplyAutomation` rows of type `instagram`
 * into upstream's `IgStoryAutomation`, which is what the worker reads after the
 * upgrade. Run it AFTER `run-migrations.mjs`.
 *
 * Nothing reads `StoryReplyAutomation` after the upgrade, so without this the
 * fork's Instagram story-reply automations silently stop answering.
 *
 * Mapping (lossy where upstream has no equivalent; every loss is printed):
 * - `storyTarget` {specific|all} -> `story` {storyIds|all}
 * - `includeKeywords`, `reply`, `isActive`, `startTime`, `endTime`,
 *   `repliesCount`, `name`, `workspaceId` copied as-is
 * - `trigger` = storyReply, `inboxId` = NULL (every Instagram Login account of
 *   the workspace, same as the fork), `folderId` = NULL (the fork's
 *   `storyReply` folders are not `igStory` folders)
 * - DROPPED: `replyAfter` (upstream story automations reply immediately) and
 *   `excludeKeywords` (upstream has none)
 * - NOT MOVED: `messenger` rows. Upstream has no Facebook story automation.
 *
 * The new row reuses the fork row's id, so re-running is a no-op
 * (`ON CONFLICT (id) DO NOTHING`). The fork table is left untouched.
 * Dry run by default; pass `--apply` to write.
 *
 * Usage:
 *   DATABASE_URL=... node ./scripts/migrate-fork-story-automations.mjs
 *   DATABASE_URL=... node ./scripts/migrate-fork-story-automations.mjs --apply
 */
import pg from "pg"

const apply = process.argv.includes("--apply")

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error("DATABASE_URL is required.")
  process.exit(1)
}

const client = new pg.Client({ connectionString: databaseUrl })
await client.connect()

const toStory = (storyTarget) => ({
  type: storyTarget?.type === "specific" ? "storyIds" : "all",
  value: storyTarget?.type === "specific" ? (storyTarget.value ?? []) : [],
})

try {
  const { rows: tables } = await client.query(
    `SELECT to_regclass('"StoryReplyAutomation"') IS NOT NULL AS legacy,
            to_regclass('"IgStoryAutomation"') IS NOT NULL AS upstream`,
  )
  if (!tables[0].legacy) {
    console.log("No StoryReplyAutomation table: nothing to move.")
    process.exit(0)
  }
  if (!tables[0].upstream) {
    throw new Error(
      "IgStoryAutomation is missing: run run-migrations.mjs first.",
    )
  }

  const { rows } = await client.query(
    `SELECT s.*, (i.id IS NOT NULL) AS "alreadyMoved"
     FROM "StoryReplyAutomation" s
     LEFT JOIN "IgStoryAutomation" i ON i.id = s.id
     ORDER BY s.id`,
  )

  const messenger = rows.filter((r) => r.type === "messenger")
  const instagram = rows.filter((r) => r.type === "instagram")
  const pending = instagram.filter((r) => !r.alreadyMoved)

  console.log(
    `StoryReplyAutomation: ${rows.length} rows (${instagram.length} instagram, ${messenger.length} messenger); ${pending.length} instagram rows to move.`,
  )
  for (const r of messenger) {
    console.log(
      `  NOT MOVED (no upstream Facebook story automation): id=${r.id} workspace=${r.workspaceId} active=${r.isActive} name=${JSON.stringify(r.name)}`,
    )
  }
  for (const r of pending) {
    const losses = []
    if (r.replyAfter?.type && r.replyAfter.type !== "immediately") {
      losses.push(`replyAfter=${JSON.stringify(r.replyAfter)} -> immediate`)
    }
    if ((r.excludeKeywords ?? []).length > 0) {
      losses.push(
        `excludeKeywords=${JSON.stringify(r.excludeKeywords)} dropped`,
      )
    }
    if (r.folderId) {
      losses.push(`folderId=${r.folderId} -> none`)
    }
    console.log(
      `  ${apply ? "Moving" : "Would move"} id=${r.id} workspace=${r.workspaceId} active=${r.isActive} name=${JSON.stringify(r.name)}${losses.length ? `; ${losses.join("; ")}` : ""}`,
    )
  }

  const { rows: overlap } = await client.query(
    `SELECT DISTINCT i."workspaceId" FROM "IgStoryAutomation" i
     WHERE i."isActive" AND i.trigger = 'storyReply' AND i."workspaceId" = ANY($1::bigint[])`,
    [pending.filter((r) => r.isActive).map((r) => r.workspaceId)],
  )
  for (const { workspaceId } of overlap) {
    console.log(
      `  WARNING workspace ${workspaceId} already has active IgStoryAutomation story-reply rules; check for overlapping keywords after the move.`,
    )
  }

  if (pending.length === 0 || !apply) {
    if (!apply && pending.length > 0) {
      console.log("Dry run only. Re-run with --apply to write.")
    }
    process.exit(0)
  }

  await client.query("BEGIN")
  for (const r of pending) {
    await client.query(
      `INSERT INTO "IgStoryAutomation"
        (id, "createdAt", "updatedAt", name, "workspaceId", "folderId", type,
         "isActive", "startTime", "endTime", "repliesCount", story, reply,
         "includeKeywords", trigger, "inboxId")
       VALUES ($1, $2, now(), $3, $4, NULL, 'instagram', $5, $6, $7, $8, $9, $10,
               $11, 'storyReply', NULL)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.createdAt,
        r.name,
        r.workspaceId,
        r.isActive,
        r.startTime,
        r.endTime,
        r.repliesCount,
        JSON.stringify(toStory(r.storyTarget)),
        JSON.stringify(r.reply),
        JSON.stringify(r.includeKeywords),
      ],
    )
  }
  await client.query("COMMIT")
  console.log(`Moved ${pending.length} story automations.`)
} catch (error) {
  await client.query("ROLLBACK").catch(() => {
    // The original error is what matters; a failed ROLLBACK adds nothing.
  })
  console.error("Story automation move failed:", error)
  process.exitCode = 1
} finally {
  await client.end()
}
