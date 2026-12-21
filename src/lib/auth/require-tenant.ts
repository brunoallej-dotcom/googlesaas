import { NextResponse } from 'next/server';
import { accountDependencies } from '../accounts/store';
import { issueTenantScope, type TenantScope } from '../accounts/tenant-scope';
import { StructuredLogger } from '../logger';
import { getSupabaseAdmin } from '../supabase';
import { INVALID_SESSION, isOperatorAllowed, readSession, type AuthEnv } from './guard';
import type { SessionPayload } from './session';

const logger = new StructuredLogger('SYSTEM');

/** Identidade do bypass de desenvolvimento (só no próprio computador, nunca num build de produção). */
const DEV_USER_ID = '00000000-0000-4000-8000-000000000000';
/** Conta do desenvolvimento sem banco: os dados ficam só na memória do processo. */
const DEV_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

export interface TenantContext {
  readonly scope: TenantScope;
  /** Conta interna (operador). Só decide a leitura de arquivos anteriores à S2; nunca amplia o filtro por conta. */
  readonly isInternal: boolean;
}

export interface RequireTenantOptions {
  /** Só a rota de troca de senha: sem isto, quem ainda não trocou a senha inicial não acessa nada. */
  readonly allowPendingPassword?: boolean;
}

interface Refusal {
  readonly status: 401 | 403 | 503;
  readonly code: string;
  readonly message: string;
}

const UNAVAILABLE: Refusal = { status: 503, code: 'ACCOUNTS_UNAVAILABLE', message: 'Serviço de contas indisponível. Tente novamente em instantes.' };
const FORBIDDEN: Refusal = { status: 403, code: 'NOT_ALLOWED', message: 'Acesso não autorizado.' };
const SUSPENDED: Refusal = { status: 403, code: 'ACCOUNT_SUSPENDED', message: 'Conta suspensa. Fale com o administrador.' };
const PASSWORD_PENDING: Refusal = { status: 403, code: 'PASSWORD_CHANGE_REQUIRED', message: 'Troque a senha inicial para continuar.' };

const refuse = ({ status, code, message }: Refusal): NextResponse =>
  NextResponse.json({ error: message, code }, { status, headers: { 'Cache-Control': 'no-store' } });

async function internalScope(userId: string): Promise<TenantScope | Refusal> {
  const organizationId = await accountDependencies.store.findInternalOrganizationId();
  return organizationId ? issueTenantScope(organizationId, userId) : UNAVAILABLE;
}

async function customerScope(session: SessionPayload, env: AuthEnv, options: RequireTenantOptions): Promise<TenantScope | Refusal> {
  if (isOperatorAllowed(session.e, env)) return FORBIDDEN; // operador nunca age como usuário de conta de cliente
  const membership = await accountDependencies.store.findMembershipByUser(session.u);
  if (!membership || membership.userId !== session.u) return INVALID_SESSION;
  if (membership.organizationKind !== 'CUSTOMER') return FORBIDDEN;
  // o estado vem antes da versão: suspender também aumenta a versão, e aqui a resposta precisa dizer o motivo
  if (membership.organizationStatus !== 'ACTIVE') return SUSPENDED;
  if (membership.sessionVersion !== session.sv) return INVALID_SESSION;
  if (membership.mustChangePassword && !options.allowPendingPassword) return PASSWORD_PENDING;
  return issueTenantScope(membership.organizationId, membership.userId);
}

/**
 * Guarda das rotas de cliente: resolve no banco, a CADA requisição, a conta de quem está logado. O operador recebe o escopo da conta
 * interna. Nada do que o cliente envia (corpo, query, caminho, cabeçalho) participa. Falha fechada.
 */
export async function requireTenant(request: Request, options: RequireTenantOptions = {}, env: AuthEnv = process.env): Promise<NextResponse | TenantContext> {
  const decision = await readSession(request, env);
  if (!decision.ok) return refuse(decision);
  try {
    let result: TenantScope | Refusal;
    if (decision.via === 'DEV_BYPASS') result = getSupabaseAdmin() ? await internalScope(DEV_USER_ID) : issueTenantScope(DEV_ORGANIZATION_ID, DEV_USER_ID);
    else if (decision.session.k === 'C') result = await customerScope(decision.session, env, options);
    else result = isOperatorAllowed(decision.session.e, env) ? await internalScope(decision.session.u) : FORBIDDEN;
    return 'organizationId' in result ? { scope: result, isInternal: decision.via === 'DEV_BYPASS' || decision.session.k === 'A' } : refuse(result);
  } catch (error) {
    logger.error('Consulta de conta falhou', { stage: 'auth', errorCode: 'ACCOUNTS_UNAVAILABLE', reason: error instanceof Error ? error.name : 'unknown' });
    return refuse(UNAVAILABLE);
  }
}
