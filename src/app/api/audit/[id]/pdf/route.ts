import { NextResponse } from 'next/server';
import { invalidIdResponse, isUuid, NO_STORE } from '@/lib/api-limits';
import { isErrorResponse } from '@/lib/auth/require-operator';
import { requireTenant } from '@/lib/auth/require-tenant';
import { apiFailure } from '@/lib/errors';
import { getSupabaseAdmin, gmnRepository } from '@/lib/supabase';
import { regeneratePdfFromDatabase } from '@/lib/pdf/regenerate';
import { resolvePdfWithFallbacks } from '@/lib/pdf/download-chain';
import { privateBucketName } from '@/lib/pdf/private-store';
import type { DiagrammerOutput } from '@/types/gmn';

/**
 * GET /api/audit/[id]/pdf
 * ÚNICO caminho de download dos PDFs novos (sessão válida e auditoria da própria conta).
 */
export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> }
): Promise<NextResponse> {
  const access = await requireTenant(request);
  if (isErrorResponse(access)) return access;
  const { id } = await context.params;
  if (!isUuid(id)) return invalidIdResponse();
  try {
    const notFound = (error: string): NextResponse => NextResponse.json({ error, code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });
    // Auditoria de outra conta não existe para esta: nada é procurado em disco nem no bucket.
    const state = await gmnRepository.getAuditState(access.scope, id);
    if (!state) return notFound('Auditoria não localizada.');
    const diagrammer = state.diagrammer as DiagrammerOutput | undefined;
    const result = await resolvePdfWithFallbacks(id, diagrammer, {
      scope: access.scope,
      includeLegacy: access.isInternal,
      supabase: getSupabaseAdmin(),
      bucket: privateBucketName(),
      regenerate: (auditId) => regeneratePdfFromDatabase(access.scope, auditId),
    });
    if (result.status === 404) return notFound(result.error);
    return new NextResponse(result.body, { status: 200, headers: { ...result.headers, 'X-GMN-PDF-Source': result.source } });
  } catch (error: unknown) {
    return apiFailure(error, { route: 'GET /api/audit/[id]/pdf', auditId: id });
  }
}
