import { NextResponse } from 'next/server';
import type { TenantScope } from './accounts/tenant-scope';
import { SlidingWindowLimiter } from './rate-limit';

/** Limites por conta para as rotas que gastam créditos (configuráveis por ambiente). */
function intFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const prospectLimiter = new SlidingWindowLimiter(intFromEnv('GMN_RATE_PROSPECT_PER_HOUR', 20), 60 * 60_000);
const enqueueLimiter = new SlidingWindowLimiter(intFromEnv('GMN_RATE_ENQUEUE_PER_HOUR', 30), 60 * 60_000);

export function limitProspect(scope: TenantScope): NextResponse | null {
  return toResponse(prospectLimiter.consume(scope.organizationId));
}

export function limitEnqueue(scope: TenantScope): NextResponse | null {
  return toResponse(enqueueLimiter.consume(scope.organizationId));
}

/** Toda resposta com dado de conta (inclusive as recusas) fica fora de qualquer cache. */
export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

function toResponse(result: { allowed: boolean; retryAfterSeconds: number }): NextResponse | null {
  if (result.allowed) return null;
  return NextResponse.json(
    { error: 'Limite de operações atingido. Aguarde antes de tentar novamente.', code: 'RATE_LIMITED' },
    { status: 429, headers: { 'Retry-After': String(result.retryAfterSeconds), ...NO_STORE } }
  );
}

export { isUuid } from './uuid';

export function invalidIdResponse(): NextResponse {
  return NextResponse.json({ error: 'Identificador de auditoria inválido.', code: 'INVALID_ID' }, { status: 400, headers: NO_STORE });
}
