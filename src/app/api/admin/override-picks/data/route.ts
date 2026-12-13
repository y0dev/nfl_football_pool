import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase-service';
import { requireActiveAdmin } from '@/lib/accounts';
import { debugError } from '@/lib/utils';

// Server-only replacement for override-picks-panel.tsx's direct
// client-side reads (games for the week, existing picks with joins,
// pool participants) — the write path (POST /api/admin/override-picks)
// already went through a proper server route; only these reads didn't.
export async function GET(request: NextRequest) {
  try {
    const auth = await requireActiveAdmin(request);
    if (!auth.ok) return auth.response;
    const adminEmail = auth.email;

    const { searchParams } = new URL(request.url);
    const poolId = searchParams.get('poolId');
    const week = parseInt(searchParams.get('week') ?? '', 10);
    const season = parseInt(searchParams.get('season') ?? '', 10);
    const seasonType = parseInt(searchParams.get('seasonType') ?? '', 10);
    if (!poolId || isNaN(week) || isNaN(season) || isNaN(seasonType)) {
      return NextResponse.json({ success: false, error: 'poolId, week, season, and seasonType are required' }, { status: 400 });
    }

    const supabase = getSupabaseServiceClient();
    const { data: pool } = await supabase.from('pools').select('created_by').eq('id', poolId).maybeSingle();
    if (!pool) {
      return NextResponse.json({ success: false, error: 'Pool not found' }, { status: 404 });
    }

    if (!auth.isSuperAdmin && pool.created_by !== adminEmail) {
      return NextResponse.json({ success: false, error: 'Insufficient permissions' }, { status: 403 });
    }

    const { data: gamesData } = await supabase
      .from('games').select('id, home_team, away_team, week, season, season_type, kickoff_time, status, winner, home_score, away_score')
      .eq('week', week).eq('season', season).eq('season_type', seasonType)
      .order('kickoff_time', { ascending: true });

    const gameIds = (gamesData ?? []).map(g => g.id);

    let picks: unknown[] = [];
    if (gameIds.length > 0) {
      const { data: picksData } = await supabase
        .from('picks')
        .select(`
          id, participant_id, pool_id, game_id, predicted_winner,
          confidence_points, locked, submitted_by, created_at,
          participants(name, email),
          games(home_team, away_team, week, season, season_type)
        `)
        .eq('pool_id', poolId)
        .in('game_id', gameIds)
        .order('created_at', { ascending: false });

      picks = (picksData ?? []).map(p => ({
        ...p,
        participants: Array.isArray(p.participants) ? p.participants[0] : p.participants,
        games: Array.isArray(p.games) ? p.games[0] : p.games,
      }));
    }

    // Auto-saved drafts (src/app/api/picks/draft/route.ts) for participants
    // who started picking but never submitted — surfaced on the
    // override-picks page as a "Load Draft" shortcut instead of the
    // commissioner having to guess what the participant was going for.
    const { data: draftsData } = await supabase
      .from('pick_drafts')
      .select('participant_id, picks, monday_night_score, updated_at')
      .eq('pool_id', poolId)
      .eq('season', season)
      .eq('season_type', seasonType)
      .eq('week', week);

    // Monday-night (tie-breaker) answers already on file for this week, so
    // the override screens can show them and flag anyone who's missing one.
    const { data: tieBreakersData } = await supabase
      .from('tie_breakers')
      .select('participant_id, answer')
      .eq('pool_id', poolId)
      .eq('season', season)
      .eq('season_type', seasonType)
      .eq('week', week);

    return NextResponse.json({
      success: true,
      games: gamesData ?? [],
      picks,
      drafts: draftsData ?? [],
      tieBreakers: tieBreakersData ?? [],
    });
  } catch (error) {
    debugError('Override picks data error:', error);
    return NextResponse.json({ success: false, error: 'Failed to load override picks data' }, { status: 500 });
  }
}
