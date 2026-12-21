import { accountDependencies } from '../accounts/store';
import { StructuredLogger } from '../logger';
import { sessionSecretFrom, type AuthEnv } from './guard';
import { readCookie, SESSION_COOKIE, verifySessionToken } from './session';

const logger = new StructuredLogger('SYSTEM');

/**
 * Sair encerra as sessões do usuário de conta no servidor, e não só o cookie deste navegador. Vale também com o login de contas DESLIGADO:
 * senão uma cópia do cookie voltaria a funcionar quando ele fosse religado. Um cookie já revogado não derruba as sessões novas.
 *
 * Devolve `false` só quando havia o que revogar e o banco falhou. Nunca lança: o cookie é limpo de qualquer jeito.
 */
export async function revokeCustomerSession(request: Request, env: AuthEnv = process.env): Promise<boolean> {
  const session = await verifySessionToken(readCookie(request.headers.get('cookie'), SESSION_COOKIE), sessionSecretFrom(env));
  if (session?.k !== 'C') return true;
  try {
    const membership = await accountDependencies.store.findMembershipByUser(session.u);
    if (membership?.userId === session.u && membership.sessionVersion === session.sv) await accountDependencies.store.revokeSessions(membership);
    return true;
  } catch (error) {
    logger.error('Revogação no logout falhou', { stage: 'auth', errorCode: 'ACCOUNTS_UNAVAILABLE', reason: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
}
