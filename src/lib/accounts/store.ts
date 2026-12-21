import { z } from 'zod';
import { getSupabaseAdmin } from '../supabase';

/** Leitura e revogação de membros (tabelas da migração `005`). Falha do banco vira exceção: quem chama fecha o acesso. */
export interface Membership {
  readonly userId: string;
  readonly organizationId: string;
  readonly organizationKind: 'INTERNAL' | 'CUSTOMER';
  readonly organizationStatus: 'ACTIVE' | 'SUSPENDED';
  readonly sessionVersion: number;
  readonly mustChangePassword: boolean;
}

export interface AccountStore {
  findMembershipByUser(userId: string): Promise<Membership | null>;
  findMembershipByEmail(emailNormalized: string): Promise<Membership | null>;
  findInternalOrganizationId(): Promise<string | null>;
  /** Derruba as sessões do usuário (o gatilho do banco aumenta `session_version`). */
  revokeSessions(membership: Membership): Promise<void>;
}

const MembershipRow = z
  .object({
    user_id: z.string().uuid(),
    organization_id: z.string().uuid(),
    session_version: z.number().int().positive(),
    must_change_password: z.boolean(),
    organizations: z.object({ kind: z.enum(['INTERNAL', 'CUSTOMER']), status: z.enum(['ACTIVE', 'SUSPENDED']) }),
  })
  .transform(
    (row): Membership => ({
      userId: row.user_id,
      organizationId: row.organization_id,
      organizationKind: row.organizations.kind,
      organizationStatus: row.organizations.status,
      sessionVersion: row.session_version,
      mustChangePassword: row.must_change_password,
    })
  );

const MEMBERSHIP_COLUMNS = 'user_id, organization_id, session_version, must_change_password, organizations(kind, status)';

export class AccountStoreError extends Error {
  constructor(operation: string, code: string) {
    super(`Consulta de contas falhou (${operation}, ${code}).`);
    this.name = 'AccountStoreError';
  }
}

function database() {
  const client = getSupabaseAdmin();
  if (!client) throw new AccountStoreError('connect', 'NOT_CONFIGURED');
  return client;
}

async function findMembership(column: 'user_id' | 'email_normalized', value: string): Promise<Membership | null> {
  const { data, error } = await database().from('organization_members').select(MEMBERSHIP_COLUMNS).eq(column, value).maybeSingle();
  if (error) throw new AccountStoreError('findMembership', error.code);
  if (data === null) return null;
  const parsed = MembershipRow.safeParse(data);
  if (!parsed.success) throw new AccountStoreError('findMembership', 'UNEXPECTED_ROW');
  return parsed.data;
}

export const supabaseAccountStore: AccountStore = {
  findMembershipByUser: (userId) => findMembership('user_id', userId),
  findMembershipByEmail: (emailNormalized) => findMembership('email_normalized', emailNormalized),

  async findInternalOrganizationId() {
    const { data, error } = await database().from('organizations').select('id').eq('kind', 'INTERNAL').maybeSingle();
    if (error) throw new AccountStoreError('findInternalOrganizationId', error.code);
    return data ? z.string().uuid().parse(data.id) : null;
  },

  async revokeSessions({ userId, sessionVersion, mustChangePassword }) {
    // Gravar a coluna, mesmo com o valor que ela já tem, é o que dispara o gatilho da 005. O filtro pela versão evita desfazer uma
    // redefinição de senha feita entre a leitura e esta escrita (que já teria revogado as sessões).
    const { error } = await database()
      .from('organization_members')
      .update({ must_change_password: mustChangePassword })
      .eq('user_id', userId)
      .eq('session_version', sessionVersion);
    if (error) throw new AccountStoreError('revokeSessions', error.code);
  },
};

/** Ponto de injeção (os testes substituem `store`). */
export const accountDependencies: { store: AccountStore } = { store: supabaseAccountStore };
