import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase-service';
import { requireActiveAdmin } from '@/lib/accounts';
import { getOverrideEligibility } from '@/lib/season-status';
import { isTieBreakerWeek, debugError } from '@/lib/utils';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireActiveAdmin(request);
    if (!auth.ok) return auth.response;

    const {
      poolId, 
      participantId, 
      week, 
      season, 
      seasonType, 
      mondayNightScore 
    }: { 
      poolId: string;
      participantId: string;
      week: number;
      season: number;
      seasonType: number;
      mondayNightScore: number;
    } = await request.json();

    // Validate required fields
    if (!poolId || !participantId || !week || !season || !seasonType || mondayNightScore === undefined) {
      return NextResponse.json(
        { success: false, error: 'Missing required fields' },
        { status: 400 }
      );
    }

    // Validate that this is a period week or Super Bowl
    if (!isTieBreakerWeek(week, seasonType)) {
      return NextResponse.json(
        { success: false, error: 'Monday night scores can only be added for tie-breaker weeks or Super Bowl' },
        { status: 400 }
      );
    }

    // Validate score is a positive number
    if (typeof mondayNightScore !== 'number' || mondayNightScore < 0 || !Number.isInteger(mondayNightScore)) {
      return NextResponse.json(
        { success: false, error: 'Monday night score must be a positive integer' },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceClient();
    const { data: pool } = await supabase.from('pools').select('created_by').eq('id', poolId).maybeSingle();
    if (!pool) {
      return NextResponse.json({ success: false, error: 'Pool not found' }, { status: 404 });
    }
    if (!auth.isSuperAdmin && pool.created_by !== auth.email) {
      return NextResponse.json({ success: false, error: 'Insufficient permissions' }, { status: 403 });
    }

    const eligibility = await getOverrideEligibility(poolId, week, seasonType);
    if (!eligibility.allowed) {
      return NextResponse.json(
        { success: false, error: eligibility.reason },
        { status: 403 }
      );
    }

    // Check if participant exists and has picks for this week
    const { data: participant, error: participantError } = await supabase
      .from('participants')
      .select('id, name')
      .eq('id', participantId)
      .eq('pool_id', poolId)
      .single();

    if (participantError || !participant) {
      return NextResponse.json(
        { success: false, error: 'Participant not found' },
        { status: 404 }
      );
    }

    // Check if participant has picks for this week. `picks` has no
    // week/season columns of its own — those live on the game, so filter
    // through the join (filtering picks.week directly errored on every call,
    // which made this whole route fail).
    const { data: picks, error: picksError } = await supabase
      .from('picks')
      .select('id, games!inner(week, season, season_type)')
      .eq('participant_id', participantId)
      .eq('pool_id', poolId)
      .eq('games.week', week)
      .eq('games.season', season)
      .eq('games.season_type', seasonType)
      .limit(1);

    if (picksError) {
      return NextResponse.json(
        { success: false, error: 'Failed to check existing picks' },
        { status: 500 }
      );
    }

    if (!picks || picks.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No picks found for this participant and week' },
        { status: 404 }
      );
    }

    // Get the Monday night game for this week
    const { data: gamesData, error: gamesError } = await supabase
      .from('games')
      .select('*')
      .eq('week', week)
      .eq('season', season)
      .eq('season_type', seasonType);

    if (gamesError) {
      debugError('Error loading games:', gamesError);
      return NextResponse.json(
        { success: false, error: 'Failed to load games for this week' },
        { status: 500 }
      );
    }

    // The Super Bowl itself in Super Bowl week, otherwise the Monday night game
    const { getTieBreakerGame } = await import('@/lib/monday-night-utils');
    const mondayNightGame = getTieBreakerGame(gamesData || [], week, seasonType);

    // Upsert Monday night score to tie_breakers table
    const { error: tieBreakerError } = await supabase
      .from('tie_breakers')
      .upsert({
        participant_id: participantId,
        pool_id: poolId,
        week: week,
        season: season,
        season_type: seasonType,
        answer: mondayNightScore,
        game_id: mondayNightGame?.id || null
      }, {
        onConflict: 'participant_id,pool_id,week,season,season_type'
      });

    if (tieBreakerError) {
      debugError('Error saving Monday night score:', tieBreakerError);
      return NextResponse.json(
        { success: false, error: 'Failed to save Monday night score' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: `Monday night score of ${mondayNightScore} points added for ${participant.name}`
    });

  } catch (error) {
    debugError('Error in override Monday night score:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
