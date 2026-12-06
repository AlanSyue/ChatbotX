# Upgrading the fork's production from v1.2.1 + backports to upstream v1.25.0

This runbook is specific to the AlanSyue/ChatbotX fork and the self-hosted
instance at `chatbotx.fenny-studio.com`. It is not part of upstream.

## Starting point

- Production runs release `~/.chatbotx/releases/production-2026-09-15.2`, a
  detached worktree at `e2e3cfb44` (branch `fix/restore-comment-automation-public-api`):
  upstream `v1.2.1` plus 16 fork commits, plus two uncommitted edits
  (`integrations/instagram/src/apis/user.ts`, `packages/business/src/conversation/service.ts`).
- Its database has 158 applied migrations, 12 of them fork-only.
- Upgrading to `v1.25.0` applies 199 new upstream migrations.

## What happened to each fork change

| Fork change | Decision | Why |
|---|---|---|
| Threads channel + comment auto-reply (`e2c758044`, `60fe61370`, `a073bc197`, and all of `feat/threads-comment-automation`) | Dropped: upstream has its own | Upstream shipped Threads (#1202, #1353, #1382). The fork's `IntegrationThreads` table is identical apart from two FK names; `reconcile-fork-schema.mjs` keeps existing connections. |
| Comment-automation safeguards: dedupe table, delayed replies, AI reply, private-reply tracking (`4535d6b00`) | Dropped: upstream covers it | Upstream `CommentAutomation` has `replyAfter`, AI agent replies, private replies and `CommentAutomationEvent` dedupe. The fork's `FBCommentAutomationDispatch` is moved to schema `fork_archive`. |
| Comment-automation workspace-token routes (`e2e3cfb44`) | Dropped: upstream covers it | Same paths exist upstream (`/v1/fb-comments*`, `/v1/ig-comments*`, plus bulk delete). MCP tool names change, see below. |
| Workspace-token Bearer parsing and token-free `GET /v1/workspace` (`4535d6b00`) | Dropped: upstream covers it | Upstream rewrote workspace-token auth around hashed `WorkspaceApiToken` rows. |
| Encryption AAD enforcement (`ba3c2bf6f`, `b0b682318`) | Dropped: upstream is compatible | Upstream binds credentials to `user:<id>:<type>:false` / `platform:<type>:false`, the same strings the fork used, and passes the AAD explicitly. |
| Legacy story-reply automation, Facebook and Instagram (`859387234`) | Dropped, Instagram rows moved | Upstream has `IgStoryAutomation` (Instagram only). `migrate-fork-story-automations.mjs` copies Instagram rows. Facebook story automations have no upstream equivalent and stop working. |
| Comment-automation public reply variants (`publicReply.values` as a string array, one sent per comment) | Converted by `normalize-fork-comment-replies.mjs` | Upstream reads `values` as `[{ value }]` and posts every entry. Left as is, `GET /v1/fb-comments` and `/v1/ig-comments` return 500 and the worker's `resolveReplyTexts` throws. The variants become one spintax value, so one reply per comment is kept. |
| Keywords with several random texts (`4535d6b00`) | Dropped | Upstream keywords send one `text`. The fork's `AutomatedResponse.texts` column is left in place, unused; each keyword keeps sending its first text. |
| Isolated dev environment docs/scripts (`f37d0fd33`) | Dropped | Local tooling, not runtime. Still in git history. |
| Instagram name fallback to `@username` (uncommitted) | Carried forward | Not in upstream. Commit `fix(instagram): fall back to the username ...`. |
| `findByContact` ordered by activity (uncommitted) | Dropped: upstream covers it | Upstream's `findByContactWithInboxes` prefers the DM thread, then latest activity. |
| Threads guard tests, i18n keys, `error_log_indexes` migration (`feat/threads-comment-automation`) | Dropped | They test the fork's Threads code; the migration was an upstream one later removed upstream. |

## Fork-only scripts

All four are dry-run by default and refuse to touch a database that does not need them.

- `packages/database/scripts/fork-upgrade-preflight.sql`: read-only counts of
  every fork-only table the upgrade affects. Run before deciding.
- `packages/database/scripts/reconcile-fork-schema.mjs`: run **before**
  `run-migrations.mjs`. Without it the upstream runner stops at
  `20260822110018_add_integration_threads` with
  `relation "IntegrationThreads" already exists`, and later at
  `20260918000000_rename_comment_automation_tables` because of
  `FBCommentAutomationDispatch`.
- `packages/database/scripts/migrate-fork-story-automations.mjs`: run **after**
  `run-migrations.mjs`.
- `packages/database/scripts/normalize-fork-comment-replies.mjs`: run **after**
  `run-migrations.mjs`. Rewrites each string-array `publicReply.values` as one
  `{a|b|c}` spintax value in upstream's single-text shape, so the bot still
  posts one reply per comment, chosen among the same variants. A single
  variant stays plain text. Spintax has no escape sequence, so a variant
  holding `{`, `}`, `|` or a newline (or a block over 500 characters or 20
  variants) cannot be converted faithfully: the script reports those rows and
  `--apply` writes nothing until they are decided (`--allow-first-fallback`
  keeps their first variant; `--mode first` keeps only the first variant of
  every row). Differences from the fork that remain: the variant is chosen
  uniformly at random per send (the fork hashed the comment id), variant edges
  are trimmed, and at most 10 variants are kept (the fork's own cap).

Rehearsed on a throwaway `timescale/timescaledb-ha:pg18-all` database built from
the production release's own migrations, seeded with fork rows: 199 migrations
applied (197 run, 2 recorded by the reconcile script), Threads connection,
comment automations of every type, keyword texts and a legacy workspace token
all survived, and the resulting `public` schema matches a fresh v1.25.0
database except for the fork's leftover columns/tables listed above.

## Lessons from the first attempt (2026-12-06, rolled back)

- The first deploy migrated cleanly but `GET /v1/fb-comments` and
  `/v1/ig-comments` returned 500: 187 of 310 automations still had the fork's
  string-array `publicReply.values`. The rehearsal had only migrated the data;
  it never called the API or the worker on it. A rehearsal now has to start
  the new builder against a production copy and walk every list and get
  endpoint across all pages.
- `pnpm build` restored the builder from the turbo cache of an earlier build
  made without the production `.env`. Always build a release with
  `pnpm turbo run build --force` and check `Cached: 0`.
- Rolling back has to restore Redis too: v1.25 registers its schedulers and
  queues within seconds of the workers starting, and the old workers cannot
  handle those jobs.
- The database rollback was done by restoring into a new database and swapping
  names, which keeps the migrated database for inspection instead of dropping
  it. See Rollback.

## Upgrade steps

Everything before step 5 leaves production running.

1. **Preflight (read-only).** `psql` the production database with
   `fork-upgrade-preflight.sql`. Decide on any Facebook story automations,
   multi-text keywords and delayed story replies it reports; they will change.
2. **Check new requirements.**
   - `REALTIME_BROADCAST_SECRET` must be at least 32 characters (v1.12.0).
   - `JAVASCRIPT_EXECUTOR_URL` and `JAVASCRIPT_EXECUTOR_TOKEN` (min 32 chars)
     are required only if flows use the JavaScript step; that step now runs in
     the separate `apps/javascript-executor` service.
   - Everything else new in `.env.example` is optional with defaults
     (`REDIS_QUEUE_URL`/`REDIS_QUEUE_BULK_URL` fall back to `REDIS_URL`).
   - Remote MCP OAuth needs `MCP_PUBLIC_URL` and the builder routing `/mcp/*`;
     not needed for stdio.
3. **Build the release** as in the existing deploy runbook: new worktree under
   `~/.chatbotx/releases/`, `.env` symlink, `CI=true pnpm install --frozen-lockfile`,
   `pnpm turbo run build --force` (never a cache hit: a cached builder can be
   one built without the production `.env`), copy `.next/static` and `public`
   into the standalone tree,
   check the artifacts. Upstream targets Node >= 24; the pinned runtime is 26.
4. **Prepare the run scripts** (copies, switched in at step 7):
   - `run-workers.sh`: v1.25.0 adds four consumers, `heavy/worker.mjs`,
     `low/worker.mjs`, `notification/worker.mjs` and
     `marketing-message/worker.mjs`. Without them those queues are never
     consumed and nothing reports it. Skip entries whose file is missing
     (`[[ -f "$worker_root/$worker" ]] || continue`) so the same script still
     works after a rollback.
   - `run-mcp.sh`: remove `CHATBOTX_MCP_MESSAGES_PATH` and `CHATBOTX_MCP_SSE_PATH`.
     v1.25.0 refuses to start while either is set. With `CHATBOTX_MCP_BASE_PATH`
     unset the routes stay `/messages` and `/sse`.
     `CHATBOTX_MCP_ALLOWED_HOSTS` is no longer read.
5. **Stop writers and back up.** Stop builder, workers and mcp (`launchctl bootout`
   so KeepAlive does not restart them; wait until no release process is left),
   then run `backup-production.sh`. Prove the backup before migrating:
   `SHA256SUMS` verifies, `pg_restore --list` shows the tables, and a restore
   into a throwaway database matches live row counts. This dump is the
   rollback point.
6. **Migrate**, from the new release's `packages/database`, with
   `DATABASE_URL` from `production.env`:
   1. `node scripts/reconcile-fork-schema.mjs` (dry run), then `--apply`
   2. `node scripts/run-migrations.mjs`
   3. `node scripts/migrate-fork-story-automations.mjs` (dry run), then `--apply`
   4. `pnpm db:backfill-connections -- --dry-run`, then without the flag, then
      `-- --verify` (first three counters must be 0) (v1.12.0)
   5. `node scripts/normalize-fork-comment-replies.mjs` (dry run; it must
      report 0 rows that cannot be converted), then `--apply`
   6. `pnpm db:migrate-shards` only if `MessageShard` has non-main shards.
7. **Switch and start**: atomically repoint `~/.chatbotx/current`, put the new
   run scripts in place, `launchctl bootstrap` builder (wait for
   `/api/health`), then workers, then mcp.
8. **Verify**: `/api/health` and `/api/auth/get-session`, a `/_next/static` chunk
   returns 200, 15 worker processes on the new release, `/api/public-spec.json`
   lists `POST /v1/flows`, an existing workspace API key still authenticates,
   every list and get endpoint the MCP tools use returns 200 across all pages
   (fb-comments and ig-comments first), and the worker logs show a real
   incoming comment matched and answered without error.

Expected downtime is steps 5 to 7: about 10 to 15 minutes, mostly the backup and
the builder start. The migrations took 7 s on the rehearsal database; on
production they scale with data size (largest backfills: `Conversation`,
`AutomatedResponse`, `Product`).

## Destructive migrations in the range

These drop data if the feature was used: `AITrigger` and
`AITriggerToIntegrationOpenai` (`20260911010059`), `AIAssistant`
(`20260912032930`), analytics event tables `AnalyticsBroadcastEvent`,
`AnalyticsFlowNodeEvent`, `AnalyticsSequenceEvent` (`20261026042208`), the old
`Pipeline*` tables (recreated, `20261027105229`), `OAuthAccessToken`
(better-auth 1.7, `20261030151215`; MCP OAuth clients sign in again), and the
columns listed in those migrations. None are reversible without the backup.

## Rollback

Code-only rollback is **not** safe once step 6 ran: the old release reads
`FBCommentAutomation`, which no longer exists. Roll back by:

1. Stopping builder, workers and mcp (`launchctl bootout`).
2. Restoring the step-5 `postgresql.dump` into a new database (create it,
   `CREATE EXTENSION timescaledb`, `timescaledb_pre_restore()`, `pg_restore
   --no-owner`, `timescaledb_post_restore()`), checking its counts, then
   swapping names: `ALTER DATABASE … ALLOW_CONNECTIONS false` on both,
   terminate their sessions, rename the migrated one aside (keep it), rename
   the restored one to the production name, allow connections again, and
   restart TimescaleDB's background workers
   (`SELECT _timescaledb_functions.start_background_workers()`).
3. Restoring Redis whenever the v1.25 workers ran at all: stop the Redis
   container, copy the step-5 `redis.rdb` over `/data/dump.rdb` (AOF is off),
   start it, and check the v1.25-only queues (`heavy`, `low`, `notification`,
   `marketingMessage`) are gone.
4. Restoring the previous `run-workers.sh`/`run-mcp.sh`, repointing
   `~/.chatbotx/current` to `production-2026-09-15.2`, and starting builder
   (wait for `/api/health`), workers and mcp.

Anything written between step 7 and the rollback is lost.

## Workspace API keys and MCP

Existing keys keep working: `20260828025915_create_workspace_api_token`
backfills each `Workspace.token` as a SHA-256 hashed, `full`, unscoped default
`WorkspaceApiToken`, which is what auth now looks up.

The MCP tool surface changes. Tools are now named after the router
(`flows_list`, `flows_create`, `flows_update_draft`, `flows_publish`,
`flows_validate`, `ig_comments_*` and so on), only a curated default set is
listed, and the rest are reachable through `search_tools` / `call_tool`. The
old `*_workspace_token_api` names and the `/v1/story-reply-automation` tools
disappear (`/v1/ig-stories` replaces the Instagram part).
