-- Schedules the sync-playoff-teams Edge Function: every 2 hours, at :20,
-- through January — the month Week 18 ends and the Wild Card round starts.
-- The function itself waits until every Week 18 game is finished, so the
-- schedule only has to cover the window; outside it there's nothing to do.
--
-- Timezone: pg_cron runs in the database timezone, UTC on Supabase. Week 18
-- ends Sunday night US time (Monday ~04:00-05:00 UTC); the first tick after
-- that fills the bracket, days before the Wild Card round.
--
-- Idempotent: the function only writes when ESPN's bracket differs from
-- what's stored, through replace_playoff_teams() (one transaction). A
-- cron_run_locks lock skips a tick that overlaps a still-running one.
--
-- Reuses the 'service_role_key' Vault secret created by
-- 20260803220827_schedule_winners_and_scores_cron.sql.
select cron.schedule(
  'sync-playoff-teams',
  '20 */2 * 1 *',
  $$
  select net.http_post(
    url := 'https://muvtenjtdzlwcwmzksxy.supabase.co/functions/v1/sync-playoff-teams',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')
    ),
    body := '{}'::jsonb
  );
  $$
);

-- cron.schedule is idempotent by job name — re-running this migration
-- updates the existing schedule rather than duplicating it.
