import { accountDependencies } from '../accounts/store';
import { StructuredLogger } from '../logger';
import { customerLoginEnabled, isOperatorAllowed, type AuthEnv } from './guard';
import { loginDependencies } from './login-deps';
import { OPERATOR_SESSION_VERSION, type SessionIdentity } from './session';

const logger = new StructuredLogger('SYSTEM');

/**
 * Decide quem entra: operador (lista) ou membro de conta de cliente ativa. Toda tentativa faz as MESMAS consultas, na mesma ordem, exista
 * ou não o e-mail; as recusas são iguais para quem está de fora. `email` chega normalizado (minúsculas).
 *
 * A conta é lida ANTES de conferir a senha, de propósito: se a senha for trocada no meio, o cookie sai com a versão anterior e já nasce
 * inválido. Na ordem inversa, quem entrou com a senha antiga levaria a versão nova.
 */
export async function authenticate(email: string, password: string, env: AuthEnv): Promise<SessionIdentity | null> {
  const lookup = customerLoginEnabled(env) ? await lookupMembership(email) : { available: true, membership: null };
  const user = await loginDependencies.verify(email, password, env);
  if (!user || !lookup.available) return null;
  const { membership } = lookup;

  if (isOperatorAllowed(email, env)) {
    // operador não pode ser usuário de conta de cliente (spec §5.1): papel ambíguo não entra com nenhum dos dois
    if (membership?.organizationKind === 'CUSTOMER') {
      logger.error('E-mail é operador e membro de conta de cliente; login recusado', { stage: 'auth', errorCode: 'AMBIGUOUS_ROLE' });
      return null;
    }
    return { userId: user.userId, email, kind: 'A', sessionVersion: OPERATOR_SESSION_VERSION };
  }
  // o e-mail só localiza a linha: o vínculo é com o UUID que o Supabase Auth acabou de confirmar
  if (!membership || membership.userId !== user.userId) return null;
  if (membership.organizationKind !== 'CUSTOMER' || membership.organizationStatus !== 'ACTIVE') return null;
  return { userId: user.userId, email, kind: 'C', sessionVersion: membership.sessionVersion };
}

/** Banco de contas fora do ar: ninguém entra, porque não dá para saber se o e-mail tem papel ambíguo ou conta suspensa. */
async function lookupMembership(email: string) {
  try {
    return { available: true, membership: await accountDependencies.store.findMembershipByEmail(email) };
  } catch (error) {
    logger.error('Consulta de conta falhou no login', { stage: 'auth', errorCode: 'ACCOUNTS_UNAVAILABLE', reason: error instanceof Error ? error.name : 'unknown' });
    return { available: false, membership: null };
  }
}
