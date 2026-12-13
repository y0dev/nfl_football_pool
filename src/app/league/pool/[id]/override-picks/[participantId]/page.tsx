'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, ShieldOff, RefreshCw, Zap, AlertTriangle, Check, X, FileClock } from 'lucide-react';
import { useAuth, AuthProvider } from '@/lib/auth';
import { AdminGuard } from '@/components/auth/admin-guard';
import { AppNav } from '@/components/layout/AppNav';
import { Footer } from '@/components/layout/Footer';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';
import { loadPool } from '@/actions/loadPools';
import { loadCurrentWeek } from '@/actions/loadCurrentWeek';
import { PERIOD_WEEKS, SEASON_TYPE_OPTIONS, debugError, isTieBreakerWeek } from '@/lib/utils';
import { getTieBreakerGame } from '@/lib/monday-night-utils';
import type { Game } from '@/types/game';
import { normalizeGameStatus } from '@/types/game';
import type { OverrideEligibility } from '@/lib/season-status';

// Design tokens (matches app-wide dark theme / override-picks-panel.tsx)
const bg      = 'oklch(13% 0.025 255)';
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

interface PoolRecord {
  id: string;
  name: string;
  created_by: string;
  season: number;
  season_scope?: number[];
  huddle_id?: string | null;
}

interface ParticipantRecord {
  id: string;
  name: string;
  email: string | null;
}

interface GameRow {
  id: string;
  home_team: string;
  away_team: string;
  week: number;
  season: number;
  season_type: number;
  kickoff_time: string;
  status: string;
  winner?: string | null;
  home_score?: number | null;
  away_score?: number | null;
}

interface ExistingPick {
  id: string;
  participant_id: string;
  game_id: string;
  predicted_winner: string;
  confidence_points: number;
}

interface PickForm {
  winner: string | null;
  points: number | null;
}

interface DraftPick {
  game_id: string;
  predicted_winner: string;
  confidence_points: number;
}

interface ParticipantDraft {
  participant_id: string;
  picks: DraftPick[];
  monday_night_score: number | null;
  updated_at: string;
}

function isGameStarted(game: GameRow, now: Date): boolean {
  return new Date(game.kickoff_time) <= now || normalizeGameStatus(game.status) !== 'scheduled';
}

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes !== 1 ? 's' : ''} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours !== 1 ? 's' : ''} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days !== 1 ? 's' : ''} ago`;
}

function OverridePicksPageContent() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const poolId = params.id as string;
  const participantId = params.participantId as string;
  const { user, signOut, verifyAdminStatus } = useAuth();
  const { toast } = useToast();

  const [isLoading, setIsLoading] = useState(true);
  const [pool, setPool] = useState<PoolRecord | null>(null);
  const [authorized, setAuthorized] = useState(false);
  const [isSuperAdminViewer, setIsSuperAdminViewer] = useState(false);
  const [participant, setParticipant] = useState<ParticipantRecord | null>(null);

  const seasonTypes = useMemo(() => {
    const scope = pool?.season_scope && pool.season_scope.length > 0 ? pool.season_scope : [1, 2, 3];
    const allowed = SEASON_TYPE_OPTIONS.filter(t => scope.includes(t.value));
    return allowed.length > 0 ? allowed : SEASON_TYPE_OPTIONS.filter(t => t.value === 2);
  }, [pool?.season_scope]);

  const [selectedWeek, setSelectedWeek] = useState<number | null>(null);
  const [selectedSeasonType, setSelectedSeasonType] = useState<number | null>(null);
  const weeks = useMemo(() => {
    const type = seasonTypes.find(t => t.value === selectedSeasonType) ?? seasonTypes[0];
    const count = type?.weeks ?? 18;
    return Array.from({ length: count }, (_, i) => i + 1);
  }, [selectedSeasonType, seasonTypes]);

  const [games, setGames] = useState<GameRow[]>([]);
  const [isLoadingGames, setIsLoadingGames] = useState(false);
  const [eligibility, setEligibility] = useState<OverrideEligibility | null>(null);
  const [form, setForm] = useState<Record<string, PickForm>>({});
  const [initialPickGameIds, setInitialPickGameIds] = useState<Set<string>>(new Set());
  const [reduceConfidence, setReduceConfidence] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [now, setNow] = useState<Date>(new Date());
  const [draft, setDraft] = useState<ParticipantDraft | null>(null);
  // Monday-night (tie-breaker) score — only asked for in tie-breaker weeks.
  // savedMondayNightScore is what's on file, so a re-save can keep it.
  const [mondayNightScore, setMondayNightScore] = useState('');
  const [savedMondayNightScore, setSavedMondayNightScore] = useState<number | null>(null);

  // ── Auth + pool + participant load ──
  useEffect(() => {
    const init = async () => {
      if (!user?.email || !poolId || !participantId) return;
      try {
        const [poolData, isSuperAdmin] = await Promise.all([
          loadPool(poolId),
          verifyAdminStatus(true),
        ]);
        setIsSuperAdminViewer(isSuperAdmin);
        if (!poolData) { setPool(null); return; }
        setPool(poolData as PoolRecord);
        setAuthorized(isSuperAdmin || poolData.created_by === user.email);

        const partRes = await fetch(`/api/admin/pool-participants?poolId=${poolId}`);
        const partData = await partRes.json();
        if (partRes.ok && partData.success) {
          const found = (partData.participants ?? []).find((p: ParticipantRecord) => p.id === participantId) ?? null;
          setParticipant(found);
        }

        const weekParam = searchParams.get('week');
        const seasonTypeParam = searchParams.get('seasonType');
        if (weekParam && seasonTypeParam) {
          setSelectedWeek(parseInt(weekParam, 10));
          setSelectedSeasonType(parseInt(seasonTypeParam, 10));
        } else {
          const current = await loadCurrentWeek();
          setSelectedWeek(current.week_number);
          setSelectedSeasonType(current.season_type ?? 2);
        }
      } catch (error) {
        debugError('Failed to load override-picks page:', error);
      } finally {
        setIsLoading(false);
      }
    };
    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolId, participantId, user?.email]);

  const loadData = useCallback(async (week: number, seasonType: number) => {
    if (!pool) return;
    setIsLoadingGames(true);
    try {
      const [dataRes, eligRes] = await Promise.all([
        fetch(`/api/admin/override-picks/data?poolId=${poolId}&week=${week}&season=${pool.season}&seasonType=${seasonType}`, {
          headers: { 'x-admin-email': user?.email ?? '' },
        }),
        fetch(`/api/admin/override-eligibility?poolId=${poolId}&week=${week}&seasonType=${seasonType}`),
      ]);
      const data = await dataRes.json();
      const elig = await eligRes.json();
      setEligibility(elig.success ? { allowed: elig.allowed, reason: elig.reason } : { allowed: true });

      if (!dataRes.ok || !data.success) throw new Error(data.error || 'Failed to load games');
      const loadedGames: GameRow[] = (data.games ?? []).slice().sort(
        (a: GameRow, b: GameRow) => new Date(a.kickoff_time).getTime() - new Date(b.kickoff_time).getTime()
      );
      setGames(loadedGames);

      const participantPicks: ExistingPick[] = (data.picks ?? []).filter((p: ExistingPick) => p.participant_id === participantId);
      const nextForm: Record<string, PickForm> = {};
      const nextInitial = new Set<string>();
      for (const g of loadedGames) {
        const existing = participantPicks.find(p => p.game_id === g.id);
        if (existing) {
          nextForm[g.id] = { winner: existing.predicted_winner, points: existing.confidence_points };
          nextInitial.add(g.id);
        } else {
          nextForm[g.id] = { winner: null, points: null };
        }
      }
      setForm(nextForm);
      setInitialPickGameIds(nextInitial);
      setNow(new Date());

      const participantDraft: ParticipantDraft | undefined = (data.drafts ?? []).find(
        (d: ParticipantDraft) => d.participant_id === participantId
      );
      setDraft(participantDraft ?? null);

      const existingTieBreaker = (data.tieBreakers ?? []).find(
        (t: { participant_id: string; answer: number }) => t.participant_id === participantId
      );
      const savedAnswer = existingTieBreaker?.answer ?? null;
      setSavedMondayNightScore(savedAnswer);
      setMondayNightScore(savedAnswer != null ? String(savedAnswer) : '');

      // Default the reason for the common case this page exists for —
      // never overwrites a reason the admin already typed, and only ever
      // applies when the participant has nothing in for this week at all.
      if (nextInitial.size === 0) {
        setOverrideReason(prev => prev.trim() ? prev : 'Participant missed the pick deadline — picks made on their behalf.');
      }
    } catch (error) {
      debugError('Failed to load override-picks data:', error);
      toast({ title: 'Error', description: 'Failed to load games and picks for this week.', variant: 'destructive' });
    } finally {
      setIsLoadingGames(false);
    }
  }, [poolId, pool, participantId, user?.email, toast]);

  useEffect(() => {
    if (selectedWeek != null && selectedSeasonType != null && pool) {
      loadData(selectedWeek, selectedSeasonType);
      router.replace(`/league/pool/${poolId}/override-picks/${participantId}?week=${selectedWeek}&seasonType=${selectedSeasonType}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWeek, selectedSeasonType, pool]);

  const totalGames = games.length;
  const needsTieBreaker = selectedWeek != null && selectedSeasonType != null && isTieBreakerWeek(selectedWeek, selectedSeasonType);
  const tieBreakerGame = needsTieBreaker && selectedWeek != null && selectedSeasonType != null
    ? getTieBreakerGame(games as unknown as Game[], selectedWeek, selectedSeasonType)
    : null;
  const startedGames = useMemo(
    () => games.filter(g => isGameStarted(g, now)),
    [games, now]
  );
  // A started game the participant never got a pick in for (they missed the
  // whole week's deadline) can only be worth 0 once "reduce confidence" is
  // on — it never competes for a real 1..N slot. A started game that
  // already had a pick recorded (however it got there) keeps whatever
  // point value it was given; it's not forced to 0.
  const zeroForcedGameIds = useMemo(() => {
    if (!reduceConfidence) return new Set<string>();
    return new Set(startedGames.filter(g => !initialPickGameIds.has(g.id)).map(g => g.id));
  }, [reduceConfidence, startedGames, initialPickGameIds]);
  const maxConfidence = reduceConfidence
    ? Math.max(1, totalGames - zeroForcedGameIds.size)
    : totalGames;

  // Force zero-forced games to 0 once they have a winner selected, and clear
  // any selection that's no longer valid — either a stray 0 on a game that
  // isn't (or is no longer) zero-forced, or a real value that exceeds the
  // reduced ceiling.
  useEffect(() => {
    setForm(prev => {
      let changed = false;
      const next = { ...prev };
      for (const g of games) {
        const v = next[g.id];
        if (!v) continue;
        if (zeroForcedGameIds.has(g.id)) {
          if (v.winner && v.points !== 0) {
            next[g.id] = { ...v, points: 0 };
            changed = true;
          }
        } else if (v.points === 0 || (v.points != null && v.points > maxConfidence)) {
          next[g.id] = { ...v, points: null };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [zeroForcedGameIds, maxConfidence, games]);

  const usedPoints = useMemo(() => {
    const s = new Set<number>();
    for (const v of Object.values(form)) {
      if (v.points != null && v.points !== 0) s.add(v.points);
    }
    return s;
  }, [form]);

  const setWinner = (gameId: string, winner: string | null) => {
    setForm(prev => ({ ...prev, [gameId]: { winner, points: winner ? prev[gameId]?.points ?? null : null } }));
  };
  const setPoints = (gameId: string, points: number | null) => {
    setForm(prev => ({ ...prev, [gameId]: { ...prev[gameId], points } }));
  };

  // Every game the participant has no winner picked for yet — not just
  // started ones. This is a "make picks for someone who isn't going to"
  // convenience, so it fills the whole week in one click; it never
  // overwrites a winner already set (auto-picked, admin-picked, or
  // carried over from a real submission).
  const gamesNeedingAutoPick = useMemo(
    () => games.filter(g => !form[g.id]?.winner),
    [games, form]
  );

  const handleAutoPick = () => {
    if (gamesNeedingAutoPick.length === 0) {
      toast({ title: 'Nothing to auto-pick', description: 'Every game already has a pick.' });
      return;
    }
    setForm(prev => {
      const next = { ...prev };

      // Random winner for every blank game — this is a "just fill something
      // in" convenience, not a prediction, so it never peeks at the actual
      // score/winner of an already-decided game.
      const randomWinner = (g: GameRow) => (Math.random() < 0.5 ? g.home_team : g.away_team);

      const zeroForced = gamesNeedingAutoPick.filter(g => zeroForcedGameIds.has(g.id));
      const ranked = gamesNeedingAutoPick.filter(g => !zeroForcedGameIds.has(g.id));

      for (const g of zeroForced) {
        next[g.id] = { winner: randomWinner(g), points: 0 };
      }

      // Random confidence points from whatever's left in 1..maxConfidence
      // (not already used elsewhere in the form) — shuffled so picks don't
      // just stack up in ascending order.
      const used = new Set(Object.values(next).map(v => v.points).filter((p): p is number => p != null && p !== 0));
      const availablePoints = Array.from({ length: maxConfidence }, (_, i) => i + 1).filter(p => !used.has(p));
      for (let i = availablePoints.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [availablePoints[i], availablePoints[j]] = [availablePoints[j], availablePoints[i]];
      }
      ranked.forEach((g, i) => {
        next[g.id] = { winner: randomWinner(g), points: availablePoints[i] ?? null };
      });

      return next;
    });
    toast({
      title: 'Auto-picked',
      description: reduceConfidence
        ? `Filled in ${gamesNeedingAutoPick.length} game${gamesNeedingAutoPick.length !== 1 ? 's' : ''} with random winners and random points — already-started games with no pick got 0. Review before saving.`
        : `Filled in ${gamesNeedingAutoPick.length} game${gamesNeedingAutoPick.length !== 1 ? 's' : ''} with random winners and random confidence points. Review before saving.`,
    });
  };

  // Populates the form from what the participant actually had selected
  // before they went idle for 2 minutes without submitting (auto-saved by
  // src/lib/pick-storage.ts via POST /api/picks/draft). Overwrites whatever
  // is currently in the form for games the draft covers — that's the point
  // of "load" — so the admin should review before saving.
  const handleLoadDraft = () => {
    if (!draft || draft.picks.length === 0) return;
    setForm(prev => {
      const next = { ...prev };
      for (const p of draft.picks) {
        if (!games.some(g => g.id === p.game_id)) continue; // stale draft from a since-changed game list
        next[p.game_id] = { winner: p.predicted_winner, points: p.confidence_points };
      }
      return next;
    });
    if (draft.monday_night_score != null && !mondayNightScore.trim()) {
      setMondayNightScore(String(draft.monday_night_score));
    }
    setOverrideReason(prev => prev.trim() ? prev : "Loaded from the participant's auto-saved draft.");
    toast({ title: 'Draft loaded', description: `Filled in ${draft.picks.length} pick${draft.picks.length !== 1 ? 's' : ''} from the participant's draft. Review before saving.` });
  };

  const handleSubmit = async () => {
    if (!overrideReason.trim()) {
      toast({ title: 'Error', description: 'A reason for this override is required.', variant: 'destructive' });
      return;
    }
    const weekPicks = games
      .filter(g => form[g.id]?.winner && form[g.id]?.points != null)
      .map(g => ({ gameId: g.id, predictedWinner: form[g.id].winner as string, confidencePoints: form[g.id].points as number }));
    const clearGameIds = games
      .filter(g => initialPickGameIds.has(g.id) && !form[g.id]?.winner)
      .map(g => g.id);

    const missingPoints = games.filter(g => form[g.id]?.winner && form[g.id]?.points == null);
    if (missingPoints.length > 0) {
      toast({ title: 'Error', description: 'Every game with a winner selected also needs confidence points.', variant: 'destructive' });
      return;
    }
    // 0 means "missed this game" (only reachable via the reduce-confidence
    // checkbox) — multiple games can legitimately share it; only the real
    // 1..N ranked values need to be unique.
    const pointValues = weekPicks.map(p => p.confidencePoints).filter(p => p !== 0);
    if (new Set(pointValues).size !== pointValues.length) {
      toast({ title: 'Error', description: 'Confidence points must be unique.', variant: 'destructive' });
      return;
    }
    // Same rule as the participant pick screen: a tie-breaker week needs a
    // Monday-night score, or this participant has no tie-breaker if tied.
    const trimmedScore = mondayNightScore.trim();
    let tieBreakerScore: number | undefined;
    if (needsTieBreaker && weekPicks.length > 0) {
      const parsed = Number(trimmedScore);
      if (!trimmedScore || !Number.isInteger(parsed) || parsed < 0) {
        toast({ title: 'Monday night score needed', description: 'This is a tie-breaker week. Enter a Monday night total score (a whole number) before saving.', variant: 'destructive' });
        return;
      }
      if (parsed !== savedMondayNightScore) tieBreakerScore = parsed;
    }
    if (weekPicks.length === 0 && clearGameIds.length === 0 && tieBreakerScore === undefined) {
      toast({ title: 'Nothing to save', description: 'No picks were changed.' });
      return;
    }

    setIsSaving(true);
    try {
      const res = await fetch('/api/admin/override-picks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolId, participantId,
          week: selectedWeek, seasonType: selectedSeasonType,
          overrideMode: 'week',
          overrideReason: overrideReason.trim(),
          weekPicks, clearGameIds, reduceConfidence,
          ...(tieBreakerScore !== undefined ? { mondayNightScore: tieBreakerScore } : {}),
        }),
      });
      const result = await res.json();
      if (!result.success) {
        toast({ title: 'Error', description: result.error, variant: 'destructive' });
        return;
      }
      toast({ title: 'Success', description: result.message });
      setOverrideReason('');
      if (selectedWeek != null && selectedSeasonType != null) await loadData(selectedWeek, selectedSeasonType);
    } catch {
      toast({ title: 'Error', description: 'Failed to save picks.', variant: 'destructive' });
    } finally {
      setIsSaving(false);
    }
  };

  const backTarget = `/league/pool/${poolId}`;

  if (isLoading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: bg }}>
        <div className="animate-spin rounded-full h-16 w-16" style={{ borderWidth: '3px', borderStyle: 'solid', borderColor: border, borderTopColor: green }} />
      </div>
    );
  }

  if (!pool || !authorized || !participant) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: bg, padding: '2rem' }}>
        <div style={{ textAlign: 'center' }}>
          <ShieldOff style={{ width: 32, height: 32, color: textDim, margin: '0 auto 0.75rem' }} />
          <p style={{ ...bc, fontWeight: 700, fontSize: '1rem', color: textMid, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            {!pool ? 'Pool not found' : !authorized ? "You don't have access to this pool" : 'Participant not found'}
          </p>
          <button
            onClick={() => router.push(backTarget)}
            style={{ marginTop: '1rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', padding: '0.5rem 1rem', background: green, color: text, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: 'pointer' }}
          >
            <ArrowLeft style={{ width: 12, height: 12 }} /> Back to Pool
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ background: bg, minHeight: '100vh' }}>
      <AppNav
        isAuthenticated
        isSuperAdmin={isSuperAdminViewer}
        onSignOut={async () => { try { await signOut(); router.push('/login'); } catch { /* ignore */ } }}
        poolId={poolId}
        extraSections={[{ label: pool.name, links: [{ label: 'Back to Pool', href: backTarget }] }]}
      />

      <section style={{ background: bg, padding: '2.5rem 0 3rem' }}>
        <div className="lp-inner" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

          <button
            onClick={() => router.push(backTarget)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', background: 'transparent', border: 'none', color: textMid, cursor: 'pointer', ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.06em', textTransform: 'uppercase', width: 'fit-content' }}
          >
            <ArrowLeft style={{ width: 13, height: 13 }} /> Back to {pool.name}
          </button>

          <div>
            <p style={{ ...bc, fontWeight: 900, fontSize: '1.4rem', color: text, textTransform: 'uppercase', letterSpacing: '0.03em' }}>
              Override Picks — {participant.name}
            </p>
            <p style={{ ...b, fontSize: '0.85rem', color: textDim, marginTop: '0.2rem' }}>
              {participant.email || 'No email on file'}
            </p>
          </div>

          {/* Week / Season Type selectors */}
          <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '1.5rem' }}>
            <div className="admin-3col-grid" style={{ marginBottom: 0 }}>
              <div>
                <label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Week</label>
                <Select value={selectedWeek?.toString() ?? ''} onValueChange={(v) => setSelectedWeek(parseInt(v, 10))}>
                  <SelectTrigger style={{ background: surface, border: `1px solid ${border}`, color: text, ...b }}>
                    <SelectValue placeholder="Select a week" />
                  </SelectTrigger>
                  <SelectContent>
                    {weeks.map((week) => {
                      const isTieBreaker = PERIOD_WEEKS.includes(week as typeof PERIOD_WEEKS[number]);
                      return (
                        <SelectItem key={week} value={week.toString()}>
                          Week {week}{isTieBreaker ? ' (Tie-breaker)' : ''}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Season Type</label>
                <Select value={selectedSeasonType?.toString() ?? ''} onValueChange={(v) => { setSelectedSeasonType(parseInt(v, 10)); setSelectedWeek(1); }}>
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

          {eligibility?.allowed === false && (
            <div style={{ background: card, border: `1px solid oklch(50% 0.18 60 / 0.4)`, borderLeft: `3px solid ${amber}`, borderRadius: 10, padding: '1rem 1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <AlertTriangle style={{ width: 16, height: 16, color: amber, flexShrink: 0 }} />
              <p style={{ ...b, fontSize: '0.85rem', color: text }}>{eligibility.reason}</p>
            </div>
          )}

          {draft && draft.picks.length > 0 && (
            <div style={{ background: 'oklch(24% 0.05 155)', border: `1px solid oklch(40% 0.1 155)`, borderLeft: `3px solid ${greenHi}`, borderRadius: 10, padding: '1rem 1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              <FileClock style={{ width: 16, height: 16, color: greenHi, flexShrink: 0 }} />
              <div style={{ flex: '1 1 auto', minWidth: 200 }}>
                <p style={{ ...bc, fontWeight: 700, fontSize: '0.78rem', color: text, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Draft available — {draft.picks.length} pick{draft.picks.length !== 1 ? 's' : ''}
                </p>
                <p style={{ ...b, fontSize: '0.78rem', color: textMid, marginTop: '0.15rem' }}>
                  Auto-saved {formatRelativeTime(draft.updated_at)} after they stopped making changes without submitting.
                </p>
              </div>
              <button
                onClick={handleLoadDraft}
                disabled={eligibility?.allowed === false}
                style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.9rem', background: greenHi, color: bg, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: eligibility?.allowed === false ? 'not-allowed' : 'pointer', flexShrink: 0 }}
              >
                Load Draft
              </button>
            </div>
          )}

          {/* Auto-pick + reduce confidence controls */}
          <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <p style={{ ...bc, fontWeight: 800, fontSize: '0.88rem', color: text, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Missed-deadline tools
                </p>
                <p style={{ ...b, fontSize: '0.78rem', color: textDim, marginTop: '0.2rem' }}>
                  {startedGames.length} of {totalGames} game{totalGames !== 1 ? 's' : ''} already started this week.
                </p>
              </div>
              <button
                onClick={handleAutoPick}
                disabled={eligibility?.allowed === false || gamesNeedingAutoPick.length === 0}
                style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.9rem', background: (eligibility?.allowed === false || gamesNeedingAutoPick.length === 0) ? textDim : greenHi, color: bg, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.75rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: (eligibility?.allowed === false || gamesNeedingAutoPick.length === 0) ? 'not-allowed' : 'pointer' }}
              >
                <Zap style={{ width: 13, height: 13 }} />
                Auto-pick remaining games
              </button>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={reduceConfidence}
                onChange={(e) => setReduceConfidence(e.target.checked)}
                style={{ width: 16, height: 16, accentColor: green, cursor: 'pointer' }}
              />
              <span style={{ ...b, fontSize: '0.82rem', color: text }}>
                Reduce available confidence points for missed games
              </span>
            </label>
            <p style={{ ...b, fontSize: '0.75rem', color: textDim, paddingLeft: '1.6rem' }}>
              {reduceConfidence
                ? `Started games with no existing pick can only be worth 0 points. Remaining games use 1–${maxConfidence} (${totalGames} games − ${zeroForcedGameIds.size} forced to 0).`
                : `Full range is available (1–${totalGames}), same as picking before any games started.`}
            </p>
          </div>

          {/* Loading */}
          {isLoadingGames && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <RefreshCw style={{ width: 16, height: 16, color: textDim, animation: 'spin 1s linear infinite' }} />
              <p style={{ ...b, fontSize: '0.8rem', color: textDim }}>Loading games…</p>
            </div>
          )}

          {/* Games list */}
          {!isLoadingGames && games.length === 0 && (
            <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '2rem', textAlign: 'center' }}>
              <p style={{ ...b, fontSize: '0.85rem', color: textDim }}>No games found for this week.</p>
            </div>
          )}

          {!isLoadingGames && games.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {games.map((g) => {
                const started = isGameStarted(g, now);
                const entry = form[g.id] ?? { winner: null, points: null };
                const zeroForced = zeroForcedGameIds.has(g.id);
                const pointOptions = zeroForced
                  ? [0]
                  : Array.from({ length: maxConfidence }, (_, i) => i + 1).filter(p => !usedPoints.has(p) || entry.points === p);
                return (
                  <div key={g.id} style={{ background: card, border: `1px solid ${border}`, borderLeft: started ? `3px solid ${amber}` : `3px solid ${border}`, borderRadius: 10, padding: '1.1rem 1.25rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '1rem' }}>
                    <div style={{ minWidth: 200, flex: '1 1 200px' }}>
                      <p style={{ ...bc, fontWeight: 800, fontSize: '0.95rem', color: text }}>{g.away_team} @ {g.home_team}</p>
                      <p style={{ ...b, fontSize: '0.72rem', color: textDim, marginTop: '0.2rem' }}>
                        {new Date(g.kickoff_time).toLocaleString()} {started && <span style={{ color: amber }}>· Started</span>} {zeroForced && <span style={{ color: amber }}>· Locked to 0 pts</span>}
                      </p>
                    </div>

                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      {[g.away_team, g.home_team].map(team => (
                        <button
                          key={team}
                          onClick={() => setWinner(g.id, entry.winner === team ? null : team)}
                          disabled={eligibility?.allowed === false}
                          style={{
                            padding: '0.4rem 0.75rem', borderRadius: 6, cursor: eligibility?.allowed === false ? 'not-allowed' : 'pointer',
                            border: `1px solid ${entry.winner === team ? greenHi : border}`,
                            background: entry.winner === team ? 'oklch(59% 0.15 155 / 0.15)' : surface,
                            color: entry.winner === team ? greenHi : textMid,
                            ...bc, fontWeight: 700, fontSize: '0.75rem',
                          }}
                        >
                          {entry.winner === team && <Check style={{ width: 11, height: 11, display: 'inline', marginRight: '0.25rem', verticalAlign: -1 }} />}
                          {team}
                        </button>
                      ))}
                    </div>

                    <div style={{ width: 150 }}>
                      <Select
                        value={entry.points != null ? entry.points.toString() : ''}
                        onValueChange={(v) => setPoints(g.id, parseInt(v, 10))}
                        disabled={!entry.winner || eligibility?.allowed === false}
                      >
                        <SelectTrigger style={{ background: surface, border: `1px solid ${border}`, color: text, ...b, fontSize: '0.8rem' }}>
                          <SelectValue placeholder="Points" />
                        </SelectTrigger>
                        <SelectContent>
                          {pointOptions.map(p => (
                            <SelectItem key={p} value={p.toString()}>{p === 0 ? '0 pts (missed)' : `${p} pt${p !== 1 ? 's' : ''}`}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    {entry.winner && (
                      <button
                        onClick={() => setWinner(g.id, null)}
                        title="Clear this pick"
                        style={{ background: 'transparent', border: 'none', color: textDim, cursor: 'pointer', padding: '0.25rem' }}
                      >
                        <X style={{ width: 15, height: 15 }} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Reason + submit */}
          {games.length > 0 && (
            <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 10, padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {needsTieBreaker && (
                <div>
                  <Label htmlFor="override-mnf-score" style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>
                    Monday Night Score <span style={{ color: amber }}>(required: tie-breaker week)</span>
                  </Label>
                  <p style={{ ...b, fontSize: '0.75rem', color: textDim, marginBottom: '0.5rem' }}>
                    {tieBreakerGame
                      ? `Total points scored in ${tieBreakerGame.away_team} @ ${tieBreakerGame.home_team}.`
                      : 'Total points scored in the Monday night game.'}
                    {savedMondayNightScore != null ? ` On file: ${savedMondayNightScore}.` : ' None on file yet.'}
                  </p>
                  <Input
                    id="override-mnf-score"
                    type="number" min={0} step={1} inputMode="numeric" placeholder="e.g., 45"
                    value={mondayNightScore}
                    onChange={(e) => setMondayNightScore(e.target.value)}
                    disabled={eligibility?.allowed === false}
                    style={{ background: surface, border: `1px solid ${savedMondayNightScore == null && !mondayNightScore.trim() ? amber : border}`, color: text, ...b, fontSize: '0.875rem', maxWidth: 200 }}
                  />
                </div>
              )}
              <div>
                <Label style={{ ...bc, fontWeight: 700, fontSize: '0.72rem', letterSpacing: '0.07em', color: textMid, textTransform: 'uppercase', display: 'block', marginBottom: '0.4rem' }}>Reason for Override</Label>
                <Input
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  placeholder="e.g., Participant missed the deadline, picking on their behalf"
                  style={{ background: surface, border: `1px solid ${border}`, color: text, ...b, fontSize: '0.875rem' }}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  onClick={handleSubmit}
                  disabled={isSaving || eligibility?.allowed === false}
                  style={{ padding: '0.6rem 1.1rem', background: (isSaving || eligibility?.allowed === false) ? textDim : green, color: text, border: 'none', borderRadius: 6, ...bc, fontWeight: 700, fontSize: '0.78rem', letterSpacing: '0.07em', textTransform: 'uppercase', cursor: (isSaving || eligibility?.allowed === false) ? 'not-allowed' : 'pointer' }}
                >
                  {isSaving ? 'Saving…' : 'Save Picks'}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      <Footer pageName={`${pool.name} — Override Picks`} />
    </div>
  );
}

export default function OverridePicksPage() {
  return (
    <AuthProvider>
      <AdminGuard>
        <OverridePicksPageContent />
      </AdminGuard>
    </AuthProvider>
  );
}
