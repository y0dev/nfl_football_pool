import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase-service';
import { debugError } from '@/lib/utils';
import { emailService } from '@/lib/email';
import { requirePoolAdmin } from '@/lib/accounts';

// GET - Get pool details
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: poolId } = await params;
    const auth = await requirePoolAdmin(request, poolId);
    if (!auth.ok) return auth.response;
    const supabase = getSupabaseServiceClient();

    const { data: pool, error } = await supabase
      .from('pools')
      .select('*')
      .eq('id', poolId)
      .single();

    if (error) {
      debugError('Error fetching pool:', error);
      return NextResponse.json(
        { success: false, error: 'Pool not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      pool
    });

  } catch (error) {
    debugError('Error in pool GET API:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PUT - Update pool details
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: poolId } = await params;
    const auth = await requirePoolAdmin(request, poolId);
    if (!auth.ok) return auth.response;
    const body = await request.json();
    const supabase = getSupabaseServiceClient();

    // Validate required fields
    if (!body.name || !body.season) {
      return NextResponse.json(
        { success: false, error: 'Name and season are required' },
        { status: 400 }
      );
    }

    // Update pool
    const { data: updatedPool, error } = await supabase
      .from('pools')
      .update({
        name: body.name,
        season: body.season,
        is_active: body.is_active,
        tie_breaker_method: body.tie_breaker_method || null,
        tie_breaker_question: body.tie_breaker_question || null,
        tie_breaker_answer: body.tie_breaker_answer || null,
      })
      .eq('id', poolId)
      .select()
      .single();

    if (error) {
      debugError('Error updating pool:', error);
      return NextResponse.json(
        { success: false, error: 'Failed to update pool' },
        { status: 500 }
      );
    }

    // Log the action
    await supabase
      .from('audit_logs')
      .insert({
        action: 'update_pool',
        admin_id: null, // Service role doesn't have specific admin ID
        entity: 'pools',
        entity_id: poolId,
        details: { 
          pool_name: body.name,
          updated_fields: Object.keys(body)
        }
      });

    return NextResponse.json({
      success: true,
      pool: updatedPool
    });

  } catch (error) {
    debugError('Error in pool PUT API:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE - Delete pool
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: poolId } = await params;
    const auth = await requirePoolAdmin(request, poolId);
    if (!auth.ok) return auth.response;
    const supabase = getSupabaseServiceClient();

    // First, get the pool details for logging (and, below, for notifying
    // participants/commissioner once the delete succeeds) — competition_type
    // decides which picks/tiebreaker tables actually hold this pool's data;
    // Pick'em and Survivor each use their own tables, not the Confidence-only
    // picks/scores/tie_breakers ones.
    const { data: pool } = await supabase
      .from('pools')
      .select('name, season, created_by, competition_type')
      .eq('id', poolId)
      .single();

    // Get counts of related data for logging — also doubles as the
    // notification recipient list (name/email) once the delete succeeds
    const { data: participants, error: participantsError } = await supabase
      .from('participants')
      .select('id, name, email')
      .eq('pool_id', poolId);

    if (participantsError) {
      debugError('Error checking participants:', participantsError);
    }

    let picksCount = 0;
    let scoresCount = 0;
    let tieBreakersCount = 0;

    if (pool?.competition_type === 'SURVIVOR') {
      const { data: survivorPicks, error: survivorPicksError } = await supabase
        .from('survivor_picks')
        .select('id')
        .eq('pool_id', poolId);
      if (survivorPicksError) debugError('Error checking survivor picks:', survivorPicksError);
      picksCount = survivorPicks?.length || 0;
    } else if (pool?.competition_type === 'PICKEM') {
      const { data: pickemPicks, error: pickemPicksError } = await supabase
        .from('pickem_picks')
        .select('id')
        .eq('pool_id', poolId);
      if (pickemPicksError) debugError('Error checking pickem picks:', pickemPicksError);
      picksCount = pickemPicks?.length || 0;

      const { data: pickemTiebreakers, error: pickemTiebreakersError } = await supabase
        .from('pickem_tiebreakers')
        .select('id')
        .eq('pool_id', poolId);
      if (pickemTiebreakersError) debugError('Error checking pickem tiebreakers:', pickemTiebreakersError);
      tieBreakersCount = pickemTiebreakers?.length || 0;
    } else {
      const { data: picks, error: picksError } = await supabase
        .from('picks')
        .select('id')
        .eq('pool_id', poolId);
      if (picksError) debugError('Error checking picks:', picksError);
      picksCount = picks?.length || 0;

      const { data: scores, error: scoresError } = await supabase
        .from('scores')
        .select('id')
        .eq('pool_id', poolId);
      if (scoresError) debugError('Error checking scores:', scoresError);
      scoresCount = scores?.length || 0;

      const { data: tieBreakers, error: tieBreakersError } = await supabase
        .from('tie_breakers')
        .select('id')
        .eq('pool_id', poolId);
      if (tieBreakersError) debugError('Error checking tie breakers:', tieBreakersError);
      tieBreakersCount = tieBreakers?.length || 0;
    }

    // Delete the pool
    const { error } = await supabase
      .from('pools')
      .delete()
      .eq('id', poolId);

    if (error) {
      debugError('Error deleting pool:', error);
      return NextResponse.json(
        { success: false, error: 'Failed to delete pool' },
        { status: 500 }
      );
    }

    // Log the action with details about related data that will be deleted
    await supabase
      .from('audit_logs')
      .insert({
        action: 'delete_pool',
        admin_id: null, // Service role doesn't have specific admin ID
        entity: 'pools',
        entity_id: poolId,
        details: {
          pool_name: pool?.name || 'Unknown',
          competition_type: pool?.competition_type || 'NFL_CONFIDENCE',
          action: 'deleted',
          related_data_deleted: {
            participants_count: participants?.length || 0,
            picks_count: picksCount,
            scores_count: scoresCount,
            tie_breakers_count: tieBreakersCount
          }
        }
      });

    const deletedCounts = {
      participants: participants?.length || 0,
      picks: picksCount,
      scores: scoresCount,
      tieBreakers: tieBreakersCount
    };

    // Notify every participant with an email, plus the commissioner —
    // deduped by email so a commissioner who's also a participant in their
    // own pool only gets one copy. sendEmail() swallows its own errors and
    // returns false rather than throwing, so a delivery failure here can't
    // turn a successful delete into a 500 response.
    if (pool) {
      const recipients = new Map<string, string>();
      for (const p of participants ?? []) {
        if (p.email) recipients.set(p.email, p.name || p.email);
      }
      if (pool.created_by) {
        recipients.set(pool.created_by, recipients.get(pool.created_by) ?? pool.created_by);
      }
      await Promise.all(
        Array.from(recipients.entries()).map(([email, name]) =>
          emailService.sendPoolDeletedNotification(email, name, pool.name, pool.created_by, deletedCounts.participants, pool.season)
        )
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Pool deleted successfully',
      deletedData: deletedCounts
    });

  } catch (error) {
    debugError('Error in pool DELETE API:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
