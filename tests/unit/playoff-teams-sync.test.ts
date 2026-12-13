// Automatic playoff-team population: supabase/functions/_shared/playoff-teams.ts
// (the sync-playoff-teams Edge Function's rules) against the real
// replace_playoff_teams() migration SQL in PGlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDatabase } from './helpers/pg-supabase';
import {
  ESPN_STANDINGS_URL,
  parseEspnPlayoffSeeds,
  seasonForDate,
  syncPlayoffTeams,
  wildCardMismatches,
  type PlayoffSeed,
} from '../../supabase/functions/_shared/playoff-teams';

const SEASON = 2026;

const AFC = ['Buffalo Bills', 'Denver Broncos', 'Jacksonville Jaguars', 'Pittsburgh Steelers', 'Kansas City Chiefs', 'Cincinnati Bengals', 'Cleveland Browns'];
const NFC = ['San Francisco 49ers', 'Chicago Bears', 'New York Giants', 'Carolina Panthers', 'Minnesota Vikings', 'Detroit Lions', 'Green Bay Packers'];

/** ESPN standings response, in the shape the real feed uses (seeds 8+ included and ignored). */
function standings(afc = AFC, nfc = NFC) {
  const entries = (names: string[], extra: string[]) => [...names, ...extra].map((name, i) => ({
    team: { displayName: name, abbreviation: name.split(' ').pop()!.slice(0, 3).toUpperCase() },
    stats: [
      { name: 'clincher', value: 0, displayValue: i < 7 ? 'x' : 'e' },
      { name: 'playoffSeed', value: i + 1, displayValue: String(i + 1) },
    ],
  }));
  return {
    children: [
      { abbreviation: 'AFC', standings: { entries: entries(afc, ['New England Patriots']) } },
      { abbreviation: 'NFC', standings: { entries: entries(nfc, ['Seattle Seahawks']) } },
    ],
  };
}

function fakeFetch(body: unknown, ok = true) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    return { ok, status: ok ? 200 : 503, statusText: ok ? 'OK' : 'Service Unavailable', json: async () => body };
  };
  return { fn, urls };
}

async function seedWeek18(db: PGlite, finished: number, total = 3) {
  for (let i = 0; i < total; i++) {
    await db.query(
      `INSERT INTO games (id, week, season, season_type, home_team, away_team, kickoff_time, status, winner)
       VALUES ($1, 18, $2, 2, 'Home', 'Away', '2027-01-10T18:00:00Z', $3, $4)`,
      [`w18-${i}`, SEASON, i < finished ? 'final' : 'scheduled', i < finished ? 'Home' : null],
    );
  }
}

async function storedTeams(db: PGlite) {
  const { rows } = await db.query<{ conference: string; seed: number; team_name: string; source: string }>(
    'SELECT conference, seed, team_name, source FROM playoff_teams WHERE season = $1 ORDER BY conference, seed', [SEASON]);
  return rows;
}

test('seasonForDate: January belongs to the previous season', () => {
  assert.equal(seasonForDate(new Date('2027-01-11T05:00:00Z')), 2026);
  assert.equal(seasonForDate(new Date('2026-12-13T05:00:00Z')), 2026);
  assert.equal(seasonForDate(new Date('2026-09-10T05:00:00Z')), 2026);
});

test('parses the 7 seeds per conference and ignores everyone else', () => {
  const seeds = parseEspnPlayoffSeeds(standings());
  assert.equal(seeds.length, 14);
  assert.deepEqual(seeds[0], { team_name: 'Buffalo Bills', team_abbreviation: 'BIL', conference: 'AFC', seed: 1 });
  assert.equal(seeds.find(s => s.conference === 'NFC' && s.seed === 7)?.team_name, 'Green Bay Packers');
  assert.ok(!seeds.some(s => s.team_name === 'Seattle Seahawks'));
});

test('refuses an incomplete bracket rather than storing part of one', () => {
  const missingSeed = standings();
  missingSeed.children[0].standings.entries.splice(3, 1); // AFC #4 gone
  assert.throws(() => parseEspnPlayoffSeeds(missingSeed), /complete playoff bracket: expected 14 teams, got 13/);
  const duplicateSeed = standings();
  duplicateSeed.children[0].standings.entries[3].stats[1].value = 3; // two AFC #3s, no #4
  assert.throws(() => parseEspnPlayoffSeeds(duplicateSeed), /AFC seeds are \[1, 2, 3, 3, 5, 6, 7\]/);
  assert.throws(() => parseEspnPlayoffSeeds({}), /expected 14 teams, got 0/);
});

test('waits while any Week 18 game is unfinished, without calling ESPN', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 2);
  const espn = fakeFetch(standings());
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: espn.fn });
  assert.equal(result.status, 'regular_season_in_progress');
  assert.deepEqual(result.detail, { week_18_finished: 2, week_18_total: 3 });
  assert.equal(espn.urls.length, 0);
  assert.deepEqual(await storedTeams(db), []);
});

test('does nothing when the season has no Week 18 games on record', async () => {
  const { supabase } = await createTestDatabase();
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings()).fn });
  assert.equal(result.status, 'no_regular_season_games');
});

test('writes all 14 teams once Week 18 is final, then is a no-op on every later run', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  const espn = fakeFetch(standings());

  const first = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: espn.fn });
  assert.equal(first.status, 'written');
  assert.deepEqual(espn.urls, [`${ESPN_STANDINGS_URL}?season=${SEASON}`]);
  const rows = await storedTeams(db);
  assert.equal(rows.length, 14);
  assert.ok(rows.every(r => r.source === 'espn'));
  assert.deepEqual(rows.filter(r => r.conference === 'NFC').map(r => r.team_name), NFC);

  const second = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: espn.fn });
  assert.equal(second.status, 'unchanged');
  assert.equal(supabase.rpcCalls.length, 1, 'an unchanged bracket never reaches the RPC');
  assert.equal((await storedTeams(db)).length, 14);
});

test('a dry run reports what it would write and writes nothing', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  const result = await syncPlayoffTeams(supabase, { season: SEASON, dryRun: true, fetchFn: fakeFetch(standings()).fn });
  assert.equal(result.status, 'would_write');
  assert.equal(result.seeds?.length, 14);
  assert.deepEqual(await storedTeams(db), []);
});

test('never overwrites a season an admin entered by hand', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  await db.query(`INSERT INTO playoff_teams (season, team_name, conference, seed) VALUES ($1, 'Seattle Seahawks', 'NFC', 7)`, [SEASON]);
  const espn = fakeFetch(standings());
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: espn.fn });
  assert.equal(result.status, 'manual_override');
  assert.equal(espn.urls.length, 0);
  assert.deepEqual(await storedTeams(db), [{ conference: 'NFC', seed: 7, team_name: 'Seattle Seahawks', source: 'manual' }]);
});

test('re-seeds an ESPN-written bracket when ESPN changes it', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings()).fn });
  const swapped = [AFC[1], AFC[0], ...AFC.slice(2)];
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings(swapped)).fn });
  assert.equal(result.status, 'written');
  assert.equal((await storedTeams(db)).find(r => r.conference === 'AFC' && r.seed === 1)?.team_name, 'Denver Broncos');
});

test('leaves the bracket alone once participants ranked a team it would drop', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings()).fn });
  const { rows: [pool] } = await db.query<{ id: string }>(`INSERT INTO pools (name, season) VALUES ('P', $1) RETURNING id`, [SEASON]);
  const { rows: [person] } = await db.query<{ id: string }>(`INSERT INTO participants (pool_id, name) VALUES ($1, 'Pat') RETURNING id`, [pool.id]);
  await db.query(
    `INSERT INTO playoff_confidence_points (participant_id, pool_id, season, team_name, confidence_points) VALUES ($1, $2, $3, 'Cleveland Browns', 14)`,
    [person.id, pool.id, SEASON]);

  const replaced = [...AFC.slice(0, 6), 'New England Patriots'];
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings(replaced, NFC)).fn });
  assert.equal(result.status, 'locked_by_submissions');
  assert.ok((await storedTeams(db)).some(r => r.team_name === 'Cleveland Browns'));
});

test('holds off when the Wild Card games disagree with the seeds', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  await db.query(
    `INSERT INTO games (id, week, season, season_type, home_team, away_team) VALUES
       ('wc-1', 1, $1, 3, 'Denver Broncos', 'Cleveland Browns'),
       ('wc-2', 1, $1, 3, 'Chicago Bears', 'Seattle Seahawks'),
       ('wc-3', 1, $1, 3, 'TBD', 'TBD')`, [SEASON]);
  const result = await syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch(standings()).fn });
  assert.equal(result.status, 'wild_card_mismatch');
  assert.deepEqual(result.detail, { teams_not_seeded_2_to_7: ['Seattle Seahawks'] });
  assert.deepEqual(await storedTeams(db), []);
});

test('Wild Card check: TBD games and correctly placed teams pass; a 1 seed in a Wild Card game does not', () => {
  const seeds: PlayoffSeed[] = parseEspnPlayoffSeeds(standings());
  assert.deepEqual(wildCardMismatches(seeds, [{ home_team: 'TBD', away_team: 'TBD' }, { home_team: null, away_team: '' }]), []);
  assert.deepEqual(wildCardMismatches(seeds, [{ home_team: 'Denver Broncos', away_team: 'Cleveland Browns' }]), []);
  assert.deepEqual(wildCardMismatches(seeds, [{ home_team: 'Buffalo Bills', away_team: 'Cleveland Browns' }]), ['Buffalo Bills']);
});

test('an ESPN outage is an error, not an empty bracket', async () => {
  const { db, supabase } = await createTestDatabase();
  await seedWeek18(db, 3);
  await assert.rejects(syncPlayoffTeams(supabase, { season: SEASON, fetchFn: fakeFetch({}, false).fn }), /ESPN standings request failed: 503/);
  assert.deepEqual(await storedTeams(db), []);
});

test('replace_playoff_teams rejects a malformed bracket outright', async () => {
  const { supabase } = await createTestDatabase();
  const seeds = parseEspnPlayoffSeeds(standings());
  const dupeSeed = seeds.map(s => (s.team_name === 'Denver Broncos' ? { ...s, seed: 1 } : s));
  const { error } = await supabase.rpc('replace_playoff_teams', { p_season: SEASON, p_teams: dupeSeed });
  assert.match(error?.message ?? '', /expected 7 seeded teams per conference/);
  const short = await supabase.rpc('replace_playoff_teams', { p_season: SEASON, p_teams: seeds.slice(0, 13) });
  assert.match(short.error?.message ?? '', /got 13 rows/);
});
