import { createSessionToken } from '@/lib/session';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
loadEnv({ path: '.env.local' });

// ─────────────────────────────────────────────────────────────
// Subscription visibility endpoints backing the dashboard's Subscription
// Summary card, the Account page's Subscription section, and the Purchases
// page (see src/lib/subscription.ts). A non-existent admin should resolve to
// safe free-plan defaults rather than error, matching /api/admin/plan-status.
// ─────────────────────────────────────────────────────────────

const NON_EXISTENT_ADMIN_ID = '00000000-0000-0000-0000-000000000000';

// Both routes answer only for the signed-in account itself or a super admin.
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_SERVICE_KEY!);
let superAdmin: { Cookie: string };
let commissioner: { Cookie: string };

test.beforeAll(async () => {
  const { data: admin } = await supabase.from('admins').select('id').eq('email', 'superadmin@test.com').single();
  const { data: c } = await supabase.from('commissioners').select('id').eq('email', 'pooladmin@test.com').single();
  if (!admin || !c) throw new Error('Seeded super admin / commissioner not found');
  superAdmin = { Cookie: `sh-session=${createSessionToken(admin.id)}` };
  commissioner = { Cookie: `sh-session=${createSessionToken(c.id)}` };
});

for (const route of ['subscription-summary', 'purchases']) {
  test(`GET /api/admin/${route} rejects no session, and another commissioner's id`, async ({ request }) => {
    expect((await request.get(`/api/admin/${route}?adminId=${NON_EXISTENT_ADMIN_ID}`)).status()).toBe(401);
    expect((await request.get(`/api/admin/${route}?adminId=${NON_EXISTENT_ADMIN_ID}`, { headers: commissioner })).status()).toBe(403);
  });
}

test.describe('GET /api/admin/subscription-summary', () => {
  test('requires adminId', async ({ request }) => {
    const res = await request.get('/api/admin/subscription-summary', { headers: superAdmin });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  test('resolves a non-existent admin to free-plan defaults, not an error', async ({ request }) => {
    const res = await request.get(`/api/admin/subscription-summary?adminId=${NON_EXISTENT_ADMIN_ID}`, { headers: superAdmin });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.plan).toBe('free');
    expect(body.huddlesUsed).toBe(0);
    expect(body.participantsTotal).toBe(0);
    expect(body.addonPools).toBe(0);
    expect(typeof body.poolLimit).toBe('number');
    expect(typeof body.billing.stripeEnabled).toBe('boolean');
  });
});

test.describe('GET /api/admin/purchases', () => {
  test('requires adminId', async ({ request }) => {
    const res = await request.get('/api/admin/purchases', { headers: superAdmin });
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  });

  test('returns an empty list for an admin with no purchases (also covers a missing payments table)', async ({ request }) => {
    const res = await request.get(`/api/admin/purchases?adminId=${NON_EXISTENT_ADMIN_ID}`, { headers: superAdmin });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.purchases)).toBe(true);
    expect(body.purchases.length).toBe(0);
  });
});
