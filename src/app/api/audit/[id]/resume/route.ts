import { NextResponse } from 'next/server';
import { limitEnqueue, invalidIdResponse, isUuid, NO_STORE } from '@/lib/api-limits';
import { enqueueLockKey } from '@/lib/audit-coordinator';
import { deriveAuditPhase, hasReusableBattlefield, staleMinutesFromEnv } from '@/lib/audit-liveness';
import { isErrorResponse } from '@/lib/auth/require-operator';
import { requireTenant } from '@/lib/auth/require-tenant';
import { apiFailure } from '@/lib/errors';
import { gmnRepository } from '@/lib/supabase';
import { getCoordinationStore, readWorkerSignal } from '@/lib/worker-signal';
import { ensureRedisReady, enqueueGmnAuditJob, republishedJobId } from '@/queues/audit-queue';

const nothingToResume = (): NextResponse =>
  NextResponse.json(
    {
      error: 'Não há dados gravados para retomar. Uma nova coleta consome 49 consultas pagas e precisa ser confirmada na tela de leads.',
      code: 'NOTHING_TO_RESUME',
    },
    { status: 409, headers: NO_STORE }
  );

/**
 * POST /api/audit/[id]/resume
 * Retoma uma auditoria FALHA ou INTERROMPIDA reaproveitando o que já foi gravado (Reputação,
 * Vitrine e os 49 pontos do Battlefield): essas etapas NÃO são consultadas de novo. Ação explícita
 * do usuário; nunca acontece sozinha.
 */
export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> }
): Promise<NextResponse> {
  const access = await requireTenant(request);
  if (isErrorResponse(access)) return access;
  const { id } = await context.params;
  if (!isUuid(id)) return invalidIdResponse();

  try {
    const state = await gmnRepository.getAuditState(access.scope, id);
    if (!state) return NextResponse.json({ error: 'Auditoria não localizada.', code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });

    if (!hasReusableBattlefield(state)) return nothingToResume();
    await ensureRedisReady();
    const coordination = getCoordinationStore();
    const signal = await readWorkerSignal(coordination);
    const phase = deriveAuditPhase({
      status: String(state.status),
      updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null,
      workerAlive: signal.workerAlive,
      staleMinutes: staleMinutesFromEnv(),
    });
    if (!phase.resumable) {
      return NextResponse.json(
        { error: 'Esta auditoria não pode ser retomada agora (concluída ou ainda em andamento).', code: 'NOT_RESUMABLE', phase: phase.phase },
        { status: 409, headers: NO_STORE }
      );
    }
    const limited = limitEnqueue(access.scope);
    if (limited) return limited;

    const input = await gmnRepository.getAuditRunInput(access.scope, id);
    if (!input) {
      return NextResponse.json({ error: 'Dados originais da auditoria indisponíveis.', code: 'PAYLOAD_UNAVAILABLE' }, { status: 409, headers: NO_STORE });
    }

    if (!hasReusableBattlefield(state, input.lead.placeId)) return nothingToResume();

    const lockKey = enqueueLockKey(access.scope, input.lead.placeId, input.targetKeyword);
    if (!(await coordination.setIfAbsent(lockKey, access.scope.userId, 120))) {
      return NextResponse.json({ error: 'Já existe uma solicitação em andamento para esta auditoria.', code: 'ALREADY_RUNNING' }, { status: 409, headers: NO_STORE });
    }
    try {
      // Compare-and-set sobre o que foi lido acima: se alguém retomou, executou ou concluiu nesse meio tempo, nada é enfileirado.
      if (!(await gmnRepository.requeueAuditForResume(access.scope, id, { status: String(state.status), updatedAt: String(state.updatedAt) }))) {
        return NextResponse.json({ error: 'A auditoria mudou de estado; atualize a tela.', code: 'STATE_CHANGED' }, { status: 409, headers: NO_STORE });
      }
      try {
        await enqueueGmnAuditJob(id, { jobId: republishedJobId(id) });
      } catch (queueError: unknown) {
        await gmnRepository.markAuditFailed(access.scope, id, queueError instanceof Error ? queueError.message : String(queueError));
        return apiFailure(queueError, { route: 'POST /api/audit/[id]/resume', auditId: id });
      }
    } finally {
      await coordination.del(lockKey).catch(() => undefined);
    }

    return NextResponse.json(
      {
        auditId: id,
        status: 'QUEUED',
        workerAlive: signal.workerAlive,
        reusesPersistedResults: true,
        note: 'Reputação, Vitrine e Campo de Batalha já gravados serão reaproveitados; não há novas consultas pagas para eles.',
      },
      { status: 202, headers: NO_STORE }
    );
  } catch (error: unknown) {
    return apiFailure(error, { route: 'POST /api/audit/[id]/resume', auditId: id });
  }
}
