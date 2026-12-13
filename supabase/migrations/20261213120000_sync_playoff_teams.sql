-- Automatic playoff-team population (supabase/functions/sync-playoff-teams).
--
-- 1. playoff_teams / playoff_confidence_points were created by hand from
--    scripts/create-playoff-tables.sql and never had a migration. The
--    CREATE TABLE IF NOT EXISTS statements below match production exactly,
--    so they're a no-op there and give fresh databases (and the unit tests)
--    the same tables.
-- 2. playoff_teams.source says who wrote a row: 'espn' (the sync) or
--    'manual' (the super-admin Playoff Management page, the old Python
--    script, or anything else). The sync never touches a season that has a
--    manual row: an admin correction wins until the admin deletes that
--    season's rows. Existing rows count as manual.
-- 3. replace_playoff_teams() swaps a season's 14 rows in one transaction,
--    so a failure can't leave a half-filled bracket.

CREATE TABLE IF NOT EXISTS public.playoff_teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season INTEGER NOT NULL,
  team_name VARCHAR(255) NOT NULL,
  team_abbreviation VARCHAR(10),
  conference VARCHAR(50),
  seed INTEGER,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(season, team_name)
);

CREATE TABLE IF NOT EXISTS public.playoff_confidence_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  participant_id UUID NOT NULL REFERENCES public.participants(id) ON DELETE CASCADE,
  pool_id UUID NOT NULL REFERENCES public.pools(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  team_name VARCHAR(255) NOT NULL,
  confidence_points INTEGER NOT NULL CHECK (confidence_points > 0),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(participant_id, pool_id, season, team_name),
  UNIQUE(participant_id, pool_id, season, confidence_points)
);

-- Already on in production (service_role-only access); idempotent.
ALTER TABLE public.playoff_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.playoff_confidence_points ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_playoff_teams_season ON public.playoff_teams(season);
CREATE INDEX IF NOT EXISTS idx_playoff_confidence_points_pool_season ON public.playoff_confidence_points(pool_id, season);

ALTER TABLE public.playoff_teams
  ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'manual';

DO $source_check$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'playoff_teams_source_check') THEN
    ALTER TABLE public.playoff_teams
      ADD CONSTRAINT playoff_teams_source_check CHECK (source IN ('espn', 'manual'));
  END IF;
END $source_check$;

COMMENT ON COLUMN public.playoff_teams.source IS
  'espn = written by the sync-playoff-teams Edge Function; manual = entered by an admin. The sync never overwrites a season with a manual row.';

-- p_teams: [{ "team_name", "team_abbreviation", "conference": "AFC"|"NFC", "seed": 1..7 }] x 14.
-- Returns { "status": ... }:
--   written              the season now holds exactly these 14 rows (source 'espn')
--   unchanged            it already did
--   manual_override      an admin-entered row exists for the season; nothing written
--   locked_by_submissions participants already ranked different teams; nothing written
-- Raises on a malformed bracket, so a bad feed can never be stored.
CREATE OR REPLACE FUNCTION public.replace_playoff_teams(p_season integer, p_teams jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_count integer;
  v_bad integer;
BEGIN
  IF jsonb_typeof(p_teams) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'replace_playoff_teams: p_teams must be a JSON array';
  END IF;

  -- Blocks admin writes to playoff_teams until this transaction ends, so the
  -- checks below can't be raced by a concurrent manual edit.
  LOCK TABLE public.playoff_teams IN SHARE ROW EXCLUSIVE MODE;

  CREATE TEMP TABLE IF NOT EXISTS pg_temp.incoming_playoff_teams (
    team_name text, team_abbreviation text, conference text, seed integer
  ) ON COMMIT DROP;
  DELETE FROM pg_temp.incoming_playoff_teams;
  INSERT INTO pg_temp.incoming_playoff_teams
    SELECT t.team_name, t.team_abbreviation, upper(t.conference), t.seed
    FROM jsonb_to_recordset(p_teams) AS t(team_name text, team_abbreviation text, conference text, seed integer);

  -- A complete bracket: 7 teams per conference, seeds 1..7 once each, 14 distinct names.
  SELECT count(*) INTO v_count FROM pg_temp.incoming_playoff_teams;
  SELECT count(*) INTO v_bad FROM pg_temp.incoming_playoff_teams
    WHERE team_name IS NULL OR btrim(team_name) = '' OR conference NOT IN ('AFC', 'NFC') OR seed IS NULL OR seed NOT BETWEEN 1 AND 7;
  IF v_count <> 14 OR v_bad > 0
     OR (SELECT count(DISTINCT (conference, seed)) FROM pg_temp.incoming_playoff_teams) <> 14
     OR (SELECT count(DISTINCT team_name) FROM pg_temp.incoming_playoff_teams) <> 14 THEN
    RAISE EXCEPTION 'replace_playoff_teams: expected 7 seeded teams per conference (got % rows, % invalid)', v_count, v_bad;
  END IF;

  IF EXISTS (SELECT 1 FROM public.playoff_teams WHERE season = p_season AND source <> 'espn') THEN
    RETURN jsonb_build_object('status', 'manual_override');
  END IF;

  IF NOT EXISTS (
    SELECT conference, seed, team_name FROM public.playoff_teams WHERE season = p_season
    EXCEPT SELECT conference, seed, team_name FROM pg_temp.incoming_playoff_teams
  ) AND (SELECT count(*) FROM public.playoff_teams WHERE season = p_season) = 14 THEN
    RETURN jsonb_build_object('status', 'unchanged');
  END IF;

  -- Once anyone has ranked a team the new bracket drops, changing it would
  -- orphan their picks: leave it for an admin to sort out.
  IF EXISTS (
    SELECT 1 FROM public.playoff_confidence_points p
    WHERE p.season = p_season
      AND p.team_name NOT IN (SELECT team_name FROM pg_temp.incoming_playoff_teams)
  ) THEN
    RETURN jsonb_build_object('status', 'locked_by_submissions');
  END IF;

  DELETE FROM public.playoff_teams WHERE season = p_season;
  INSERT INTO public.playoff_teams (season, team_name, team_abbreviation, conference, seed, source)
    SELECT p_season, team_name, team_abbreviation, conference, seed, 'espn'
    FROM pg_temp.incoming_playoff_teams;

  RETURN jsonb_build_object('status', 'written', 'count', 14);
END;
$$;

REVOKE ALL ON FUNCTION public.replace_playoff_teams(integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_playoff_teams(integer, jsonb) TO service_role;
