import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase-service';
import { debugError } from '@/lib/utils';
import { normalizeGameStatus } from '@/types/game';
import { requireSuperAdmin } from '@/lib/accounts';

export async function GET(request: NextRequest) {
  const auth = await requireSuperAdmin(request);
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url);
    const week = searchParams.get('week');
    const seasonType = searchParams.get('season_type');
    const season = searchParams.get('season') || '2025';

    if (!week || !seasonType) {
      return NextResponse.json(
        { error: 'Week and season_type are required' },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServiceClient();
    
    // Get all games for the specified week
    const { data: games, error } = await supabase
      .from('games')
      .select('status, winner')
      .eq('week', parseInt(week))
      .eq('season_type', parseInt(seasonType))
      .eq('season', parseInt(season));
    
    if (error) {
      debugError('Error checking week status:', error);
      return NextResponse.json(
        { error: 'Failed to check week status' },
        { status: 500 }
      );
    }
    
    // Check if all games are properly finished with both status and winner
    const isGameCompleted = (game: { status?: string | null; winner?: string | null }) => {
      const hasWinner = game.winner && game.winner.trim() !== '';
      const isFinished = normalizeGameStatus(game.status) === 'finished' || game.status?.toLowerCase() === 'cancelled';
      return isFinished && hasWinner;
    };

    const allGamesCompleted = games && games.length > 0 && games.every(isGameCompleted);

    const completedGames = games?.filter(isGameCompleted).length || 0;

    return NextResponse.json({
      week: parseInt(week),
      season_type: parseInt(seasonType),
      season: parseInt(season),
      isCompleted: allGamesCompleted,
      totalGames: games?.length || 0,
      completedGames: completedGames
    });
    
  } catch (error) {
    debugError('Error in week-status API:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
