/**
 * Escopo de conta (ADR-0005): prova, no tipo, de que a conta veio da SESSÃO resolvida no banco, e não de parâmetro, corpo, cabeçalho ou
 * job. A marca não é exportada: nenhum outro módulo consegue montar um `TenantScope` com um objeto literal. Só `requireTenant` pode
 * chamar `issueTenantScope` (travado em `tests/saas-guards.test.ts`); a fábrica do Worker (`scopeForAudit`) entra na onda S2.
 */
declare const issued: unique symbol;

export interface TenantScope {
  readonly organizationId: string;
  readonly userId: string;
  readonly [issued]: true;
}

export function issueTenantScope(organizationId: string, userId: string): TenantScope {
  return Object.freeze({ organizationId, userId }) as TenantScope;
}
