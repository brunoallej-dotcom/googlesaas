import { NextResponse } from 'next/server';
import { NO_STORE } from '@/lib/api-limits';
import { isErrorResponse } from '@/lib/auth/require-operator';
import { requireTenant } from '@/lib/auth/require-tenant';
import { apiFailure } from '@/lib/errors';
import { gmnRepository } from '@/lib/supabase';

/** GET /api/campaigns: campanhas salvas da conta (somente leitura, sem Serper). */
export async function GET(request: Request): Promise<NextResponse> {
  const access = await requireTenant(request);
  if (isErrorResponse(access)) return access;
  try {
    const campaigns = await gmnRepository.listRecentCampaigns(access.scope, 20);
    return NextResponse.json({ campaigns }, { status: 200, headers: NO_STORE });
  } catch (error: unknown) {
    return apiFailure(error, { route: 'GET /api/campaigns' });
  }
}
