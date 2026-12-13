import { NextRequest, NextResponse } from 'next/server';
import { getPurchaseHistory } from '@/lib/subscription';
import { requireSelfOrSuperAdmin } from '@/lib/accounts';

export async function GET(request: NextRequest) {
  const adminId = request.nextUrl.searchParams.get('adminId');

  const auth = await requireSelfOrSuperAdmin(request, adminId);
  if (!auth.ok) return auth.response;

  const purchases = await getPurchaseHistory(auth.adminId);
  return NextResponse.json({ success: true, purchases });
}
