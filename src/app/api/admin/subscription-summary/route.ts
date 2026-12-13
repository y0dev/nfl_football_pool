import { NextRequest, NextResponse } from 'next/server';
import { getSubscriptionSummary } from '@/lib/subscription';
import { isPricingVisible, isStripeConfigured } from '@/lib/billing';
import { requireSelfOrSuperAdmin } from '@/lib/accounts';

// Everything the dashboard's Subscription Summary card, the Account page's
// Subscription section, and the Additional Pools widget need — one call so
// those surfaces can't show different numbers for the same account.
export async function GET(request: NextRequest) {
  const adminId = request.nextUrl.searchParams.get('adminId');

  const auth = await requireSelfOrSuperAdmin(request, adminId);
  if (!auth.ok) return auth.response;

  try {
    const summary = await getSubscriptionSummary(auth.adminId);
    return NextResponse.json({
      success: true,
      ...summary,
      billing: {
        pricingVisible: isPricingVisible(),
        stripeEnabled: isStripeConfigured() && isPricingVisible(),
      },
    });
  } catch {
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
