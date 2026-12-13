import { createSessionToken } from '@/lib/session';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
loadEnv({ path: '.env.local' });

// ─────────────────────────────────────────────────────────────
// /api/admin/playoff-teams — super admins only. Playoff teams are shared by
// every pool in a season, and these handlers used to check nothing at all:
// anyone could rewrite or delete them (src/proxy.ts doesn't cover /api).
// Writes are only exercised as rejections, so nothing is ever stored.
// ─────────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_SERVICE_KEY!
);

const SUPER_ADMIN_EMAIL = 'superadmin@test.com';
const COMMISSIONER_EMAIL = 'pooladmin@test.com';
const SEASON = 1999; // no real playoff_teams rows; a stray write would be obvious
let superAdminId: string;
let commissionerId: string;

const cookieFor = (id: string) => ({ Cookie: `sh-session=${createSessionToken(id)}` });
const team = { team_name: 'E2E Should Not Exist', team_abbreviation: 'E2E', conference: 'AFC', seed: 1 };

test.beforeAll(async () => {
  const { data: superAdmin, error: superAdminError } = await supabase.from('admins').select('id').eq('email', SUPER_ADMIN_EMAIL).single();
  if (superAdminError || !superAdmin) throw new Error(`Could not find seeded super admin: ${superAdminError?.message}`);
  superAdminId = superAdmin.id;

  const { data: commissioner, error: commissionerError } = await supabase.from('commissioners').select('id').eq('email', COMMISSIONER_EMAIL).single();
  if (commissionerError || !commissioner) throw new Error(`Could not find seeded commissioner: ${commissionerError?.message}`);
  commissionerId = commissioner.id;
});

test.describe('/api/admin/playoff-teams authorization', () => {
  test('rejects callers with no session', async ({ request }) => {
    expect((await request.get(`/api/admin/playoff-teams?season=${SEASON}`)).status()).toBe(401);
    expect((await request.post('/api/admin/playoff-teams', { data: { season: SEASON, teams: [team] } })).status()).toBe(401);
    expect((await request.delete('/api/admin/playoff-teams?id=00000000-0000-0000-0000-000000000000')).status()).toBe(401);
  });

  test('rejects commissioners (not super admins)', async ({ request }) => {
    const headers = cookieFor(commissionerId);
    expect((await request.get(`/api/admin/playoff-teams?season=${SEASON}`, { headers })).status()).toBe(403);
    expect((await request.post('/api/admin/playoff-teams', { headers, data: { season: SEASON, teams: [team] } })).status()).toBe(403);
    expect((await request.delete('/api/admin/playoff-teams?id=00000000-0000-0000-0000-000000000000', { headers })).status()).toBe(403);

    const { data: stray } = await supabase.from('playoff_teams').select('id').eq('season', SEASON);
    expect(stray).toEqual([]);
  });

  test('lets a super admin read a season', async ({ request }) => {
    const res = await request.get(`/api/admin/playoff-teams?season=${SEASON}`, { headers: cookieFor(superAdminId) });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ success: true, teams: [] });
  });

  test('a super admin still gets input validation', async ({ request }) => {
    const res = await request.post('/api/admin/playoff-teams', {
      headers: cookieFor(superAdminId),
      data: { season: SEASON, teams: [{ ...team, seed: 9 }] },
    });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toMatch(/seed must be between 1 and 7/i);
  });
});
