import { NextRequest, NextResponse } from 'next/server';
import { requireSuperAdmin } from '@/lib/accounts';

const STALE_KEY_DAYS = 30;

// Read-only companion to /api/admin/dev-reset-password — lets the
// Development Tools card (src/app/admin/account/page.tsx) show whether
// DEV_MASTER_KEY is configured and how stale it is, without ever exposing
// the key itself. Same dev-only + super-admin gating as the reset route.
export async function GET(request: NextRequest) {
  if (process.env.NODE_ENV !== 'development') {
    return NextResponse.json({ success: false, error: 'Not available' }, { status: 403 });
  }

  const auth = await requireSuperAdmin(request);
  if (!auth.ok) return auth.response;

  const configured = !!process.env.DEV_MASTER_KEY;
  const rotatedAtRaw = process.env.DEV_MASTER_KEY_ROTATED_AT;
  let ageDays: number | null = null;
  if (rotatedAtRaw) {
    const parsed = new Date(rotatedAtRaw);
    if (!isNaN(parsed.getTime())) {
      ageDays = Math.floor((Date.now() - parsed.getTime()) / (1000 * 60 * 60 * 24));
    }
  }
  const stale = configured && (ageDays === null || ageDays >= STALE_KEY_DAYS);

  return NextResponse.json({ success: true, configured, rotatedAt: rotatedAtRaw ?? null, ageDays, stale });
}
