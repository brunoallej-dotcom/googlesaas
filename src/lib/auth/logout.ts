import { accountDependencies } from '../accounts/store';
import { StructuredLogger } from '../logger';
import { sessionSecretFrom, type AuthEnv } from './guard';
import { readCookie, SESSION_COOKIE, verifySessionToken } from './session';

const logger = new StructuredLogger('SYSTEM');

/** `NOT_APPLICABLE`: operador (a revogação dele é sair da lista) ou nenhuma sessão válida no cookie. */
export type ServerSessions = 'REVOKED' | 'NOT_APPLICABLE' | 'UNAVAILABLE';

/**
 * Sair encerra as sessões do usuário de conta no servidor, e não só o cookie deste navegador. Vale também com o login de contas DESLIGADO:
 * senão uma cópia do cookie voltaria a funcionar quando ele fosse religado. Um cookie já revogado não derruba as sessões novas.
 *
 * Nunca lança: o cookie é limpo de qualquer jeito, e `UNAVAILABLE` avisa que uma cópia dele ainda pode valer até expirar.
 */
export async function revokeCustomerSession(request: Request, env: AuthEnv = process.env): Promise<ServerSessions> {
  const session = await verifySessionToken(readCookie(request.headers.get('cookie'), SESSION_COOKIE), sessionSecretFrom(env));
  if (session?.k !== 'C') return 'NOT_APPLICABLE';
  try {
    const membership = await accountDependencies.store.findMembershipByUser(session.u);
    if (membership && membership.userId !== session.u) return 'UNAVAILABLE';
    if (membership?.sessionVersion === session.sv) await accountDependencies.store.revokeSessions(membership);
    return 'REVOKED'; // inclui quem já não é membro e a versão que já tinha mudado: o cookie não vale mais
  } catch (error) {
    logger.error('Revogação no logout falhou', { stage: 'auth', errorCode: 'ACCOUNTS_UNAVAILABLE', reason: error instanceof Error ? error.name : 'unknown' });
    return 'UNAVAILABLE';
  }
}
