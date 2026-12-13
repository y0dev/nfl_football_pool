// Fills playoff_teams for a season from ESPN's standings once the regular
// season is over. No imports, so it runs in Deno (the sync-playoff-teams
// Edge Function) and in Node (tests/unit/playoff-teams-sync.test.ts).
//
// Order of checks, cheapest and most conservative first:
//   1. an admin-entered (manual) row for the season  -> leave it alone
//   2. any Week 18 game not finished yet              -> seeds are only projections; wait
//   3. ESPN standings -> 7 seeds per conference        -> malformed feed: write nothing
//   4. Wild Card games already have real teams?        -> they must be the 2..7 seeds
//   5. same 14 rows already stored                     -> nothing to do
//   6. replace_playoff_teams() RPC                     -> atomic swap, re-checks 1 and
//                                                         refuses if participants already
//                                                         ranked a team that would drop out
// deno-lint-ignore-file no-explicit-any

export const ESPN_STANDINGS_URL = 'https://site.api.espn.com/apis/v2/sports/football/nfl/standings'

export const REGULAR_SEASON_TYPE = 2
export const POSTSEASON_TYPE = 3
export const FINAL_REGULAR_SEASON_WEEK = 18
export const WILD_CARD_WEEK = 1

export interface PlayoffSeed {
  team_name: string
  team_abbreviation: string | null
  conference: 'AFC' | 'NFC'
  seed: number
}

export type SyncStatus =
  | 'manual_override'
  | 'no_regular_season_games'
  | 'regular_season_in_progress'
  | 'wild_card_mismatch'
  | 'unchanged'
  | 'would_write'
  | 'written'
  | 'locked_by_submissions'

export interface SyncResult {
  season: number
  status: SyncStatus
  detail?: Record<string, unknown>
  seeds?: PlayoffSeed[]
}

/** NFL seasons are named for the year they start: January's playoffs belong to last year's season. */
export function seasonForDate(now: Date): number {
  const year = now.getUTCFullYear()
  return now.getUTCMonth() < 6 ? year - 1 : year
}

// Same rule as src/lib/season-status.ts's isGameFinished: a winner is the
// reliable signal; a terminal status covers the rare tie.
const TERMINAL_GAME_STATUSES = new Set(['final', 'finished', 'cancelled'])
export function isGameFinished(game: { status?: string | null; winner?: string | null }): boolean {
  if (game.winner != null && game.winner !== '') return true
  const status = game.status?.toLowerCase()
  return status != null && TERMINAL_GAME_STATUSES.has(status)
}

function statValue(entry: any, name: string): number | null {
  const stat = (entry?.stats ?? []).find((s: any) => s?.name === name)
  if (!stat) return null
  const n = typeof stat.value === 'number' ? stat.value : parseFloat(stat.displayValue)
  return Number.isFinite(n) ? n : null
}

/**
 * Seeds 1-7 per conference from ESPN's standings response. Throws unless the
 * result is a complete bracket: a half-read feed must never be stored.
 */
export function parseEspnPlayoffSeeds(json: any): PlayoffSeed[] {
  const seeds: PlayoffSeed[] = []
  for (const group of json?.children ?? []) {
    const conference = String(group?.abbreviation ?? '').toUpperCase()
    if (conference !== 'AFC' && conference !== 'NFC') continue
    for (const entry of group?.standings?.entries ?? []) {
      const seed = statValue(entry, 'playoffSeed')
      if (seed == null || !Number.isInteger(seed) || seed < 1 || seed > 7) continue
      const name = entry?.team?.displayName
      if (typeof name !== 'string' || name.trim() === '') continue
      seeds.push({
        team_name: name.trim(),
        team_abbreviation: typeof entry?.team?.abbreviation === 'string' ? entry.team.abbreviation : null,
        conference,
        seed,
      })
    }
  }
  const problem = bracketProblem(seeds)
  if (problem) throw new Error(`ESPN standings did not give a complete playoff bracket: ${problem}`)
  return sortSeeds(seeds)
}

/** Why `seeds` isn't 7 uniquely seeded teams per conference, or null if it is. */
export function bracketProblem(seeds: PlayoffSeed[]): string | null {
  if (seeds.length !== 14) return `expected 14 teams, got ${seeds.length}`
  for (const conference of ['AFC', 'NFC'] as const) {
    const got = seeds.filter(s => s.conference === conference).map(s => s.seed).sort((a, b) => a - b)
    if (got.join(',') !== '1,2,3,4,5,6,7') return `${conference} seeds are [${got.join(', ')}]`
  }
  if (new Set(seeds.map(s => s.team_name)).size !== 14) return 'a team appears twice'
  return null
}

export function sortSeeds(seeds: PlayoffSeed[]): PlayoffSeed[] {
  return [...seeds].sort((a, b) => a.conference.localeCompare(b.conference) || a.seed - b.seed)
}

export function sameBracket(a: Array<Pick<PlayoffSeed, 'team_name' | 'conference' | 'seed'>>, b: typeof a): boolean {
  const key = (s: (typeof a)[number]) => `${String(s.conference).toUpperCase()}|${s.seed}|${s.team_name}`
  if (a.length !== b.length) return false
  const left = new Set(a.map(key))
  return b.every(s => left.has(key(s)))
}

const isRealTeam = (name: unknown) => typeof name === 'string' && name.trim() !== '' && name.trim().toUpperCase() !== 'TBD'

/**
 * Teams already placed in Wild Card games that aren't a 2-7 seed in `seeds`.
 * Empty when the games are still TBD or everything matches. Both come from
 * ESPN, so a mismatch means one of them is wrong — don't guess which.
 */
export function wildCardMismatches(seeds: PlayoffSeed[], wildCardGames: Array<{ home_team?: string | null; away_team?: string | null }>): string[] {
  const wildCardSeeds = new Set(seeds.filter(s => s.seed >= 2).map(s => s.team_name))
  const placed = wildCardGames.flatMap(g => [g.home_team, g.away_team]).filter(isRealTeam) as string[]
  return [...new Set(placed.filter(name => !wildCardSeeds.has(name.trim())))]
}

export async function fetchEspnPlayoffSeeds(season: number, fetchFn: (url: string) => Promise<any> = fetch): Promise<PlayoffSeed[]> {
  const url = `${ESPN_STANDINGS_URL}?season=${season}`
  const res = await fetchFn(url)
  if (!res.ok) throw new Error(`ESPN standings request failed: ${res.status} ${res.statusText ?? ''}`.trim())
  return parseEspnPlayoffSeeds(await res.json())
}

async function must<T>(p: PromiseLike<{ data: T; error: any }>): Promise<T> {
  const { data, error } = await p
  if (error) throw new Error(error.message ?? String(error))
  return data
}

export async function syncPlayoffTeams(
  supabase: any,
  opts: { season: number; dryRun?: boolean; fetchFn?: (url: string) => Promise<any> },
): Promise<SyncResult> {
  const { season, dryRun = false } = opts

  const existing: any[] = await must(supabase
    .from('playoff_teams')
    .select('team_name, conference, seed, source')
    .eq('season', season))
  const manualRows = existing.filter(r => r.source !== 'espn')
  if (manualRows.length > 0) {
    return { season, status: 'manual_override', detail: { manual_rows: manualRows.length } }
  }

  const finalWeek: any[] = await must(supabase
    .from('games')
    .select('status, winner')
    .eq('season', season)
    .eq('season_type', REGULAR_SEASON_TYPE)
    .eq('week', FINAL_REGULAR_SEASON_WEEK))
  if (finalWeek.length === 0) return { season, status: 'no_regular_season_games' }
  const finished = finalWeek.filter(isGameFinished).length
  if (finished < finalWeek.length) {
    return { season, status: 'regular_season_in_progress', detail: { week_18_finished: finished, week_18_total: finalWeek.length } }
  }

  const seeds = await fetchEspnPlayoffSeeds(season, opts.fetchFn)

  const wildCardGames: any[] = await must(supabase
    .from('games')
    .select('home_team, away_team')
    .eq('season', season)
    .eq('season_type', POSTSEASON_TYPE)
    .eq('week', WILD_CARD_WEEK))
  const mismatches = wildCardMismatches(seeds, wildCardGames)
  if (mismatches.length > 0) {
    return { season, status: 'wild_card_mismatch', detail: { teams_not_seeded_2_to_7: mismatches }, seeds }
  }

  if (sameBracket(existing, seeds)) return { season, status: 'unchanged', seeds }
  if (dryRun) return { season, status: 'would_write', seeds }

  const result: any = await must(supabase.rpc('replace_playoff_teams', { p_season: season, p_teams: seeds }))
  const status = (result?.status ?? 'written') as SyncStatus
  return { season, status, seeds }
}
