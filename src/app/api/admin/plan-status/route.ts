import { NextRequest, NextResponse } from 'next/server';
import { getAdminPlan, isTrialEligible } from '@/lib/plan';
import { isPricingVisible, isStripeConfigured } from '@/lib/billing';
import { requireSelfOrSuperAdmin } from '@/lib/accounts';

export async function GET(request: NextRequest) {
  const adminId = request.nextUrl.searchParams.get('adminId');

  const auth = await requireSelfOrSuperAdmin(request, adminId);
  if (!auth.ok) return auth.response;

  try {
    const [planInfo, trialEligible] = await Promise.all([
      getAdminPlan(auth.adminId),
      isTrialEligible(auth.adminId),
    ]);
    return NextResponse.json({
      success: true,
      ...planInfo,
      trialEligible,
      billing: {
        pricingVisible: isPricingVisible(),
        stripeEnabled: isStripeConfigured() && isPricingVisible(),
      },
    });
  } catch {
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
