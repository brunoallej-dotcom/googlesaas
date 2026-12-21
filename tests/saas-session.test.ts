import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';
import { POST as login } from '../src/app/api/auth/login/route';
import { POST as logout } from '../src/app/api/auth/logout/route';
import { accountDependencies } from '../src/lib/accounts/store';
import { readSession, sessionSecretFrom } from '../src/lib/auth/guard';
import { loginDependencies } from '../src/lib/auth/login-deps';
import { requireTenant } from '../src/lib/auth/require-tenant';
import { createSessionToken, verifySessionToken } from '../src/lib/auth/session';
import { EMAILS, InMemoryAccounts, OPERATOR_EMAIL, ORG_B, SAAS_ENV, SESSION_SECRET, USER_A, USER_B, customerToken, requestWith } from './helpers/saas-accounts-fixtures';
import { OPERATOR_USER_ID, operatorToken } from './helpers/session-tokens';

/* SaaS S1b — cookie v2, segredo próprio, login uniforme (MT-12, MT-15) e revogação (MT-18). Sem rede. */

const PASSWORD = 'senha-correta';
const original = { store: accountDependencies.store, verify: loginDependencies.verify, env: { ...process.env } };
let accounts: InMemoryAccounts;
let verified: string[];
let address = 0;
let clock = Date.parse('2026-12-21T12:00:00Z');

beforeEach(() => {
  // os limitadores são do processo: uma hora a mais por teste esvazia as janelas de 15 minutos e torna cada teste independente
  mock.timers.enable({ apis: ['Date'], now: (clock += 60 * 60_000) });
  Object.assign(process.env, SAAS_ENV);
  accounts = new InMemoryAccounts();
  accountDependencies.store = accounts;
  verified = [];
  const users = new Map([[OPERATOR_EMAIL, OPERATOR_USER_ID], ...Object.entries(EMAILS).map(([id, email]): [string, string] => [email, id])]);
  loginDependencies.verify = async (email, password) => {
    verified.push(email);
    const userId = users.get(email);
    return userId && password === PASSWORD ? { userId, email } : null;
  };
});
afterEach(() => {
  mock.timers.reset();
  accountDependencies.store = original.store;
  loginDependencies.verify = original.verify;
  for (const key of Object.keys(SAAS_ENV)) delete process.env[key];
  Object.assign(process.env, original.env);
});

/** Cada chamada usa um endereço público novo, salvo quando o teste fixa um. */
const signIn = (email: string, password = PASSWORD, from = `203.0.113.${++address}`): Promise<Response> =>
  login(new Request('http://app.local/api/auth/login', { method: 'POST', headers: { host: 'app.local', 'x-forwarded-for': from }, body: JSON.stringify({ email, password }) }));
const tokenOf = (response: Response): string => decodeURIComponent(/gmn_session=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1] ?? '');
const external = async (response: Response): Promise<unknown> => ({ status: response.status, body: await response.json(), headers: [...response.headers].sort() });

test('cookie v2 carrega a identidade; v1, tipo desconhecido, versão ausente e usuário que não é UUID são recusados', async () => {
  const valid = await verifySessionToken(await customerToken(USER_A, 3), SESSION_SECRET);
  assert.deepEqual({ u: valid?.u, e: valid?.e, k: valid?.k, sv: valid?.sv, v: valid?.v }, { u: USER_A, e: EMAILS[USER_A], k: 'C', sv: 3, v: 2 });
  const base = { userId: USER_A, email: 'a@a.test', kind: 'C' as const, sessionVersion: 1 };
  for (const broken of [{ ...base, userId: 'x' }, { ...base, kind: 'X' as 'C' }, { ...base, sessionVersion: 1.5 }]) {
    assert.equal(await verifySessionToken(await createSessionToken(broken, SESSION_SECRET), SESSION_SECRET), null, JSON.stringify(broken));
  }
});

test('MT-18: cookie v1 bem assinado e cookie assinado com o segredo antigo são negados', async () => {
  const encoder = new TextEncoder();
  const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
  // assinado com a MESMA derivação de hoje: só a versão do conteúdo é antiga
  const key = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', encoder.encode(`gmn-session-v2:${SESSION_SECRET}`)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = async (payload: object): Promise<string> => {
    const body = b64(encoder.encode(JSON.stringify(payload)));
    return `${body}.${b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body))))}`;
  };
  const payload = { u: OPERATOR_USER_ID, e: OPERATOR_EMAIL, k: 'A', sv: 0, iat: Date.now(), exp: Date.now() + 60_000 };
  assert.equal((await verifySessionToken(await signed({ ...payload, v: 2 }), SESSION_SECRET))?.e, OPERATOR_EMAIL, 'controle: a montagem do teste é válida');
  assert.equal(await verifySessionToken(await signed({ ...payload, v: 1 }), SESSION_SECRET), null);

  const old = await operatorToken(OPERATOR_EMAIL, SAAS_ENV.SUPABASE_SERVICE_ROLE_KEY);
  const decision = await readSession(requestWith(old), SAAS_ENV);
  assert.equal(!decision.ok && decision.code, 'INVALID_SESSION');
});

test('segredo: com o login de contas ligado GMN_SESSION_SECRET é obrigatório; desligado, vale a derivação atual', async () => {
  const { GMN_SESSION_SECRET: _own, ...withoutOwn } = SAAS_ENV;
  assert.equal(sessionSecretFrom(SAAS_ENV), SESSION_SECRET);
  assert.equal(sessionSecretFrom(withoutOwn), '');
  assert.equal(sessionSecretFrom({ ...withoutOwn, GMN_SESSION_SECRET: 'curto' }), '');
  assert.equal(sessionSecretFrom({ ...withoutOwn, GMN_SAAS_CUSTOMER_LOGIN: undefined }), SAAS_ENV.SUPABASE_SERVICE_ROLE_KEY);
  const decision = await readSession(requestWith(await operatorToken(OPERATOR_EMAIL, SESSION_SECRET)), withoutOwn);
  assert.equal(!decision.ok && decision.status, 503);
});

test('MT-12: e-mail inexistente, senha errada, conta suspensa e fora da lista dão a mesma resposta e fazem as mesmas consultas', async () => {
  const attempt = async (prepare: () => void, email: string, password: string): Promise<unknown> => {
    prepare();
    verified = [];
    accounts.lookups.length = 0;
    const result = await external(await signIn(email, password));
    return { result, verified: verified.length, lookups: [...accounts.lookups] };
  };
  const nothing = (): void => undefined;
  const reference = await attempt(nothing, 'ninguem@fora.test', PASSWORD);
  assert.deepEqual(reference, {
    result: { status: 401, body: { error: 'E-mail ou senha inválidos.', code: 'INVALID_CREDENTIALS' }, headers: [['cache-control', 'no-store'], ['content-type', 'application/json']] },
    verified: 1,
    lookups: ['email'],
  });
  assert.deepEqual(await attempt(nothing, EMAILS[USER_A]!, 'errada'), reference, 'senha errada de usuário de conta');
  assert.deepEqual(await attempt(nothing, OPERATOR_EMAIL, 'errada'), reference, 'senha errada de operador');
  assert.deepEqual(await attempt(() => accounts.change(USER_A, { organizationStatus: 'SUSPENDED' }), EMAILS[USER_A]!, PASSWORD), reference, 'conta suspensa');
  assert.deepEqual(await attempt(() => accounts.change(USER_B, { organizationKind: 'INTERNAL' }), EMAILS[USER_B]!, PASSWORD), reference, 'membro da conta interna fora da lista');
  assert.deepEqual(await attempt(() => { accounts.down = true; }, EMAILS[USER_A]!, PASSWORD), reference, 'banco de contas fora do ar');
});

test('MT-12: o limite por e-mail vale igual para operador, usuário de conta e e-mail inventado', async () => {
  const blockedAt = async (email: string): Promise<number> => {
    for (let attempt = 1; attempt <= 20; attempt++) if ((await signIn(email, 'errada')).status === 429) return attempt;
    return 0;
  };
  assert.deepEqual([await blockedAt('limite@fora.test'), await blockedAt(OPERATOR_EMAIL), await blockedAt(EMAILS[USER_A]!)], [16, 16, 16]);
});

test('MT-12: há limite por par endereço+e-mail e por endereço', async () => {
  const statuses = async (emails: string[], from: string): Promise<number[]> => {
    const result: number[] = [];
    for (const email of emails) result.push((await signIn(email, 'errada', from)).status);
    return result;
  };
  assert.deepEqual(await statuses(Array(6).fill('par@fora.test'), '198.51.100.1'), [401, 401, 401, 401, 401, 429]);
  const many = await statuses(Array.from({ length: 21 }, (_, i) => `endereco${i}@fora.test`), '198.51.100.2');
  assert.deepEqual([many[19], many[20]], [401, 429]);
});

test('login aceito: operador recebe sessão A e usuário de conta recebe sessão C com a versão atual do banco', async () => {
  accounts.change(USER_A, { sessionVersion: 7 });
  const customer = await verifySessionToken(tokenOf(await signIn(' Ana@Conta-A.test ')), SESSION_SECRET);
  assert.deepEqual([customer?.u, customer?.k, customer?.sv], [USER_A, 'C', 7]);
  const operator = await verifySessionToken(tokenOf(await signIn('OPERADOR@interno.test')), SESSION_SECRET);
  assert.deepEqual([operator?.u, operator?.k, operator?.sv], [OPERATOR_USER_ID, 'A', 0]);
});

test('login: e-mail que é operador E membro de conta de cliente não entra com nenhum dos papéis', async () => {
  process.env.GMN_OPERATOR_EMAILS = `${OPERATOR_EMAIL},${EMAILS[USER_A]}`;
  assert.equal((await signIn(EMAILS[USER_A]!)).status, 401);
  assert.equal((await signIn(OPERATOR_EMAIL)).status, 200, 'controle: o operador sem conta entra');
});

test('login: senha trocada durante a conferência ⇒ o cookie nasce com a versão anterior, já revogada', async () => {
  const { verify } = loginDependencies;
  const { findMembershipByEmail } = accounts;
  // banco lento: a linha é lida só depois de uma volta do laço, então uma consulta em paralelo com a senha já veria a versão nova
  accounts.findMembershipByEmail = async (email) => {
    await new Promise((resolve) => setImmediate(resolve));
    return findMembershipByEmail(email);
  };
  loginDependencies.verify = async (...args) => {
    const user = await verify(...args); // o Auth confirma a senha antiga…
    accounts.change(USER_A, { sessionVersion: 2 }); // …e a troca de senha termina antes da resposta
    return user;
  };
  const token = tokenOf(await signIn(EMAILS[USER_A]!));
  assert.equal((await verifySessionToken(token, SESSION_SECRET))?.sv, 1);
  const refused = await requireTenant(requestWith(token));
  assert.equal(refused instanceof Response && refused.status, 401);
});

test('login: uma origem já bloqueada não consome o limite do e-mail de outra pessoa', async () => {
  for (let i = 0; i < 40; i++) await signIn(EMAILS[USER_A]!, 'errada', '198.51.100.9'); // só as 5 primeiras contam para o e-mail
  assert.equal((await signIn(EMAILS[USER_A]!)).status, 200, 'o dono entra de outro endereço');
});

test('login: o vínculo é com o UUID confirmado pelo Auth; e-mail igual numa linha de outro usuário não entra', async () => {
  loginDependencies.verify = async (email) => ({ userId: USER_B, email });
  assert.equal((await signIn(EMAILS[USER_A]!)).status, 401);
});

test('MT-15: com o login de contas desligado, usuário de conta não entra, sessão existente é negada e o operador entra', async () => {
  const existing = await customerToken(USER_A);
  delete process.env.GMN_SAAS_CUSTOMER_LOGIN;
  assert.equal((await signIn(EMAILS[USER_A]!)).status, 401);
  assert.deepEqual(accounts.lookups, [], 'nem consulta as tabelas de conta (a 005 pode não estar aplicada)');
  const decision = await readSession(requestWith(existing));
  assert.equal(!decision.ok && decision.code, 'INVALID_SESSION');
  assert.equal((await signIn(OPERATOR_EMAIL)).status, 200);
});

const signOut = (token: string | null): Promise<Response> => logout(requestWith(token, '/api/auth/logout', { method: 'POST' }));
const versionOf = (userId: string): number | undefined => accounts.members.get(userId)?.sessionVersion;

test('MT-18: sair revoga as sessões do usuário no servidor, sem afetar outra conta', async () => {
  const response = await signOut(await customerToken(USER_A));
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.deepEqual([versionOf(USER_A), versionOf(USER_B)], [2, 1]);
  assert.equal(accounts.members.get(USER_B)?.organizationId, ORG_B);
});

test('sair com cookie já revogado, adulterado, de operador ou sem cookie não derruba ninguém; banco fora do ar ainda limpa o cookie', async () => {
  accounts.change(USER_A, { sessionVersion: 5 });
  const answers: string[] = [];
  for (const token of [await customerToken(USER_A, 4), await customerToken(USER_A, 5, 'x'.repeat(40)), await operatorToken(OPERATOR_EMAIL, SESSION_SECRET), null]) {
    answers.push(((await (await signOut(token)).json()) as { serverSessions: string }).serverSessions);
  }
  assert.deepEqual(answers, ['REVOKED', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE']);
  assert.equal(versionOf(USER_A), 5);
  accounts.down = true;
  const response = await signOut(await customerToken(USER_A, 5));
  assert.deepEqual(await response.json(), { ok: true, serverSessions: 'UNAVAILABLE' }, 'não afirma que revogou');
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('MT-18: sair com o login de contas desligado também revoga: religar não ressuscita uma cópia do cookie', async () => {
  const token = await customerToken(USER_A);
  delete process.env.GMN_SAAS_CUSTOMER_LOGIN;
  assert.deepEqual(await (await signOut(token)).json(), { ok: true, serverSessions: 'REVOKED' });
  process.env.GMN_SAAS_CUSTOMER_LOGIN = '1';
  const refused = await requireTenant(requestWith(token));
  assert.equal(refused instanceof Response && refused.status, 401);
});
