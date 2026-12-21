import type { AccountStore, Membership } from '../../src/lib/accounts/store';
import { createSessionToken, SESSION_COOKIE } from '../../src/lib/auth/session';

/** Duas contas fictícias (A e B), a conta interna e um operador. Nenhum dado real, nenhuma rede. */
export const SESSION_SECRET = 'segredo-de-sessao-de-teste-0123456789abcdef';
export const OPERATOR_EMAIL = 'operador@interno.test';
export const INTERNAL_ORG = '10000000-0000-4000-8000-000000000001';
export const ORG_A = '10000000-0000-4000-8000-00000000000a';
export const ORG_B = '10000000-0000-4000-8000-00000000000b';
export const USER_A = '20000000-0000-4000-8000-00000000000a';
export const USER_B = '20000000-0000-4000-8000-00000000000b';
export const EMAILS: Readonly<Record<string, string>> = { [USER_A]: 'ana@conta-a.test', [USER_B]: 'bia@conta-b.test' };

export const SAAS_ENV = {
  NODE_ENV: 'production',
  SUPABASE_SERVICE_ROLE_KEY: 'chave-de-servico-de-teste-0123456789',
  GMN_SESSION_SECRET: SESSION_SECRET,
  GMN_OPERATOR_EMAILS: OPERATOR_EMAIL,
  GMN_SAAS_CUSTOMER_LOGIN: '1',
} as const;

const member = (userId: string, organizationId: string): Membership => ({
  userId,
  organizationId,
  organizationKind: 'CUSTOMER',
  organizationStatus: 'ACTIVE',
  sessionVersion: 1,
  mustChangePassword: false,
});

/** Contas em memória com o comportamento da `005`: revogar aumenta a versão; `down` simula o banco fora do ar. */
export class InMemoryAccounts implements AccountStore {
  readonly members = new Map<string, Membership>([
    [USER_A, member(USER_A, ORG_A)],
    [USER_B, member(USER_B, ORG_B)],
  ]);
  readonly lookups: string[] = [];
  internalOrganizationId: string | null = INTERNAL_ORG;
  down = false;

  change(userId: string, patch: Partial<Membership>): void {
    const current = this.members.get(userId);
    if (!current) throw new Error(`membro de teste ausente: ${userId}`);
    this.members.set(userId, { ...current, ...patch });
  }

  private read<T>(lookup: string, value: T): Promise<T> {
    this.lookups.push(lookup);
    return this.down ? Promise.reject(new Error('banco de teste fora do ar')) : Promise.resolve(value);
  }

  findMembershipByUser = (userId: string): Promise<Membership | null> => this.read('user', this.members.get(userId) ?? null);
  findMembershipByEmail = (email: string): Promise<Membership | null> =>
    this.read('email', [...this.members.values()].find(({ userId }) => EMAILS[userId] === email) ?? null);
  findInternalOrganizationId = (): Promise<string | null> => this.read('internal', this.internalOrganizationId);
  async revokeSessions({ userId, sessionVersion }: Membership): Promise<void> {
    await this.read('revoke', null);
    if (this.members.get(userId)?.sessionVersion === sessionVersion) this.change(userId, { sessionVersion: sessionVersion + 1 });
  }
}

export const customerToken = (userId: string, sessionVersion = 1, secret = SESSION_SECRET): Promise<string> =>
  createSessionToken({ userId, email: EMAILS[userId] ?? 'desconhecido@conta.test', kind: 'C', sessionVersion }, secret);

export const requestWith = (token: string | null, path = '/api/x', init: RequestInit = {}): Request =>
  new Request(`http://app.local${path}`, {
    ...init,
    headers: { host: 'app.local', ...(token ? { cookie: `${SESSION_COOKIE}=${token}` } : {}), ...(init.headers as Record<string, string> | undefined) },
  });
