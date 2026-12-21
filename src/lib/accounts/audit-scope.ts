import { z } from 'zod';
import { getSupabaseAdmin } from '../supabase';
import { accountDependencies } from './store';
import { issueTenantScope, type TenantScope } from './tenant-scope';

/** Quem age quando não há usuário: o Worker e os comandos do operador. Nunca é um UUID de usuário. */
const WORKER_ACTOR = 'worker';
const OPERATIONS_ACTOR = 'operations-cli';

/**
 * Escopo de quem processa uma auditoria sem requisição (o Worker). A conta vem da PRÓPRIA LINHA da auditoria no banco, nunca do job.
 * `null` = auditoria inexistente. Não prova direito de acesso: numa rota, use `requireTenant`.
 */
export async function scopeForAudit(auditId: string): Promise<TenantScope | null> {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error('Supabase não configurado: a conta da auditoria só existe no banco.');
  const { data, error } = await supabase.from('gmn_audits').select('organization_id').eq('id', auditId).maybeSingle();
  if (error) throw new Error(`Falha ao consultar a conta da auditoria: ${error.message}`);
  return data ? issueTenantScope(z.string().uuid().parse(data.organization_id), WORKER_ACTOR) : null;
}

/** Escopo da conta interna, SÓ para os comandos do operador em `scripts/` (travado em `tests/saas-guards.test.ts`). */
export async function operationsScope(): Promise<TenantScope> {
  const organizationId = await accountDependencies.store.findInternalOrganizationId();
  if (!organizationId) throw new Error('Conta interna não encontrada: a migração 005 não está aplicada neste banco.');
  return issueTenantScope(organizationId, OPERATIONS_ACTOR);
}
