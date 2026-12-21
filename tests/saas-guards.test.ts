import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { accountDependencies } from '../src/lib/accounts/store';
import { requireOperator } from '../src/lib/auth/require-operator';
import { requireTenant, type RequireTenantOptions } from '../src/lib/auth/require-tenant';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth/session';
import { middleware } from '../src/middleware';
import { EMAILS, InMemoryAccounts, INTERNAL_ORG, OPERATOR_EMAIL, ORG_A, ORG_B, SAAS_ENV, SESSION_SECRET, USER_A, USER_B, customerToken, requestWith } from './helpers/saas-accounts-fixtures';
import { OPERATOR_USER_ID, operatorToken } from './helpers/session-tokens';

/* SaaS S1b — quem passa em cada guarda (MT-03, MT-04, MT-05, MT-15, MT-18), com duas contas fictícias. Sem rede. */

const SRC = path.resolve(__dirname, '../src');
const original = { store: accountDependencies.store, env: { ...process.env } };
let accounts: InMemoryAccounts;

beforeEach(() => {
  Object.assign(process.env, SAAS_ENV);
  accounts = new InMemoryAccounts();
  accountDependencies.store = accounts;
});
afterEach(() => {
  accountDependencies.store = original.store;
  for (const key of Object.keys(SAAS_ENV)) delete process.env[key];
  Object.assign(process.env, original.env);
});

/** Resumo do resultado: a conta e o usuário do escopo, ou o status e o código da recusa. */
async function tenant(request: Request, options?: RequireTenantOptions, env?: Record<string, string | undefined>): Promise<string> {
  const result = await requireTenant(request, options, env);
  if (!(result instanceof NextResponse)) return `${result.scope.organizationId} ${result.scope.userId}`;
  assert.equal(result.headers.get('cache-control'), 'no-store');
  return `${result.status} ${((await result.json()) as { code: string }).code}`;
}

test('cada usuário recebe só o escopo da própria conta; o operador recebe o da conta interna', async () => {
  assert.equal(await tenant(requestWith(await customerToken(USER_A))), `${ORG_A} ${USER_A}`);
  assert.equal(await tenant(requestWith(await customerToken(USER_B))), `${ORG_B} ${USER_B}`);
  assert.equal(await tenant(requestWith(await operatorToken(OPERATOR_EMAIL, SESSION_SECRET))), `${INTERNAL_ORG} ${OPERATOR_USER_ID}`);
});

test('MT-03: conta enviada na query, em cabeçalho ou no corpo não muda o escopo', async () => {
  const request = requestWith(await customerToken(USER_A), `/api/x?organizationId=${ORG_B}&organization_id=${ORG_B}`, {
    method: 'POST',
    headers: { 'x-organization-id': ORG_B, 'content-type': 'application/json' },
    body: JSON.stringify({ organizationId: ORG_B }),
  });
  assert.equal(await tenant(request), `${ORG_A} ${USER_A}`);
});

test('MT-05: suspender nega a próxima requisição da conta, com a sessão ainda válida, e não afeta a outra', async () => {
  const token = await customerToken(USER_A);
  assert.equal(await tenant(requestWith(token)), `${ORG_A} ${USER_A}`);
  accounts.change(USER_A, { organizationStatus: 'SUSPENDED', sessionVersion: 2 });
  assert.equal(await tenant(requestWith(token)), '403 ACCOUNT_SUSPENDED');
  assert.equal(await tenant(requestWith(await customerToken(USER_B))), `${ORG_B} ${USER_B}`);
  accounts.change(USER_A, { organizationStatus: 'ACTIVE', sessionVersion: 3 });
  assert.equal(await tenant(requestWith(token)), '401 INVALID_SESSION', 'reativar não ressuscita a sessão antiga');
});

test('MT-18: versão diferente, usuário removido e mudança de conta invalidam o cookie', async () => {
  const token = await customerToken(USER_A, 1);
  accounts.change(USER_A, { organizationId: ORG_B, sessionVersion: 2 });
  assert.equal(await tenant(requestWith(token)), '401 INVALID_SESSION');
  accounts.members.delete(USER_A);
  assert.equal(await tenant(requestWith(token)), '401 INVALID_SESSION');
});

test('linha de outro usuário devolvida pelo banco nunca vira escopo', async () => {
  const other = accounts.members.get(USER_B)!;
  accounts.findMembershipByUser = async () => other;
  assert.equal(await tenant(requestWith(await customerToken(USER_A))), '401 INVALID_SESSION');
});

test('senha inicial não trocada bloqueia tudo, menos a rota que pede a exceção', async () => {
  accounts.change(USER_A, { mustChangePassword: true });
  const token = await customerToken(USER_A);
  assert.equal(await tenant(requestWith(token)), '403 PASSWORD_CHANGE_REQUIRED');
  assert.equal(await tenant(requestWith(token), { allowPendingPassword: true }), `${ORG_A} ${USER_A}`);
  accounts.change(USER_A, { organizationStatus: 'SUSPENDED' });
  assert.equal(await tenant(requestWith(token), { allowPendingPassword: true }), '403 ACCOUNT_SUSPENDED', 'a exceção não vale para conta suspensa');
});

test('falha fechada: banco fora do ar ou sem conta interna ⇒ 503; sem cookie ⇒ 401; outra origem ⇒ 403', async () => {
  const operator = await operatorToken(OPERATOR_EMAIL, SESSION_SECRET);
  accounts.internalOrganizationId = null;
  assert.equal(await tenant(requestWith(operator)), '503 ACCOUNTS_UNAVAILABLE');
  accounts.down = true;
  assert.equal(await tenant(requestWith(operator)), '503 ACCOUNTS_UNAVAILABLE');
  assert.equal(await tenant(requestWith(await customerToken(USER_A))), '503 ACCOUNTS_UNAVAILABLE');
  assert.equal(await tenant(requestWith(null)), '401 NO_SESSION');
  const cross = requestWith(await customerToken(USER_A), '/api/x', { method: 'POST', headers: { origin: 'https://outro.test' } });
  assert.equal(await tenant(cross), '403 CROSS_ORIGIN');
});

test('tipo de sessão trocado: "A" fora da lista e "C" com e-mail de operador são negados nas duas guardas; membro da interna não entra', async () => {
  const forgedOperator = await createSessionToken({ userId: USER_A, email: EMAILS[USER_A]!, kind: 'A', sessionVersion: 1 }, SESSION_SECRET);
  const operatorAsCustomer = await createSessionToken({ userId: USER_A, email: OPERATOR_EMAIL, kind: 'C', sessionVersion: 1 }, SESSION_SECRET);
  for (const token of [forgedOperator, operatorAsCustomer]) {
    assert.equal(await tenant(requestWith(token)), '403 NOT_ALLOWED');
    const operator = await requireOperator(requestWith(token));
    assert.equal(operator instanceof NextResponse && operator.status, 403);
  }
  accounts.change(USER_A, { organizationKind: 'INTERNAL' });
  assert.equal(await tenant(requestWith(await customerToken(USER_A))), '403 NOT_ALLOWED');
});

test('MT-15: desligar o login de contas nega a sessão de conta já emitida e mantém a do operador', async () => {
  const off = { ...SAAS_ENV, GMN_SAAS_CUSTOMER_LOGIN: undefined };
  assert.equal(await tenant(requestWith(await customerToken(USER_A)), {}, off), '401 INVALID_SESSION');
  assert.equal(await tenant(requestWith(await operatorToken(OPERATOR_EMAIL, SESSION_SECRET)), {}, off), `${INTERNAL_ORG} ${OPERATOR_USER_ID}`);
});

/* ---------------------------------------------------------------- varredura */

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
const PUBLIC_ROUTES = ['app/api/auth/login/route.ts', 'app/api/auth/logout/route.ts'];
/** Rotas de cliente: filtram pela conta da sessão. Isolamento em `saas-isolation-routes.test.ts`. */
const CUSTOMER_ROUTES = [
  'app/api/audit/[id]/pdf/route.ts', 'app/api/audit/[id]/resume/route.ts', 'app/api/audit/[id]/status/route.ts', 'app/api/audit/completed/route.ts',
  'app/api/audit/enqueue/route.ts', 'app/api/campaigns/[id]/route.ts', 'app/api/campaigns/route.ts', 'app/api/prospect/route.ts',
];

test('MT-04: usuário de conta recebe 403 em TODO método de TODA rota de operador, antes de qualquer leitura', async () => {
  const routes = sources(path.join(SRC, 'app/api')).filter((file) => file.endsWith('route.ts') && ![...PUBLIC_ROUTES, ...CUSTOMER_ROUTES].includes(path.relative(SRC, file)));
  assert.ok(routes.some((file) => file.includes('link-audit')) && routes.some((file) => file.includes('system/health')));
  const token = await customerToken(USER_A);
  const params = Promise.resolve({ id: ORG_A, auditId: 'auditoria-1', seq: '1' });
  let handlers = 0;
  for (const file of routes) {
    const route = (await import(file)) as Record<string, unknown>;
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const handler = route[method];
      if (typeof handler !== 'function') continue;
      handlers += 1;
      const init = method === 'GET' ? {} : { method, body: '{}', headers: { 'content-type': 'application/json' } };
      const response = (await handler(new NextRequest(requestWith(token, '/api/x', init)), { params })) as Response;
      const name = `${method} ${path.relative(SRC, file)}`;
      assert.equal(response.status, 403, name);
      assert.equal(((await response.json()) as { code: string }).code, 'NOT_ALLOWED', name);
    }
  }
  assert.ok(handlers >= routes.length, `${handlers} métodos em ${routes.length} rotas`);
  assert.deepEqual(accounts.lookups, []);
});

test('MT-04: no middleware, usuário de conta é barrado na API e em /audits, e as páginas do operador redirecionam', async () => {
  const headers = { host: 'app.local', cookie: `${SESSION_COOKIE}=${await customerToken(USER_A)}` };
  const visit = (url: string): Promise<Response> => middleware(new NextRequest(`http://app.local${url}`, { headers }));
  for (const url of ['/api/system/health', '/api/link-audit/evidence', '/audits/empresa.pdf']) assert.equal((await visit(url)).status, 403, url);
  const page = await visit('/auditoria-por-link');
  assert.equal(page.status, 307);
  assert.match(page.headers.get('location') ?? '', /\/login/);
});

test('as rotas de cliente são uma lista fechada: todas usam requireTenant e nenhuma usa requireOperator', () => {
  const using = (guard: string): string[] =>
    sources(path.join(SRC, 'app/api')).filter((file) => fs.readFileSync(file, 'utf8').includes(`await ${guard}(request)`)).map((file) => path.relative(SRC, file)).sort();
  assert.deepEqual(using('requireTenant'), [...CUSTOMER_ROUTES, 'app/api/system/health/route.ts'].sort());
  assert.deepEqual(using('requireOperator').filter((file) => CUSTOMER_ROUTES.includes(file)), []);
});

test('o contrato (docs/api/openapi.yaml) descreve exatamente as rotas públicas e de cliente', () => {
  const contract = fs.readFileSync(path.resolve(SRC, '../docs/api/openapi.yaml'), 'utf8');
  const documented = [...contract.matchAll(/^ {2}(\/api\/\S+):$/gm)].map(([, route]) => route).sort();
  const expected = [...PUBLIC_ROUTES, ...CUSTOMER_ROUTES].map((file) => `/${file.replace(/^app\/|\/route\.ts$/g, '').replace(/\[(\w+)\]/g, '{$1}')}`).sort();
  assert.deepEqual(documented, expected);
});

test('desenvolvimento sem banco: o bypass local recebe um escopo fixo; com banco, a conta interna', async () => {
  const env = { ...SAAS_ENV, NODE_ENV: 'development', GMN_AUTH_DISABLED: 'true' };
  const local = new Request('http://localhost/api/x', { headers: { host: 'localhost' } });
  assert.match(await tenant(local, {}, env), /^00000000-0000-4000-8000-000000000001 /);
  assert.deepEqual(accounts.lookups, []);
  assert.equal(await tenant(new Request('http://localhost/api/x', { headers: { host: 'localhost' } }), {}, { ...env, NODE_ENV: 'production' }), '401 NO_SESSION');
});

test('só requireTenant e audit-scope emitem TenantScope, e só o módulo de contas consulta as tabelas de conta', () => {
  const using = (pattern: RegExp): string[] =>
    sources(SRC).filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(SRC, file)).sort();
  assert.deepEqual(using(/\bissueTenantScope\b/), ['lib/accounts/audit-scope.ts', 'lib/accounts/tenant-scope.ts', 'lib/auth/require-tenant.ts']);
  assert.deepEqual(using(/\bscopeForAudit\b/), ['lib/accounts/audit-scope.ts', 'workers/audit-worker.ts'], 'numa rota, o escopo vem da sessão');
  assert.deepEqual(using(/\boperationsScope\b/), ['lib/accounts/audit-scope.ts'], 'só os comandos do operador em scripts/');
  assert.deepEqual(using(/\bas (unknown as )?TenantScope\b/), ['lib/accounts/tenant-scope.ts']);
  assert.deepEqual(using(/['"`](organizations|organization_members|organization_quotas|usage_events)['"`]/), ['lib/accounts/store.ts']);
});
