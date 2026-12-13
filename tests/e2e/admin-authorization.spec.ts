import { createSessionToken } from '@/lib/session';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
loadEnv({ path: '.env.local' });

// ─────────────────────────────────────────────────────────────
// Super-admin management routes (/api/admin/reset-password,
// /api/admin/reset-admin-password, /api/admin/delete-admin, and the
// /api/super-admin/* siblings) previously had NO server-side authorization
// at all — any caller, logged in or not, could list every account
// (including password hashes), reset any commissioner's OR super admin's
// password, or delete any commissioner. Chained together (list admins to
// get a super admin's id, then reset-admin-password with that id) this was
// a full unauthenticated platform takeover, not just an IDOR.
//
// A first fix layered an x-admin-email header check on top — but the header
// is set by the client from its own React state, so any request carrying a
// known admin's email (leaked, guessed, or just typed into devtools) was
// treated as that admin with zero credentials. That's what these tests
// actually asserted before this pass.
//
// The real fix: every route below now resolves the caller from the httpOnly
// sh-session cookie (set server-side at login), never from a client-supplied
// header. These tests assert both that the header alone grants nothing, and
// that a real session behaves correctly.
// ─────────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_SERVICE_KEY!
);

const SUPER_ADMIN_EMAIL = 'superadmin@test.com';
const COMMISSIONER_EMAIL = 'pooladmin@test.com';

let superAdminId: string;
let commissionerId: string;

test.beforeAll(async () => {
  const { data: superAdmin, error: superAdminError } = await supabase
    .from('admins')
    .select('id')
    .eq('email', SUPER_ADMIN_EMAIL)
    .single();
  if (superAdminError || !superAdmin) throw new Error(`Could not find seeded super admin: ${superAdminError?.message}`);
  superAdminId = superAdmin.id;

  const { data: commissioner, error: commissionerError } = await supabase
    .from('commissioners')
    .select('id')
    .eq('email', COMMISSIONER_EMAIL)
    .single();
  if (commissionerError || !commissioner) throw new Error(`Could not find seeded commissioner: ${commissionerError?.message}`);
  commissionerId = commissioner.id;
});

function sessionCookieFor(id: string) {
  return { Cookie: `sh-session=${createSessionToken(id)}` };
}

const UNAUTHENTICATED_CASES: { name: string; method: 'GET' | 'POST' | 'DELETE'; url: string; data?: object }[] = [
  { name: 'GET /api/super-admin/admins', method: 'GET', url: '/api/super-admin/admins' },
  { name: 'POST /api/admin/reset-password', method: 'POST', url: '/api/admin/reset-password', data: { adminId: '00000000-0000-0000-0000-000000000000', newPassword: 'irrelevant123' } },
  { name: 'POST /api/admin/reset-admin-password', method: 'POST', url: '/api/admin/reset-admin-password', data: { adminId: '00000000-0000-0000-0000-000000000000', newPassword: 'irrelevant123' } },
  { name: 'DELETE /api/admin/delete-admin', method: 'DELETE', url: '/api/admin/delete-admin', data: { adminId: '00000000-0000-0000-0000-000000000000' } },
  { name: 'POST /api/super-admin/toggle-status', method: 'POST', url: '/api/super-admin/toggle-status', data: { adminId: '00000000-0000-0000-0000-000000000000', isActive: true } },
  { name: 'DELETE /api/super-admin/delete-admin', method: 'DELETE', url: '/api/super-admin/delete-admin', data: { adminId: '00000000-0000-0000-0000-000000000000' } },
  { name: 'POST /api/super-admin/reset-password', method: 'POST', url: '/api/super-admin/reset-password', data: { adminId: '00000000-0000-0000-0000-000000000000', newPassword: 'irrelevant123' } },
];

async function callCase(request: import('@playwright/test').APIRequestContext, c: typeof UNAUTHENTICATED_CASES[number], headers?: Record<string, string>) {
  return c.method === 'GET'
    ? request.get(c.url, { headers })
    : c.method === 'POST'
    ? request.post(c.url, { data: c.data, headers })
    : request.delete(c.url, { data: c.data, headers });
}

test.describe('Super-admin management routes reject requests with no real session', () => {
  for (const c of UNAUTHENTICATED_CASES) {
    test(`${c.name} → 401 with nothing at all`, async ({ request }) => {
      const res = await callCase(request, c);
      expect(res.status()).toBe(401);
    });

    test(`${c.name} → 401 even with a spoofed x-admin-email header and no session cookie`, async ({ request }) => {
      // This is the exact vulnerability this suite exists to catch: the
      // header alone must never be sufficient, no matter whose email it
      // names, because it's fully attacker-controlled.
      const res = await callCase(request, c, { 'x-admin-email': SUPER_ADMIN_EMAIL });
      expect(res.status()).toBe(401);
    });

    test(`${c.name} → 403 for a real session that is not a super admin`, async ({ request }) => {
      const res = await callCase(request, c, sessionCookieFor(commissionerId));
      expect(res.status()).toBe(403);
    });
  }
});

test.describe('GET /api/super-admin/admins — authorized response shape', () => {
  test('a real super admin gets the list without password hashes', async ({ request }) => {
    const res = await request.get('/api/super-admin/admins', { headers: sessionCookieFor(superAdminId) });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.admins)).toBe(true);
    expect(body.admins.length).toBeGreaterThan(0);
    for (const admin of body.admins) {
      expect(admin).not.toHaveProperty('password_hash');
    }
  });
});

test.describe('POST /api/admin/reset-password — still works end-to-end for a real super admin', () => {
  test('resets a throwaway commissioner\'s password', async ({ request }) => {
    const { data: throwaway, error } = await supabase
      .from('commissioners')
      .insert({
        email: `e2e-reset-pw-${Date.now()}@sundayhuddle.test`,
        password_hash: '$2b$12$fakehashfortest00000000000000000000000000000000000000',
        full_name: 'E2E Reset Password Target',
        is_active: true,
      })
      .select('id')
      .single();
    if (error || !throwaway) throw new Error(`seed failed: ${error?.message}`);

    try {
      const res = await request.post('/api/admin/reset-password', {
        headers: sessionCookieFor(superAdminId),
        data: { adminId: throwaway.id, newPassword: 'a-brand-new-password-1' },
      });
      expect(res.status()).toBe(200);

      const { data: row } = await supabase.from('commissioners').select('password_hash').eq('id', throwaway.id).single();
      expect(row?.password_hash).not.toBe('$2b$12$fakehashfortest00000000000000000000000000000000000000');
    } finally {
      await supabase.from('commissioners').delete().eq('id', throwaway.id);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// The rest of /api/admin. src/proxy.ts doesn't cover /api, and these routes
// checked nothing: anyone could close a season, delete a pool, rewrite
// playoff games or picks, or list every participant's email. Every write
// below is only ever sent as a rejection, so nothing is changed.
// ─────────────────────────────────────────────────────────────

// A real public pool that pooladmin@test.com does not own.
const OTHER_POOL_ID = '3ebf3aa8-6fda-41ba-8ab2-d93f5b7a7b5d';
const NO_ONE = '00000000-0000-0000-0000-000000000000';

type Case = { name: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; data?: object };

async function send(request: import('@playwright/test').APIRequestContext, c: Case, headers?: Record<string, string>) {
  const options = { data: c.data, headers };
  switch (c.method) {
    case 'GET': return request.get(c.url, { headers });
    case 'POST': return request.post(c.url, options);
    case 'PUT': return request.put(c.url, options);
    case 'DELETE': return request.delete(c.url, options);
  }
}

// Super admins only: global game data, season-wide jobs, unused tools.
const SUPER_ADMIN_ONLY: Case[] = [
  { name: 'POST close-season (whole season)', method: 'POST', url: '/api/admin/close-season', data: { season: 1999 } },
  { name: 'POST winners/period (every pool)', method: 'POST', url: '/api/admin/winners/period', data: { season: 1999 } },
  { name: 'GET playoff-games', method: 'GET', url: '/api/admin/playoff-games?season=1999' },
  { name: 'POST playoff-games', method: 'POST', url: '/api/admin/playoff-games', data: { season: 1999, games: [] } },
  { name: 'DELETE playoff-games', method: 'DELETE', url: `/api/admin/playoff-games?id=${NO_ONE}` },
  { name: 'POST playoff-games/fetch-espn-ids', method: 'POST', url: '/api/admin/playoff-games/fetch-espn-ids', data: { season: 1999, week: 1 } },
  { name: 'POST games/lock-week', method: 'POST', url: '/api/admin/games/lock-week', data: { season: 1999, week: 1, locked: true } },
  { name: 'POST calculate-tie-breakers', method: 'POST', url: '/api/admin/calculate-tie-breakers', data: { week: 4, season: 1999 } },
  { name: 'POST period-winner', method: 'POST', url: '/api/admin/period-winner', data: { poolId: OTHER_POOL_ID, season: 1999, periodName: 'Q1', winnerName: 'x', periodPoints: 1 } },
  { name: 'GET team-records', method: 'GET', url: '/api/admin/team-records?season=1999' },
  { name: 'GET week-status', method: 'GET', url: '/api/admin/week-status?season=1999&week=1&season_type=2' },
  { name: 'GET weekly-stats', method: 'GET', url: `/api/admin/weekly-stats?poolId=${OTHER_POOL_ID}&season=1999` },
];

// The pool's own commissioner (or a super admin) only.
const POOL_ADMIN_ONLY: Case[] = [
  { name: 'POST close-season (one pool)', method: 'POST', url: '/api/admin/close-season', data: { poolId: OTHER_POOL_ID } },
  { name: 'GET pools/[id]', method: 'GET', url: `/api/admin/pools/${OTHER_POOL_ID}` },
  { name: 'PUT pools/[id]', method: 'PUT', url: `/api/admin/pools/${OTHER_POOL_ID}`, data: { name: 'E2E Should Not Change', season: 2025 } },
  { name: 'DELETE pools/[id]', method: 'DELETE', url: `/api/admin/pools/${OTHER_POOL_ID}` },
  { name: 'POST export/period-data', method: 'POST', url: '/api/admin/export/period-data', data: { poolId: OTHER_POOL_ID, periodName: 'Q1', season: 2025 } },
  { name: 'GET playoff/participants-status', method: 'GET', url: `/api/admin/playoff/participants-status?poolId=${OTHER_POOL_ID}&season=2025` },
  { name: 'PUT playoffs/confidence-points', method: 'PUT', url: '/api/admin/playoffs/confidence-points', data: { poolId: OTHER_POOL_ID, participantId: NO_ONE, season: 2025, confidence_points: [{ team_name: 'x', confidence_points: 1 }] } },
  { name: 'DELETE playoffs/confidence-points', method: 'DELETE', url: `/api/admin/playoffs/confidence-points?poolId=${OTHER_POOL_ID}&participantId=${NO_ONE}&season=2025` },
  { name: 'DELETE playoffs/picks', method: 'DELETE', url: `/api/admin/playoffs/picks?poolId=${OTHER_POOL_ID}&participantId=${NO_ONE}&round=1&season=2025` },
  { name: 'POST winners/period (one pool)', method: 'POST', url: '/api/admin/winners/period', data: { season: 2025, poolId: OTHER_POOL_ID } },
  { name: 'GET reminders/participants (one pool)', method: 'GET', url: `/api/admin/reminders/participants?poolId=${OTHER_POOL_ID}&week=1&seasonType=2` },
];

// The account itself (or a super admin) only.
const SELF_ONLY: Case[] = [
  { name: 'GET plan-status', method: 'GET', url: `/api/admin/plan-status?adminId=${NO_ONE}` },
  { name: 'GET purchases', method: 'GET', url: `/api/admin/purchases?adminId=${NO_ONE}` },
  { name: 'GET subscription-summary', method: 'GET', url: `/api/admin/subscription-summary?adminId=${NO_ONE}` },
  { name: 'POST start-trial', method: 'POST', url: '/api/admin/start-trial', data: { adminId: NO_ONE } },
  { name: 'POST delete-account', method: 'POST', url: '/api/admin/delete-account', data: { adminId: NO_ONE, password: 'irrelevant123' } },
];

// Any signed-in admin or commissioner.
const SIGNED_IN_ONLY: Case[] = [
  { name: 'GET games/lock-week', method: 'GET', url: '/api/admin/games/lock-week?season=1999' },
  { name: 'GET games/stats', method: 'GET', url: '/api/admin/games/stats?season=1999' },
  { name: 'GET season-games', method: 'GET', url: '/api/admin/season-games?season=1999' },
  { name: 'GET season-games/current', method: 'GET', url: '/api/admin/season-games/current' },
  { name: 'GET reminders/participants (all pools)', method: 'GET', url: '/api/admin/reminders/participants?poolId=all&isSuperAdmin=true' },
];

test.describe('Every other /api/admin route rejects callers with no real session', () => {
  for (const c of [...SUPER_ADMIN_ONLY, ...POOL_ADMIN_ONLY, ...SELF_ONLY, ...SIGNED_IN_ONLY]) {
    test(`${c.name} → 401 with no session, even with a spoofed x-admin-email header`, async ({ request }) => {
      expect((await send(request, c))?.status()).toBe(401);
      expect((await send(request, c, { 'x-admin-email': SUPER_ADMIN_EMAIL }))?.status()).toBe(401);
    });
  }
});

test.describe('Commissioners are kept to their own pools and account', () => {
  for (const c of [...SUPER_ADMIN_ONLY, ...POOL_ADMIN_ONLY, ...SELF_ONLY]) {
    test(`${c.name} → 403 for a commissioner`, async ({ request }) => {
      expect((await send(request, c, sessionCookieFor(commissionerId)))?.status()).toBe(403);
    });
  }

  test('the pool they tried to change is untouched', async () => {
    const { data: pool } = await supabase.from('pools').select('id, name').eq('id', OTHER_POOL_ID).single();
    expect(pool?.name).not.toBe('E2E Should Not Change');
  });

  test('reminders/participants for "all" pools returns only their own pools, not everyone\'s', async ({ request }) => {
    const res = await request.get('/api/admin/reminders/participants?poolId=all&week=1&seasonType=2&isSuperAdmin=true', { headers: sessionCookieFor(commissionerId) });
    expect(res.status()).toBe(200);
    // pooladmin@test.com owns no pools, so a forged isSuperAdmin=true must not widen this.
    expect((await res.json()).participants).toEqual([]);
  });
});

test.describe('Allowed callers still get through', () => {
  test('a super admin can read another commissioner\'s plan status', async ({ request }) => {
    const res = await request.get(`/api/admin/plan-status?adminId=${commissionerId}`, { headers: sessionCookieFor(superAdminId) });
    expect(res.status()).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  test('a commissioner can read their own plan status', async ({ request }) => {
    const res = await request.get(`/api/admin/plan-status?adminId=${commissionerId}`, { headers: sessionCookieFor(commissionerId) });
    expect(res.status()).toBe(200);
  });

  test('a super admin can read any pool', async ({ request }) => {
    const res = await request.get(`/api/admin/pools/${OTHER_POOL_ID}`, { headers: sessionCookieFor(superAdminId) });
    expect(res.status()).toBe(200);
    expect((await res.json()).pool.id).toBe(OTHER_POOL_ID);
  });

  // Leaderboard, Season Review and the pool pages read these with no
  // session; a public pool must stay readable.
  for (const url of [
    `/api/admin/winners/weekly?poolId=${OTHER_POOL_ID}&season=2025`,
    `/api/admin/winners/season?poolId=${OTHER_POOL_ID}&season=2025`,
    `/api/admin/winners/period?poolId=${OTHER_POOL_ID}&season=2025`,
    `/api/admin/week-winner?poolId=${OTHER_POOL_ID}&week=5&seasonType=2&season=2025`,
  ]) {
    test(`public pool stays readable with no session: ${url.split('?')[0]}`, async ({ request }) => {
      expect((await request.get(url)).status()).toBe(200);
    });
  }
});
