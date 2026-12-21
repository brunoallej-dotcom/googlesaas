import { NextResponse } from 'next/server';
import { invalidIdResponse, isUuid, NO_STORE } from '@/lib/api-limits';
import { isErrorResponse } from '@/lib/auth/require-operator';
import { requireTenant } from '@/lib/auth/require-tenant';
import { apiFailure } from '@/lib/errors';
import { gmnRepository } from '@/lib/supabase';

/** GET /api/campaigns/[id]: reabre uma campanha salva com os leads (somente leitura, sem Serper). */
export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> }
): Promise<NextResponse> {
  const access = await requireTenant(request);
  if (isErrorResponse(access)) return access;
  const { id } = await context.params;
  if (!isUuid(id)) return invalidIdResponse();
  try {
    const campaign = await gmnRepository.getCampaignWithLeads(access.scope, id);
    if (!campaign) return NextResponse.json({ error: 'Campanha não localizada.', code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });
    return NextResponse.json(campaign, { status: 200, headers: NO_STORE });
  } catch (error: unknown) {
    return apiFailure(error, { route: 'GET /api/campaigns/[id]' });
  }
}
