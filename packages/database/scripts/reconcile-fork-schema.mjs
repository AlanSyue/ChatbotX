/**
 * One-shot bridge for databases created by the AlanSyue/ChatbotX fork's
 * production line (v1.2.1 + backports, release `production-2026-09-15.2`)
 * before they run upstream migrations.
 *
 * The fork shipped its own Threads backport (`20260812110000_add_integration_threads`,
 * `20260812110100_add_threads_comment_automation_type`,
 * `20260813120000_reconcile_threads_backport`). Upstream later added the same
 * table and enum value under different migration names
 * (`20260822110018_add_integration_threads`,
 * `20260822110031_add_threads_comment_automation_type`), so the upstream runner
 * fails with `relation "IntegrationThreads" already exists` (and the enum
 * value would fail the same way).
 *
 * The fork's table is column-for-column and index-for-index identical to
 * upstream's; only the two foreign-key names differ. This script renames those
 * two constraints to upstream's names and records the two upstream migrations
 * as applied, so existing Threads connections survive the upgrade.
 *
 * The fork also kept a comment-reply dedupe table, `FBCommentAutomationDispatch`,
 * that upstream replaced with `CommentAutomationEvent`. Upstream's
 * `20260918000000_rename_comment_automation_tables` refuses to finish while any
 * `public` relation still starts with `FBCommentAutomation`, so the fork table
 * (and its indexes) is moved, not dropped, into a `fork_archive` schema.
 *
 * It does nothing on a database without the fork's Threads backport, and is
 * safe to re-run. Dry run by default; pass `--apply` to write.
 *
 * Usage:
 *   DATABASE_URL=... node ./scripts/reconcile-fork-schema.mjs           # dry run
 *   DATABASE_URL=... node ./scripts/reconcile-fork-schema.mjs --apply   # write
 */
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { readMigrationFiles } from "drizzle-orm/migrator"
import pg from "pg"

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsFolder = join(__dirname, "..", "drizzle")
const apply = process.argv.includes("--apply")

const FORK_MARKERS = [
  "20260812110000_add_integration_threads",
  "20260813120000_reconcile_threads_backport",
]

const UPSTREAM_EQUIVALENTS = [
  "20260822110018_add_integration_threads",
  "20260822110031_add_threads_comment_automation_type",
]

const CONSTRAINT_RENAMES = [
  [
    "IntegrationThreads_workspaceId_fkey",
    "IntegrationThreads_workspaceId_Workspace_id_fkey",
  ],
  [
    "IntegrationThreads_inboxId_fkey",
    "IntegrationThreads_inboxId_Inbox_id_fkey",
  ],
]

const ARCHIVED_TABLES = ["FBCommentAutomationDispatch"]

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error("DATABASE_URL is required.")
  process.exit(1)
}

const client = new pg.Client({ connectionString: databaseUrl })
await client.connect()

try {
  const ledger = await client.query(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
  )
  if (!ledger.rows[0]?.exists) {
    console.log("No migration ledger: fresh database, nothing to reconcile.")
    process.exit(0)
  }

  const { rows: applied } = await client.query(
    "SELECT name FROM drizzle.__drizzle_migrations WHERE name IS NOT NULL",
  )
  const appliedNames = new Set(applied.map(({ name }) => name))

  if (!FORK_MARKERS.some((name) => appliedNames.has(name))) {
    console.log("Fork Threads backport not found: nothing to reconcile.")
    process.exit(0)
  }

  const localMigrations = readMigrationFiles({ migrationsFolder })
  const pending = UPSTREAM_EQUIVALENTS.filter((name) => !appliedNames.has(name))
  const toRecord = pending.map((name) => {
    const migration = localMigrations.find((m) => m.name === name)
    if (!migration) {
      throw new Error(
        `Upstream migration ${name} is missing from ${migrationsFolder}`,
      )
    }
    return migration
  })

  const { rows: constraints } = await client.query(
    `SELECT conname FROM pg_constraint
     WHERE conrelid = to_regclass('"IntegrationThreads"')`,
  )
  const existing = new Set(constraints.map(({ conname }) => conname))
  const renames = CONSTRAINT_RENAMES.filter(
    ([from, to]) => existing.has(from) && !existing.has(to),
  )

  const { rows: enumRows } = await client.query(
    `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'fbCommentAutomationType' AND e.enumlabel = 'threads'`,
  )
  if (
    toRecord.some((m) => m.name.endsWith("threads_comment_automation_type")) &&
    enumRows.length === 0
  ) {
    throw new Error(
      "fbCommentAutomationType has no 'threads' value: refusing to mark its migration applied.",
    )
  }
  if (
    toRecord.some((m) => m.name.endsWith("add_integration_threads")) &&
    existing.size === 0
  ) {
    throw new Error(
      "IntegrationThreads is missing: refusing to mark its migration applied.",
    )
  }

  const { rows: archivable } = await client.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1)`,
    [ARCHIVED_TABLES],
  )
  const toArchive = archivable.map(({ relname }) => relname)

  for (const table of toArchive) {
    console.log(
      `${apply ? "Archiving" : "Would archive"} table ${table} into schema fork_archive`,
    )
  }
  for (const [from, to] of renames) {
    console.log(
      `${apply ? "Renaming" : "Would rename"} constraint ${from} -> ${to}`,
    )
  }
  for (const m of toRecord) {
    console.log(
      `${apply ? "Recording" : "Would record"} migration ${m.name} as applied`,
    )
  }
  if (renames.length === 0 && toRecord.length === 0 && toArchive.length === 0) {
    console.log("Already reconciled.")
    process.exit(0)
  }
  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write.")
    process.exit(0)
  }

  await client.query("BEGIN")
  if (toArchive.length > 0) {
    await client.query("CREATE SCHEMA IF NOT EXISTS fork_archive")
  }
  for (const table of toArchive) {
    await client.query(
      `ALTER TABLE "public"."${table}" SET SCHEMA fork_archive`,
    )
  }
  for (const [from, to] of renames) {
    await client.query(
      `ALTER TABLE "IntegrationThreads" RENAME CONSTRAINT "${from}" TO "${to}"`,
    )
  }
  for (const m of toRecord) {
    await client.query(
      `INSERT INTO drizzle.__drizzle_migrations ("hash", "created_at", "name")
       VALUES ($1, $2, $3)`,
      [m.hash, m.folderMillis, m.name],
    )
  }
  await client.query("COMMIT")
  console.log("Fork schema reconciled.")
} catch (error) {
  await client.query("ROLLBACK").catch(() => {
    // The original error is what matters; a failed ROLLBACK adds nothing.
  })
  console.error("Reconcile failed:", error)
  process.exitCode = 1
} finally {
  await client.end()
}
