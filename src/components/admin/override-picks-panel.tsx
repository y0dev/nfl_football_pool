'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Target, Users, Calendar, Edit, RefreshCw, AlertTriangle } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { PERIOD_WEEKS, SEASON_TYPE_OPTIONS, isTieBreakerWeek } from '@/lib/utils';
import { getTieBreakerGame } from '@/lib/monday-night-utils';
import type { Game } from '@/types/game';
import { loadCurrentWeek } from '@/actions/loadCurrentWeek';
import { useAuth } from '@/lib/auth';
import type { OverrideEligibility } from '@/lib/season-status';

const surface = 'oklch(17% 0.028 255)';
const card    = 'oklch(20% 0.03 255)';
const border  = 'oklch(26% 0.03 255)';
const green   = 'oklch(46% 0.14 155)';
const greenHi = 'oklch(59% 0.15 155)';
const text    = 'oklch(95% 0.006 255)';
const textMid = 'oklch(72% 0.015 255)';
const textDim = 'oklch(50% 0.018 255)';
const amber   = 'oklch(72% 0.16 60)';

const bc = { fontFamily: 'var(--font-barlow-condensed)' } as const;
const b  = { fontFamily: 'var(--font-barlow)' } as const;

interface Pick {
  id: string;
  participant_id: string;
  pool_id: string;
  game_id: string;
  predicted_winner: string;
  confidence_points: number;
  locked: boolean;
  submitted_by?: string;
  created_at: string;
  participants?: { name: string; email?: string };
  games?: { home_team: string; away_team: string; week: number; season: number; season_type: number };
}

interface WeekInfo {
  week: number;
  season: number;
  seasonType: number;
  isTieBreakerWeek: boolean;
}

interface OverridePicksPanelProps {
  poolId: string;
  poolName: string;
  currentSeason: number;
  seasonScope?: number[];
}

export function OverridePicksPanel({ poolId, poolName, currentSeason, seasonScope }: OverridePicksPanelProps) {
  const { toast } = useToast();
  const { user } = useAuth();
  const router = useRouter();

  // Only offer season types this pool actually covers, and the correct week
  // range for whichever one is selected — a pool scoped to Regular Season
  // only shouldn't let a commissioner override picks for Playoffs weeks.
  const seasonTypes = useMemo(() => {
    const scope = seasonScope && seasonScope.length > 0 ? seasonScope : [1, 2, 3];
    const allowed = SEASON_TYPE_OPTIONS.filter(t => scope.includes(t.value));
    return allowed.length > 0 ? allowed : SEASON_TYPE_OPTIONS.filter(t => t.value === 2);
  }, [seasonScope]);

  const [selectedWeek, setSelectedWeek] = useState<string>('');
  const [selectedSeasonType, setSelectedSeasonType] = useState<string>('');
  const [isLoading, setIsLoading] = useState(true);

  const weeks = useMemo(() => {
    const type = seasonTypes.find(t => t.value.toString() === selectedSeasonType) ?? seasonTypes[0];
    const count = type?.weeks ?? 18;
    return Array.from({ length: count }, (_, i) => i + 1);
  }, [selectedSeasonType, seasonTypes]);
  const [weekInfo, setWeekInfo] = useState<WeekInfo | null>(null);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [isLoadingPicks, setIsLoadingPicks] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showMondayNightDialog, setShowMondayNightDialog] = useState(false);
  const [selectedParticipantForManagement, setSelectedParticipantForManagement] = useState<string>('');
  const [availableGames, setAvailableGames] = useState<Array<{
    id: string; home_team: string; away_team: string;
    week: number; season: number; season_type: number;
    kickoff_time: string; status: string;
  }>>([]);
  const [allParticipants, setAllParticipants] = useState<Array<{ id: string; name: string; email: string | null }>>([]);
  const [mondayNightScore, setMondayNightScore] = useState<string>('');
  // participant_id → Monday-night answer on file for the selected week
  const [tieBreakers, setTieBreakers] = useState<Map<string, number>>(new Map());
  const [eligibility, setEligibility] = useState<OverrideEligibility | null>(null);

  // Who still needs a pick for the selected week is exactly who this tab
  // exists to help with — surface them first in the dropdown instead of
  // making the commissioner hunt for them in a plain A-Z list.
  const participantsWithPicks = useMemo(() => new Set(picks.map(p => p.participant_id)), [picks]);
  const sortedParticipants = useMemo(() => {
    return [...allParticipants].sort((a, b) => {
      const aMissing = !participantsWithPicks.has(a.id);
      const bMissing = !participantsWithPicks.has(b.id);
      if (aMissing !== bMissing) return aMissing ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [allParticipants, participantsWithPicks]);

  const loadOverrideData = useCallback(async (week: number, seasonType: number) => {
    if (!user?.email) return null;
    const res = await fetch(`/api/admin/override-picks/data?poolId=${poolId}&week=${week}&season=${currentSeason}&seasonType=${seasonType}`, {
      headers: { 'x-admin-email': user.email },
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load override picks data');
    return data as { games: typeof availableGames; picks: typeof picks; tieBreakers?: Array<{ participant_id: string; answer: number }> };
  }, [poolId, currentSeason, user?.email]);

  const loadPicks = useCallback(async (week: number, seasonType: number) => {
    setIsLoadingPicks(true);
    try {
      const data = await loadOverrideData(week, seasonType);
      setPicks(data?.picks ?? []);
      setTieBreakers(new Map((data?.tieBreakers ?? []).map(t => [t.participant_id, t.answer])));
    } catch {
      toast({ title: 'Error', description: 'Failed to load picks', variant: 'destructive' });
    } finally {
      setIsLoadingPicks(false);
    }
  }, [loadOverrideData, toast]);

  const loadAvailableGames = useCallback(async (week: number, seasonType: number) => {
    try {
      const data = await loadOverrideData(week, seasonType);
      setAvailableGames(data?.games ?? []);
    } catch { /* non-critical */ }
  }, [loadOverrideData]);

  const loadAllParticipants = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/pool-participants?poolId=${poolId}`);
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error);
      setAllParticipants(data.participants ?? []);
    } catch { /* non-critical */ }
  }, [poolId]);

  useEffect(() => {
    const init = async () => {
      const scopeValues = seasonTypes.map(t => t.value);
      const defaultType = seasonTypes.find(t => t.value === 2) ?? seasonTypes[0];
      try {
        // Default to the actual current week (first week if the season
        // hasn't started yet, the in-progress week once it has) rather than
        // just the latest week with games loaded — a commissioner shouldn't
        // land on the season finale by default.
        const current = await loadCurrentWeek();
        if (current.season_type && (scopeValues as number[]).includes(current.season_type)) {
          setSelectedSeasonType(String(current.season_type));
          setSelectedWeek(String(current.week_number));
        } else {
          setSelectedSeasonType(String(defaultType?.value ?? 2));
          setSelectedWeek('1');
        }
      } catch {
        setSelectedSeasonType(String(defaultType?.value ?? 2));
        setSelectedWeek('1');
      } finally {
        setIsLoading(false);
      }
    };
    init();
    loadAllParticipants();
  }, [poolId, loadAllParticipants, seasonTypes]);

  const loadEligibility = useCallback(async (week: number, seasonType: number) => {
    try {
      const response = await fetch(`/api/admin/override-eligibility?poolId=${poolId}&week=${week}&seasonType=${seasonType}`);
      const result = await response.json();
      setEligibility(result.success ? { allowed: result.allowed, reason: result.reason } : { allowed: true });
    } catch {
      setEligibility({ allowed: true });
    }
  }, [poolId]);

  useEffect(() => {
    if (selectedWeek && selectedSeasonType) {
      const week = parseInt(selectedWeek);
      const seasonType = parseInt(selectedSeasonType);
      setWeekInfo({
        week, season: currentSeason, seasonType,
        isTieBreakerWeek: isTieBreakerWeek(week, seasonType),
      });
      loadPicks(week, seasonType);
      loadAvailableGames(week, seasonType);
      loadEligibility(week, seasonType);
    } else {
      setWeekInfo(null);
      setPicks([]);
      setTieBreakers(new Map());
      setAvailableGames([]);
      setEligibility(null);
    }
  }, [selectedWeek, selectedSeasonType, currentSeason, loadPicks, loadAvailableGames, loadEligibility]);

  const submitMondayNightScore = useCallback(async () => {
    if (!selectedParticipantForManagement || !mondayNightScore.trim()) {
      toast({ title: 'Error', description: 'Please enter a Monday night score', variant: 'destructive' });
      return;
    }
    const score = Number(mondayNightScore);
    if (!Number.isInteger(score) || score < 0) {
      toast({ title: 'Error', description: 'Score must be a whole number, 0 or more', variant: 'destructive' });
      return;
    }
    setIsSaving(true);
    try {
      const response = await fetch('/api/admin/override-monday-night-score', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolId, participantId: selectedParticipantForManagement,
          week: parseInt(selectedWeek || '1'), season: currentSeason,
          seasonType: parseInt(selectedSeasonType || '2'), mondayNightScore: score,
        }),
      });
      const result = await response.json();
      if (result.success) {
        toast({ title: 'Success', description: result.message });
        setShowMondayNightDialog(false);
        setMondayNightScore('');
        loadPicks(parseInt(selectedWeek || '1'), parseInt(selectedSeasonType || '2'));
      } else {
        toast({ title: 'Error', description: result.error, variant: 'destructive' });
      }
    } catch {
      toast({ title: 'Error', description: 'An unexpected error occurred', variant: 'destructive' });
    } finally {
      setIsSaving(false);
    }
  }, [selectedParticipantForManagement, mondayNightScore, poolId, selectedWeek, currentSeason, selectedSeasonType, toast, loadPicks]);

  // Tie-breaker weeks only: everyone with picks in but no Monday-night score
  // on file — they'd have nothing to break a tie with.
  const missingTieBreaker = useMemo(() => {
    if (!weekInfo?.isTieBreakerWeek) return [];
    return allParticipants
      .filter(p => participantsWithPicks.has(p.id) && !tieBreakers.has(p.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [weekInfo, allParticipants, participantsWithPicks, tieBreakers]);

  const openMondayNightDialog = () => {
    const existing = tieBreakers.get(selectedParticipantForManagement);
    setMondayNightScore(existing != null ? String(existing) : '');
    setShowMondayNightDialog(true);
  };

  if (isLoading) {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <RefreshCw style={{ width: 24, height: 24, color: textDim, margin: '0 auto 0.5rem', animation: 'spin 1s linear infinite' }} />
        <p style={{ ...b, color: textMid, fontSize: '0.85rem' }}>Loading…</p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

      {/* Week / Season Type selectors */}
      <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '1.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.4rem' }}>
          <Target style={{ width: 16, height: 16, color: greenHi }} />
          <p style={{ ...bc, fontWeight: 800, fontSize: '0.9rem', letterSpacing: '0.07em', color: text, textTransform: 'uppercase' }}>
            Select Week
          </p>
        </div>
        <p style={{ ...b, fontSize: '0.8rem', color: textDim, marginBottom: '1.25rem' }}>
          Choose a week and season type to manage picks for {poolName}
        </p>
        <div className="admin-3col-grid" style={{ marginBottom: 0 }}>
          <div>
            <label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Week</label>
            <Select value={selectedWeek} onValueChange={setSelectedWeek}>
              <SelectTrigger style={{ background: surface, border: `1px solid ${border}`, color: text, ...b }}>
                <SelectValue placeholder="Select a week" />
              </SelectTrigger>
              <SelectContent>
                {weeks.map((week) => {
                  const isTieBreaker = PERIOD_WEEKS.includes(week as typeof PERIOD_WEEKS[number]);
                  return (
                    <SelectItem key={week} value={week.toString()}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <Calendar style={{ width: 13, height: 13 }} />
                        <span>Week {week}</span>
                        {isTieBreaker && (
                          <span style={{ ...bc, fontWeight: 700, fontSize: '0.6rem', letterSpacing: '0.07em', padding: '0.1rem 0.35rem', borderRadius: 3, textTransform: 'uppercase', background: `oklch(72% 0.16 60 / 0.15)`, color: amber, border: `1px solid oklch(72% 0.16 60 / 0.35)` }}>
                            Tie-breaker
                          </span>
                        )}
                      </div>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Season Type</label>
            <Select value={selectedSeasonType} onValueChange={(v) => { setSelectedSeasonType(v); setSelectedWeek('1'); }}>
              <SelectTrigger style={{ background: surface, border: `1px solid ${border}`, color: text, ...b }}>
                <SelectValue placeholder="Season type" />
              </SelectTrigger>
              <SelectContent>
                {seasonTypes.map((t) => (
                  <SelectItem key={t.value} value={t.value.toString()}>{t.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Lock/inactive banner */}
      {weekInfo && eligibility?.allowed === false && (
        <div style={{ background: card, border: `1px solid oklch(50% 0.18 60 / 0.4)`, borderLeft: `3px solid ${amber}`, borderRadius: 10, padding: '1rem 1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <AlertTriangle style={{ width: 16, height: 16, color: amber, flexShrink: 0 }} />
          <p style={{ ...b, fontSize: '0.85rem', color: text }}>{eligibility.reason}</p>
        </div>
      )}

      {/* Missing Monday-night scores (tie-breaker weeks) */}
      {weekInfo && !isLoadingPicks && missingTieBreaker.length > 0 && (
        <div style={{ background: card, border: `1px solid oklch(50% 0.18 60 / 0.4)`, borderLeft: `3px solid ${amber}`, borderRadius: 10, padding: '1rem 1.25rem', display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
          <AlertTriangle style={{ width: 16, height: 16, color: amber, flexShrink: 0, marginTop: 2 }} />
          <div>
            <p style={{ ...b, fontSize: '0.85rem', color: text }}>
              {missingTieBreaker.length} participant{missingTieBreaker.length !== 1 ? 's have' : ' has'} picks for Week {weekInfo.week} but no Monday night score, so they have no tie-breaker:
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.5rem' }}>
              {missingTieBreaker.map(p => (
                <button
                  key={p.id}
                  onClick={() => setSelectedParticipantForManagement(p.id)}
                  style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.04em', padding: '0.2rem 0.55rem', borderRadius: 4, background: 'oklch(72% 0.16 60 / 0.15)', color: amber, border: `1px solid oklch(72% 0.16 60 / 0.35)`, cursor: 'pointer' }}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Participant management */}
      {weekInfo && (
        <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '1.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.4rem' }}>
            <Users style={{ width: 16, height: 16, color: greenHi }} />
            <p style={{ ...bc, fontWeight: 800, fontSize: '0.9rem', letterSpacing: '0.07em', color: text, textTransform: 'uppercase' }}>
              Manage Picks — Week {weekInfo.week}
            </p>
          </div>
          <p style={{ ...b, fontSize: '0.8rem', color: textDim, marginBottom: '1.25rem' }}>
            Select a participant to add or override their picks.
          </p>
          <div style={{ marginBottom: '1.25rem' }}>
            <label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>
              Select Participant
            </label>
            <Select value={selectedParticipantForManagement} onValueChange={setSelectedParticipantForManagement}>
              <SelectTrigger style={{ background: surface, border: `1px solid ${border}`, color: text, ...b }}>
                <SelectValue placeholder="Choose a participant" />
              </SelectTrigger>
              <SelectContent>
                {sortedParticipants.map(p => {
                  const hasPicks = participantsWithPicks.has(p.id);
                  return (
                    <SelectItem key={p.id} value={p.id}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span>{p.name} ({p.email || 'No email'})</span>
                        <span style={{
                          ...bc, fontWeight: 700, fontSize: '0.6rem', letterSpacing: '0.06em', padding: '0.1rem 0.35rem', borderRadius: 3, textTransform: 'uppercase',
                          background: hasPicks ? 'oklch(59% 0.15 155 / 0.15)' : 'oklch(72% 0.16 60 / 0.15)',
                          color: hasPicks ? greenHi : amber,
                          border: `1px solid ${hasPicks ? 'oklch(59% 0.15 155 / 0.35)' : 'oklch(72% 0.16 60 / 0.35)'}`,
                        }}>
                          {hasPicks ? 'Picks in' : 'No picks yet'}
                        </span>
                      </div>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>

          {selectedParticipantForManagement && (() => {
            const participantPicks = picks.filter(p => p.participant_id === selectedParticipantForManagement);
            const participant = allParticipants.find(p => p.id === selectedParticipantForManagement);
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ padding: '0.85rem 1rem', background: surface, border: `1px solid ${border}`, borderRadius: 8 }}>
                  <p style={{ ...bc, fontWeight: 800, fontSize: '0.88rem', color: text, marginBottom: '0.3rem' }}>{participant?.name}</p>
                  <p style={{ ...b, fontSize: '0.8rem', color: textMid }}>
                    {participantPicks.length > 0
                      ? `${participantPicks.length} picks submitted for Week ${weekInfo.week}`
                      : `No picks submitted for Week ${weekInfo.week}`}
                  </p>
                  {weekInfo.isTieBreakerWeek && participantPicks.length > 0 && (
                    <p style={{ ...b, fontSize: '0.8rem', color: tieBreakers.has(selectedParticipantForManagement) ? textMid : amber, marginTop: '0.2rem' }}>
                      {tieBreakers.has(selectedParticipantForManagement)
                        ? `Monday night score: ${tieBreakers.get(selectedParticipantForManagement)}`
                        : 'No Monday night score on file'}
                    </p>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => router.push(`/league/pool/${poolId}/override-picks/${selectedParticipantForManagement}?week=${weekInfo.week}&seasonType=${weekInfo.seasonType}`)}
                    disabled={eligibility?.allowed === false}
                    style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.9rem', background: eligibility?.allowed === false ? textDim : green, color: text, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: eligibility?.allowed === false ? 'not-allowed' : 'pointer' }}
                  >
                    <Edit style={{ width: 13, height: 13 }} />
                    {participantPicks.length > 0 ? 'Override Picks' : 'Add Picks'}
                  </button>
                  {weekInfo.isTieBreakerWeek && participantPicks.length > 0 && (
                    <button
                      onClick={openMondayNightDialog}
                      disabled={eligibility?.allowed === false}
                      style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.9rem', background: 'transparent', color: textMid, border: `1px solid ${border}`, borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: eligibility?.allowed === false ? 'not-allowed' : 'pointer', opacity: eligibility?.allowed === false ? 0.5 : 1 }}
                    >
                      <Target style={{ width: 13, height: 13 }} />
                      Monday Night Score
                    </button>
                  )}
                </div>
                {participantPicks.length > 0 && (
                  <div>
                    <p style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textDim, textTransform: 'uppercase', marginBottom: '0.5rem' }}>
                      Current Picks
                    </p>
                    <div className="admin-2col-grid" style={{ marginBottom: 0 }}>
                      {participantPicks.map(pick => (
                        <div key={pick.id} style={{ padding: '0.65rem 0.85rem', background: surface, border: `1px solid ${border}`, borderRadius: 6 }}>
                          <p style={{ ...b, fontWeight: 600, fontSize: '0.8rem', color: text }}>{pick.games?.away_team} @ {pick.games?.home_team}</p>
                          <p style={{ ...b, fontSize: '0.72rem', color: textDim, marginTop: '0.2rem' }}>
                            {pick.predicted_winner} · {pick.confidence_points} pts
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Loading picks */}
      {isLoadingPicks && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <RefreshCw style={{ width: 16, height: 16, color: textDim, animation: 'spin 1s linear infinite' }} />
          <p style={{ ...b, fontSize: '0.8rem', color: textDim }}>Loading picks…</p>
        </div>
      )}

      {/* Monday Night Score Dialog */}
      <Dialog open={showMondayNightDialog} onOpenChange={setShowMondayNightDialog}>
        <DialogContent style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, maxWidth: 480 }}>
          <DialogHeader>
            <DialogTitle style={{ ...bc, fontWeight: 800, fontSize: '1rem', color: text, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Monday Night Score
            </DialogTitle>
            <DialogDescription style={{ ...b, fontSize: '0.8rem', color: textDim }}>
              Set the Monday night game score prediction for {allParticipants.find(p => p.id === selectedParticipantForManagement)?.name}.
            </DialogDescription>
          </DialogHeader>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', paddingTop: '0.5rem' }}>
            {(() => {
              const tbGame = weekInfo ? getTieBreakerGame(availableGames as unknown as Game[], weekInfo.week, weekInfo.seasonType) : null;
              const info = tbGame ? { game: tbGame, displayText: `${tbGame.away_team} @ ${tbGame.home_team}` } : null;
              return info ? (
                <div style={{ padding: '0.85rem 1rem', background: surface, border: `1px solid ${border}`, borderRadius: 8 }}>
                  <p style={{ ...bc, fontWeight: 800, fontSize: '0.95rem', color: text }}>{info.displayText}</p>
                  <p style={{ ...b, fontSize: '0.72rem', color: textDim, marginTop: '0.25rem' }}>
                    Kickoff: {new Date(info.game.kickoff_time).toLocaleString()}
                  </p>
                </div>
              ) : null;
            })()}
            <div>
              <Label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Score Prediction</Label>
              <input
                type="number" min="0" step="1" placeholder="e.g., 45"
                value={mondayNightScore}
                onChange={(e) => setMondayNightScore(e.target.value)}
                style={{ background: surface, border: `1px solid ${border}`, color: text, padding: '0.5rem 0.75rem', width: '100%', borderRadius: 6, boxSizing: 'border-box', ...b, fontSize: '0.875rem' }}
              />
            </div>
          </div>
          <DialogFooter style={{ paddingTop: '0.5rem', display: 'flex', gap: '0.6rem', justifyContent: 'flex-end' }}>
            <button onClick={() => setShowMondayNightDialog(false)} style={{ padding: '0.5rem 0.9rem', background: 'transparent', color: textMid, border: `1px solid ${border}`, borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: 'pointer' }}>
              Cancel
            </button>
            <button onClick={submitMondayNightScore} disabled={isSaving} style={{ padding: '0.5rem 0.9rem', background: isSaving ? textDim : green, color: text, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: isSaving ? 'not-allowed' : 'pointer' }}>
              {isSaving ? 'Saving…' : 'Save Score'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
