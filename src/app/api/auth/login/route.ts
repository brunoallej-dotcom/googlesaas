import { NextResponse } from 'next/server';
import { z } from 'zod';
import { crossOriginViolation, resolveClientAddress, parseOperatorAllowlist, sessionSecretFrom, shouldUseSecureCookie } from '@/lib/auth/guard';
import { authenticate } from '@/lib/auth/login';
import { buildSessionCookie, createSessionToken } from '@/lib/auth/session';
import { StructuredLogger } from '@/lib/logger';
import { SlidingWindowLimiter } from '@/lib/rate-limit';

const Schema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256),
});

// 5 tentativas por e-mail+origem, 20 por origem e 15 por e-mail (qualquer origem), a cada 15 minutos. O limite por e-mail vale para
// QUALQUER e-mail: se valesse só para os cadastrados, o 429 revelaria quem tem acesso. Os mapas têm tamanho máximo (rate-limit.ts).
const perAccount = new SlidingWindowLimiter(5, 15 * 60_000);
const perAddress = new SlidingWindowLimiter(20, 15 * 60_000);
const perEmail = new SlidingWindowLimiter(15, 15 * 60_000);
// IP privado/`local` (ex.: NAT do ingress do Swarm): não identifica um cliente; usa um balde GLOBAL maior (limita o uso do Supabase).
const perSharedAddress = new SlidingWindowLimiter(100, 15 * 60_000);
const logger = new StructuredLogger('SYSTEM');

const INVALID = (): NextResponse =>
  NextResponse.json({ error: 'E-mail ou senha inválidos.', code: 'INVALID_CREDENTIALS' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request): Promise<NextResponse> {
  if (crossOriginViolation(request)) {
    return NextResponse.json({ error: 'Origem da requisição não permitida.', code: 'CROSS_ORIGIN' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  const env = process.env;
  if (!sessionSecretFrom(env) || parseOperatorAllowlist(env).length === 0) {
    return NextResponse.json(
      { error: 'Acesso fechado: a autenticação não está configurada.', code: 'AUTH_NOT_CONFIGURED' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const parsed = Schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return INVALID();
  const { email, password } = parsed.data;

  const client = resolveClientAddress(request.headers);
  const address = client.address;
  // Para no primeiro limite atingido: uma origem já bloqueada não pode continuar gastando o limite do e-mail de outra pessoa.
  const limits = [
    () => (client.shared ? perSharedAddress.consume('shared') : perAddress.consume(address)),
    () => perAccount.consume(`${address}|${email}`),
    () => perEmail.consume(email),
  ];
  for (const consume of limits) {
    const { allowed, retryAfterSeconds } = consume();
    if (allowed) continue;
    return NextResponse.json(
      { error: 'Muitas tentativas. Aguarde antes de tentar novamente.', code: 'RATE_LIMITED' },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds), 'Cache-Control': 'no-store' } }
    );
  }

  const identity = await authenticate(email, password, env);
  if (!identity) {
    logger.warn('Tentativa de login recusada', { stage: 'auth', status: 'DENIED' });
    return INVALID();
  }

  perAccount.reset(`${address}|${email}`);
  const token = await createSessionToken(identity, sessionSecretFrom(env));
  const secure = shouldUseSecureCookie(request, env);
  logger.info('Login aceito', { stage: 'auth', status: 'OK', kind: identity.kind });
  const response = NextResponse.json({ ok: true }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  response.headers.append('Set-Cookie', buildSessionCookie(token, secure));
  return response;
}
