-- Read-only preflight for upgrading a database from the AlanSyue/ChatbotX
-- fork's production line (v1.2.1 + backports) to upstream v1.25.0.
-- It only SELECTs. Run it against the production database before the upgrade
-- and keep the output: each row says what the upgrade will do to fork-only data.
--
--   psql "$DATABASE_URL" -f packages/database/scripts/fork-upgrade-preflight.sql

\echo '== migration ledger (expect 158 rows, last 20260813121000_sync_threads_backport_snapshot)'
SELECT count(*) AS applied, max(name) AS last FROM drizzle.__drizzle_migrations;

\echo '== Threads connections kept by reconcile-fork-schema.mjs'
SELECT count(*) AS integration_threads FROM "IntegrationThreads";

\echo '== comment automations by type (all carried over by the upstream rename)'
SELECT type, count(*), count(*) FILTER (WHERE "isActive") AS active
FROM "FBCommentAutomation" GROUP BY type ORDER BY type;

\echo '== comment-reply dedupe rows archived to fork_archive (transient state)'
SELECT count(*) AS dispatch_rows,
       count(*) FILTER (WHERE "scheduledAt" > now() AND "privateReplySentAt" IS NULL) AS delayed_not_sent_yet
FROM "FBCommentAutomationDispatch";

\echo '== fork story automations: instagram rows move, messenger rows stop working'
SELECT type, count(*), count(*) FILTER (WHERE "isActive") AS active,
       count(*) FILTER (WHERE "replyAfter"->>'type' <> 'immediately') AS delayed_reply_lost,
       count(*) FILTER (WHERE cardinality("excludeKeywords") > 0) AS exclude_keywords_lost
FROM "StoryReplyAutomation" GROUP BY type ORDER BY type;

\echo '== upstream IG story automations already present'
SELECT count(*), count(*) FILTER (WHERE "isActive") AS active FROM "IgStoryAutomation";

\echo '== keywords with several random texts (only the first is sent after the upgrade)'
SELECT count(*) AS keywords_with_multiple_texts
FROM "AutomatedResponse" WHERE cardinality(texts) > 1;

\echo '== workspaces whose legacy API token becomes the default WorkspaceApiToken'
SELECT count(*) AS workspaces_with_token FROM "Workspace" WHERE token IS NOT NULL;
