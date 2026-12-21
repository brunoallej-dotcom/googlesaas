import { Queue } from 'bullmq';
import type { AuditQueueJob } from '@/types/gmn';
import { getRedisConnection } from '@/lib/redis';
import { StructuredLogger } from '@/lib/logger';

export const GMN_AUDIT_QUEUE_NAME = 'gmn-audit-pipeline';

let auditQueueInstance: Queue<AuditQueueJob> | null = null;

export function getAuditQueue(): Queue<AuditQueueJob> {
  if (auditQueueInstance) return auditQueueInstance;

  auditQueueInstance = new Queue<AuditQueueJob>(GMN_AUDIT_QUEUE_NAME, {
    connection: getRedisConnection(),
    defaultJobOptions: {
      attempts: 1,
      backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: { age: 3600 * 24 * 7, count: 500 },
      removeOnFail: { age: 3600 * 24 * 14 },
    },
  });

  auditQueueInstance.on('error', (error) => {
    new StructuredLogger('MAESTRO').error('Erro de comunicacao na fila Redis', {
      errorMessage: error.message,
    });
  });

  return auditQueueInstance;
}

const REPUBLISH_WINDOW_MS = 10 * 60_000;

/** Identificador de uma retomada: sempre uma nova publicação (o BullMQ ignora um `jobId` que já existe). */
export function resumedJobId(auditId: string): string {
  return `${auditId}-resume-${Date.now()}`;
}

/** Identificador da republicação de quem já está na fila: um por janela de 10 min, para pedidos repetidos não encherem a fila. */
export function republishedJobId(auditId: string, now: number = Date.now()): string {
  return `${auditId}-resume-${Math.floor(now / REPUBLISH_WINDOW_MS)}`;
}

/** O job é mesmo desta auditoria? O `jobId` nasce do `auditId`: divergência é job adulterado. */
export function isJobOfAudit(jobId: string | undefined, auditId: string): boolean {
  return jobId === auditId || (jobId !== undefined && jobId.startsWith(`${auditId}-resume-`) && /^\d+$/.test(jobId.slice(auditId.length + '-resume-'.length)));
}

export async function ensureRedisReady(): Promise<void> {
  const redis = getRedisConnection();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      redis.ping(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Tempo limite de 3s ao conectar Redis')), 3000);
      }),
    ]);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Nao foi possivel conectar ao Redis. Verifique REDIS_URL no .env.local e inicie o servidor Redis antes da auditoria. Detalhes: ${detail}`
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Enqueue through Redis even when REDIS_URL is redis://localhost:6379. */
export async function enqueueGmnAuditJob(
  auditId: string,
  options: { readonly jobId?: string } = {}
): Promise<{ readonly jobId: string; readonly mode: 'BULLMQ_REDIS' }> {
  const logger = new StructuredLogger('MAESTRO', auditId);

  await ensureRedisReady();
  const queue = getAuditQueue();
  const job = await queue.add('audit', { auditId }, {
    jobId: options.jobId ?? auditId,
  });

  logger.info('Job enfileirado no Redis/BullMQ', {
    auditId,
    jobId: job.id,
  });

  return {
    jobId: String(job.id ?? auditId),
    mode: 'BULLMQ_REDIS',
  };
}
