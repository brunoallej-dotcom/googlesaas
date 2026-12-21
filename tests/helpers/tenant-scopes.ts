import { issueTenantScope, type TenantScope } from '../../src/lib/accounts/tenant-scope';
import { ORG_A, ORG_B, USER_A, USER_B } from './saas-accounts-fixtures';

/** Escopo de uma conta fictícia, para testar o que recebe `TenantScope` sem passar pelo login. */
export const testScope: TenantScope = issueTenantScope(ORG_A, USER_A);
export const otherScope: TenantScope = issueTenantScope(ORG_B, USER_B);
