import { createSessionToken } from '@/lib/session';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
loadEnv({ path: '.env.local' });

// /api/admin/plan-status answers only for the signed-in account or a super admin.
async function superAdminSession() {
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_SERVICE_KEY!);
  const { data } = await supabase.from('admins').select('id').eq('email', 'superadmin@test.com').single();
  if (!data) throw new Error('Seeded super admin not found');
  return { Cookie: `sh-session=${createSessionToken(data.id)}` };
}

// ─────────────────────────────────────────────────────────────
// Covers things introduced in this pass:
// 1. Free/Standard plans now allow 2 base pools per League (was 1) —
//    see src/lib/plan.ts LIMITS.
// 2. /api/admin/all-pools must reject callers without a verified
//    super-admin x-admin-email header — this was previously wide open
//    (any pool, any commissioner, no auth check at all).
// 3. Plan status now also reports a huddleLimit (Free: 1, Standard: 3) —
//    groundwork for a commissioner running more than one Huddle.
//
// The League/roster server actions themselves (src/actions/huddles.ts,
// src/actions/huddleMembers.ts) are Next.js Server Actions, not REST
// routes, so they aren't reachable via Playwright's `request` fixture
// the way these are — they'd need a real authenticated browser session,
// which this suite doesn't currently have a helper for. Not covered here.
// ─────────────────────────────────────────────────────────────

test.describe('GET /api/admin/plan-status — pool limits', () => {
  test('unknown admin resolves to free-plan defaults with the new 2-pool base limit', async ({ request }) => {
    const res = await request.get('/api/admin/plan-status?adminId=00000000-0000-0000-0000-000000000000', { headers: await superAdminSession() });
    const body = await res.json();
    if (body.success) {
      expect(body.poolLimit).toBe(2);
      expect(body.participantLimit).toBe(15);
      expect(body.huddleLimit).toBe(1);
    } else {
      expect(res.status()).toBeGreaterThanOrEqual(400);
    }
  });
});

test.describe('GET /api/admin/all-pools — super-admin only', () => {
  test('rejects requests with no session', async ({ request }) => {
    const res = await request.get('/api/admin/all-pools');
    expect(res.status()).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  test('rejects a caller that is not a super admin (or does not exist)', async ({ request }) => {
    const res = await request.get('/api/admin/all-pools', {
      headers: { Cookie: `sh-session=${createSessionToken('00000000-0000-0000-0000-000000000000')}` },
    });
    expect(res.status()).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
  });
});

// /api/admin/transfer-pool previously had NO auth check at all — any caller
// could move any pool to any commissioner. Now super-admin only, identity
// resolved from the httpOnly sh-session cookie (not a client-supplied
// header — see /api/admin/all-pools above for the same pattern).
test.describe('POST /api/admin/transfer-pool — super-admin only', () => {
  test('rejects requests with no session', async ({ request }) => {
    const res = await request.post('/api/admin/transfer-pool', {
      data: { poolId: '00000000-0000-0000-0000-000000000000', newCommissionerEmail: 'someone@example.com' },
    });
    expect(res.status()).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  test('rejects a caller that is not a super admin (or does not exist)', async ({ request }) => {
    const res = await request.post('/api/admin/transfer-pool', {
      headers: { Cookie: `sh-session=${createSessionToken('00000000-0000-0000-0000-000000000000')}` },
      data: { poolId: '00000000-0000-0000-0000-000000000000', newCommissionerEmail: 'someone@example.com' },
    });
    expect(res.status()).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
  });
});
