/**
 * One-shot data fix for databases from the AlanSyue/ChatbotX fork's
 * production line. Run it AFTER `run-migrations.mjs`.
 *
 * The fork stored a comment automation's public reply variants as a plain
 * string array, `publicReply.values: ["a", "b", "c"]`, and sent ONE of them
 * per comment. Upstream reads `publicReply.values` as `[{ value }]` and sends
 * EVERY entry as its own public reply. Left alone, these rows fail the public
 * API's output validation (`GET /v1/fb-comments` / `/v1/ig-comments` → 500)
 * and crash `resolveReplyTexts` in the worker.
 *
 * Modes:
 * - `spintax` (default): the variants become one `{a|b|c}` spintax block, so
 *   upstream still posts exactly one randomly chosen reply per comment. A
 *   single variant stays plain text (a block needs a `|`). Spintax has no
 *   escape sequence, so a row whose variants cannot form a block — a `{`, `}`,
 *   `|` or newline inside a variant, more than `SPINTAX_MAX_BRANCHES` variants,
 *   or a block longer than `SPINTAX_MAX_BLOCK_LENGTH` — is reported as
 *   unconvertible and `--apply` refuses to write anything, so no row is
 *   silently reduced to one variant. `--allow-first-fallback` writes such rows
 *   with their first variant instead, for an operator who has accepted that.
 * - `first` (`--mode first`): keep only the first non-blank variant.
 *
 * Remaining differences from the fork in `spintax` mode: upstream picks a
 * variant uniformly at random per send, where the fork picked one by hashing
 * the comment id; and branches are trimmed by `applySpintax`.
 *
 * Either way the row ends up in the shape upstream writes for a single text
 * reply: `{ type, value: <text>, values: [{ value: <text> }] }`
 * (`normalizeReplyTexts`). Rows whose `values` are already objects are left
 * alone, so re-running is a no-op. Only counts are printed, never reply text.
 * Dry run by default; pass `--apply` to write.
 *
 * Usage:
 *   DATABASE_URL=... node ./scripts/normalize-fork-comment-replies.mjs
 *   DATABASE_URL=... node ./scripts/normalize-fork-comment-replies.mjs --apply
 *   DATABASE_URL=... node ./scripts/normalize-fork-comment-replies.mjs --mode first --apply
 */
import pg from "pg"

// Mirrors `packages/utils/src/spintax.ts`.
const SPINTAX_MAX_BLOCK_LENGTH = 500
const SPINTAX_MAX_BRANCHES = 20
const UNSAFE_IN_BRANCH = /[{}|\n\r]/
const FORK_MAX_VARIANTS = 10

const apply = process.argv.includes("--apply")
const allowFirstFallback = process.argv.includes("--allow-first-fallback")
const modeIndex = process.argv.indexOf("--mode")
const mode = modeIndex === -1 ? "spintax" : process.argv[modeIndex + 1]
if (mode !== "spintax" && mode !== "first") {
  console.error('--mode must be "spintax" or "first".')
  process.exit(1)
}

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error("DATABASE_URL is required.")
  process.exit(1)
}

/** @returns {{ text: string, how: "single" | "spintax" | "first" | "unconvertible" } | null} */
const resolveSingleReply = (variants, wantedMode) => {
  const texts = variants
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    // The fork only ever chose among the first 10 (`public-reply-text.ts`).
    .slice(0, FORK_MAX_VARIANTS)
  if (texts.length === 0) {
    return null
  }
  if (texts.length === 1) {
    return { text: texts[0], how: "single" }
  }
  if (wantedMode === "first") {
    return { text: texts[0], how: "first" }
  }
  const content = texts.join("|")
  const blockable =
    texts.length <= SPINTAX_MAX_BRANCHES &&
    content.length <= SPINTAX_MAX_BLOCK_LENGTH &&
    !texts.some((t) => UNSAFE_IN_BRANCH.test(t))
  return blockable
    ? { text: `{${content}}`, how: "spintax" }
    : { text: texts[0], how: "unconvertible" }
}

const client = new pg.Client({ connectionString: databaseUrl })
await client.connect()

try {
  const { rows: tables } = await client.query(
    `SELECT to_regclass('"CommentAutomation"') IS NOT NULL AS exists`,
  )
  if (!tables[0].exists) {
    throw new Error(
      "CommentAutomation is missing: run run-migrations.mjs first.",
    )
  }

  const { rows } = await client.query(
    `SELECT id, "publicReply" FROM "CommentAutomation"
     WHERE jsonb_typeof("publicReply"->'values') = 'array'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements("publicReply"->'values') e
         WHERE jsonb_typeof(e) = 'string'
       )
     ORDER BY id`,
  )

  const counts = {
    single: 0,
    spintax: 0,
    first: 0,
    unconvertible: 0,
    blank: 0,
    nonText: 0,
  }
  const updates = []
  for (const { id, publicReply } of rows) {
    const variants = publicReply.values
    if (publicReply.type !== "text") {
      // Not sent as text, so only the shape matters.
      counts.nonText += 1
      const values = variants
        .filter((v) => typeof v === "string" && v.trim().length > 0)
        .map((v) => ({ value: v }))
      updates.push({ id, reply: { ...publicReply, values } })
      continue
    }
    const resolved = resolveSingleReply(variants, mode)
    if (!resolved) {
      counts.blank += 1
      updates.push({
        id,
        reply: { ...publicReply, value: publicReply.value ?? "", values: [] },
      })
      continue
    }
    counts[resolved.how] += 1
    updates.push({
      id,
      reply: {
        ...publicReply,
        value: resolved.text,
        values: [{ value: resolved.text }],
      },
    })
  }

  console.log(
    `Comment automations with string-array publicReply.values: ${rows.length} (mode: ${mode})`,
  )
  console.log(
    `  spintax block: ${counts.spintax}, single text: ${counts.single}, first text: ${counts.first}, unconvertible to spintax: ${counts.unconvertible}, all-blank: ${counts.blank}, non-text reply (shape only): ${counts.nonText}`,
  )

  if (updates.length === 0) {
    console.log("Nothing to normalize.")
    process.exit(0)
  }
  if (counts.unconvertible > 0 && !allowFirstFallback) {
    console.log(
      `${counts.unconvertible} rows cannot become a faithful spintax block (a variant holds {, }, | or a newline, or the block is too long). ${apply ? "Nothing was written." : ""} Decide per row, or re-run with --allow-first-fallback to keep their first variant.`,
    )
    process.exitCode = apply ? 2 : 0
    process.exit()
  }
  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write.")
    process.exit(0)
  }

  await client.query("BEGIN")
  for (const { id, reply } of updates) {
    await client.query(
      `UPDATE "CommentAutomation" SET "publicReply" = $2::jsonb WHERE id = $1`,
      [id, JSON.stringify(reply)],
    )
  }
  await client.query("COMMIT")
  console.log(`Normalized ${updates.length} comment automations.`)
} catch (error) {
  await client.query("ROLLBACK").catch(() => {
    // The original error is what matters; a failed ROLLBACK adds nothing.
  })
  console.error("Normalize failed:", error)
  process.exitCode = 1
} finally {
  await client.end()
}
