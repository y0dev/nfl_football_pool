// deno-lint-ignore-file no-explicit-any
// Fills playoff_teams (the 14 seeded teams participants rank for playoff
// confidence points) from ESPN's standings as soon as Week 18 is over —
// replacing the hand-run scripts/populate-playoff-teams scraper.
//
// Scheduled every 2 hours through January (see
// supabase/migrations/20261213130000_schedule_sync_playoff_teams_cron.sql).
// Every run is safe to repeat: until Week 18 is finished it does nothing,
// once the season's rows match ESPN it does nothing, and it never overwrites
// a season an admin edited by hand (playoff_teams.source = 'manual'). All the
// rules live in ../_shared/playoff-teams.ts so they're unit-tested in Node.
//
// Manual run (service-role key, from the project's API settings):
//   curl -X POST https://<project>.supabase.co/functions/v1/sync-playoff-teams \
//     -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" -H "Content-Type: application/json" \
//     -d '{"season": 2026, "dryRun": true}'
// Body is optional: season defaults to the current NFL season, dryRun to false.
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { withSupabase } from "jsr:@supabase/server@^1"
import { tryAcquireLock, releaseLock } from '../_shared/cron-lock.ts'
import { seasonForDate, syncPlayoffTeams } from '../_shared/playoff-teams.ts'

const JOB_NAME = 'sync-playoff-teams'

function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ fn: JOB_NAME, prefix: '[SH][CRON][PLAYOFFS]', event, ...fields, ts: new Date().toISOString() }))
}

async function readBody(req: Request): Promise<{ season?: unknown; dryRun?: unknown }> {
  try {
    const text = await req.text()
    return text ? JSON.parse(text) : {}
  } catch {
    return {}
  }
}

export default {
  fetch: withSupabase({ auth: 'secret' }, async (req, ctx) => {
    const supabase = ctx.supabaseAdmin
    const startedAt = Date.now()

    const body = await readBody(req)
    const season = Number.isInteger(body.season) ? (body.season as number) : seasonForDate(new Date())
    const dryRun = body.dryRun === true
    log('start', { season, dry_run: dryRun })

    const acquired = await tryAcquireLock(supabase, JOB_NAME)
    if (!acquired) {
      log('skipped_concurrent_run', { season, duration_ms: Date.now() - startedAt })
      return Response.json({ success: true, skipped: true, reason: 'A previous run is still in progress' })
    }

    try {
      const result = await syncPlayoffTeams(supabase, { season, dryRun })
      // Statuses that need a person: the feeds disagree, or participants
      // already ranked teams the new bracket would drop.
      const needsAttention = result.status === 'wild_card_mismatch' || result.status === 'locked_by_submissions'
      log(needsAttention ? 'needs_attention' : 'complete', {
        season,
        status: result.status,
        ...(result.detail ?? {}),
        duration_ms: Date.now() - startedAt,
      })
      return Response.json({ success: true, ...result })
    } catch (error) {
      log('error', { season, message: (error as Error).message, duration_ms: Date.now() - startedAt })
      return Response.json({ success: false, season, error: (error as Error).message }, { status: 500 })
    } finally {
      await releaseLock(supabase, JOB_NAME)
    }
  }),
}
