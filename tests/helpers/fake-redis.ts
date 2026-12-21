import { Queue } from 'bullmq';
import IORedis from 'ioredis';

/* Redis e fila em memória. Nenhum socket é aberto: `connect` vira um não faça nada ANTES de qualquer conexão existir. */
export interface QueuedJob { readonly name: string; readonly data: unknown; readonly jobId: string | undefined }

export function installFakeRedis(): { readonly keys: Map<string, string>; readonly jobs: QueuedJob[] } {
  const keys = new Map<string, string>();
  const jobs: QueuedJob[] = [];
  process.env.REDIS_URL = 'redis://127.0.0.1:1'; // porta morta: se o `connect` falso falhar, nada responde
  Object.assign(IORedis.prototype, {
    connect: async () => undefined,
    ping: async () => 'PONG',
    get: async (key: string) => keys.get(key) ?? null,
    set: async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes('NX') && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    del: async (key: string) => Number(keys.delete(key)),
  });
  Object.assign(Queue.prototype, {
    add: async (name: string, data: unknown, options?: { jobId?: string }) => {
      // como no BullMQ: um `jobId` que já existe não entra de novo
      if (!options?.jobId || !jobs.some(({ jobId }) => jobId === options.jobId)) jobs.push({ name, data, jobId: options?.jobId });
      return { id: options?.jobId };
    },
  });
  return { keys, jobs };
}
