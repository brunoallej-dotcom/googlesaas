import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { NextRequest } from 'next/server';
import { accountDependencies } from '../src/lib/accounts/store';
import { enqueueLockKey, HEARTBEAT_KEY } from '../src/lib/audit-coordinator';
import { middleware } from '../src/middleware';
import { isJobOfAudit } from '../src/queues/audit-queue';
import { FakePostgrest } from './helpers/fake-postgrest';
import { installFakeRedis } from './helpers/fake-redis';
import { customerToken, InMemoryAccounts, INTERNAL_ORG, OPERATOR_EMAIL, ORG_A, ORG_B, requestWith, SAAS_ENV, SESSION_SECRET, USER_A, USER_B } from './helpers/saas-accounts-fixtures';
import { operatorToken } from './helpers/session-tokens';
import { otherScope, testScope } from './helpers/tenant-scopes';
import { KEYWORD, PLACE, seedTwoAccounts, uuid, type AccountData } from './helpers/two-accounts';

/* SaaS S2b — as rotas de cliente com duas contas (MT-01, MT-02, MT-03, MT-05, MT-09): da sessão até o banco. Sem rede, Redis ou Serper. */

const redis = installFakeRedis();
const originalLog = console.log;
const original = { store: accountDependencies.store, env: { ...process.env } };
let accounts: InMemoryAccounts;
let database: FakePostgrest;
let a: AccountData;
let b: AccountData;

beforeEach(async () => {
  console.log = () => undefined;
  database = new FakePostgrest();
  Object.assign(process.env, SAAS_ENV);
  accounts = new InMemoryAccounts();
  accountDependencies.store = accounts;
  ({ a, b } = await seedTwoAccounts());
  redis.keys.clear();
  redis.jobs.length = 0;
});
afterEach(() => {
  console.log = originalLog;
  accountDependencies.store = original.store;
  database.restore();
  for (const key of Object.keys(SAAS_ENV)) delete process.env[key];
  Object.assign(process.env, original.env);
  assert.deepEqual(database.externalCalls, [], 'nenhuma rota consulta provedor');
});

type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
interface Answer { readonly status: number; readonly body: Record<string, unknown>; readonly headers: Record<string, string> }

async function call(handler: unknown, token: string, options: { readonly id?: string; readonly query?: string; readonly body?: unknown } = {}): Promise<Answer> {
  const { id = '', query = '', body } = options;
  const init = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const response = await (handler as Handler)(requestWith(token, `/api/x${query}`, init), { params: Promise.resolve({ id }) });
  assert.equal(response.headers.get('cache-control'), 'no-store', `resposta ${response.status} sem no-store`);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: Object.fromEntries(response.headers) };
}

const routes = async () => ({
  campaigns: (await import('../src/app/api/campaigns/route')).GET,
  campaign: (await import('../src/app/api/campaigns/[id]/route')).GET,
  completed: (await import('../src/app/api/audit/completed/route')).GET,
  status: (await import('../src/app/api/audit/[id]/status/route')).GET,
  pdf: (await import('../src/app/api/audit/[id]/pdf/route')).GET,
  resume: (await import('../src/app/api/audit/[id]/resume/route')).POST,
  enqueue: (await import('../src/app/api/audit/enqueue/route')).POST,
  prospect: (await import('../src/app/api/prospect/route')).POST,
});
const COMPLETED_QUERY = `?keyword=${KEYWORD}&placeIds=${PLACE}`;

test('MT-01/MT-03: cada conta lista só o que é dela, mesmo pedindo a outra na query', async () => {
  const { campaigns, completed } = await routes();
  for (const [user, own, foreign] of [[USER_A, a, b], [USER_B, b, a]] as const) {
    const token = await customerToken(user);
    const listed = await call(campaigns, token, { query: `?organizationId=${foreign.scope.organizationId}` });
    assert.deepEqual((listed.body.campaigns as { id: string }[]).map(({ id }) => id), [own.campaign.campaignId]);
    const audits = JSON.stringify((await call(completed, token, { query: `${COMPLETED_QUERY}&organization_id=${foreign.scope.organizationId}` })).body);
    assert.ok(audits.includes(own.completed.auditId) && !audits.includes(foreign.completed.auditId));
  }
});

test('MT-01: o operador vê só a conta interna, nunca os dados de clientes', async () => {
  const { campaigns, campaign, status } = await routes();
  const token = await operatorToken(OPERATOR_EMAIL, SESSION_SECRET);
  assert.deepEqual((await call(campaigns, token)).body.campaigns, []);
  assert.equal((await call(campaign, token, { id: a.campaign.campaignId })).status, 404);
  assert.equal((await call(status, token, { id: a.completed.auditId })).status, 404);
  assert.ok(database.requests.some(({ filters }) => filters.some(({ column, value }) => column === 'organization_id' && value === INTERNAL_ORG)));
});

test('MT-02: recurso de outra conta responde igual a um que não existe, sem escrita e sem fila', async () => {
  const { campaign, status, pdf, resume, enqueue } = await routes();
  const token = await customerToken(USER_A);
  const before = database.rowsOf(ORG_B);
  const writes = (): number => database.requests.filter(({ method }) => method !== 'GET' && method !== 'HEAD').length;
  const initialWrites = writes();
  const missing = uuid(9, 'c');
  const cases: readonly [string, (id: string) => Promise<Answer>, string, string][] = [
    ['campanha', (id) => call(campaign, token, { id }), b.campaign.campaignId, a.campaign.campaignId],
    ['status', (id) => call(status, token, { id }), b.completed.auditId, a.completed.auditId],
    ['pdf', (id) => call(pdf, token, { id }), b.completed.auditId, ''],
    ['retomada', (id) => call(resume, token, { id, body: {} }), b.completed.auditId, ''],
    ['nova auditoria', (leadId) => call(enqueue, token, { body: { leadId, targetKeyword: KEYWORD, organizationId: ORG_B } }), b.campaign.leads[0]!.id, ''],
  ];
  for (const [name, visit, foreignId, ownId] of cases) {
    const foreign = await visit(foreignId);
    assert.equal(foreign.status, 404, name);
    assert.deepEqual(foreign, await visit(missing), `${name}: a resposta não revela que o recurso existe`);
    if (ownId) assert.equal((await visit(ownId)).status, 200, `${name}: o recurso próprio abre`);
  }
  assert.equal(writes(), initialWrites);
  assert.deepEqual(database.rowsOf(ORG_B), before);
  assert.deepEqual([redis.jobs, [...redis.keys]], [[], []]);
});

test('MT-09: as duas contas pedem a mesma empresa e palavra sem travar uma à outra; o job só leva o auditId', async () => {
  const { enqueue } = await routes();
  redis.keys.set(HEARTBEAT_KEY, JSON.stringify({ pid: 1, concurrency: 1, at: new Date().toISOString() }));
  // a trava da conta B está presa neste instante
  redis.keys.set(enqueueLockKey(otherScope, PLACE, KEYWORD), USER_B);
  const request = { leadId: a.campaign.leads[0]!.id, targetKeyword: KEYWORD, force: true, organizationId: ORG_B, leadSnapshot: { placeId: 'ChIJ_ADULTERADO' } };
  const token = await customerToken(USER_A);
  const accepted = await call(enqueue, token, { body: request });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const { auditId } = accepted.body as { auditId: string };
  assert.deepEqual(redis.jobs, [{ name: 'audit', data: { auditId }, jobId: auditId }]);
  const row = database.tables.gmn_audits.find(({ id }) => id === auditId);
  assert.deepEqual([row?.organization_id, row?.place_id], [ORG_A, PLACE]);
  assert.equal(redis.keys.get(enqueueLockKey(testScope, PLACE, KEYWORD)), USER_A, 'a trava guarda o identificador do usuário, nunca o e-mail');
  assert.equal((await call(enqueue, token, { body: request })).body.code, 'ALREADY_RUNNING', 'a própria conta continua travada');
});

test('retomar a própria auditoria enfileira só o identificador e não conta com o que o cliente envia', async () => {
  const { resume } = await routes();
  const row = database.tables.gmn_audits.find(({ id }) => id === a.completed.auditId)!;
  row.status = 'FAILED';
  const answer = await call(resume, await customerToken(USER_A), { id: a.completed.auditId, body: { organizationId: ORG_B, auditId: b.completed.auditId } });
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  assert.deepEqual(redis.jobs.map(({ name, data }) => ({ name, data })), [{ name: 'audit', data: { auditId: a.completed.auditId } }]);
  assert.equal(row.status, 'QUEUED');
});

test('retomada: coleta gravada de outra empresa não serve; responde antes de enfileirar (senão seriam 49 consultas pagas)', async () => {
  const { resume } = await routes();
  const row = database.tables.gmn_audits.find(({ id }) => id === a.completed.auditId)!;
  Object.assign(row, { status: 'FAILED', battlefield_payload: { ...(row.battlefield_payload as object), placeId: 'ChIJ_OUTRA' } });
  assert.equal((await call(resume, await customerToken(USER_A), { id: a.completed.auditId, body: {} })).body.code, 'NOTHING_TO_RESUME');
  assert.deepEqual([redis.jobs, row.status], [[], 'FAILED']);
});

test('com o Worker parado, pedir de novo publica o job da auditoria que já está na fila, sem criar (nem pagar) outra', async () => {
  const { enqueue } = await routes();
  database.tables.gmn_audits = database.tables.gmn_audits.filter(({ id }) => id !== a.completed.auditId);
  const row = database.tables.gmn_audits.find(({ id }) => id === a.queued.auditId)!;
  const now = Date.now;
  const middleOfWindow = Math.floor(now() / 600_000) * 600_000 + 300_000; // os três pedidos caem na mesma janela de republicação
  row.updated_at = new Date(middleOfWindow - 3 * 60_000).toISOString();
  const total = database.tables.gmn_audits.length;
  Date.now = () => middleOfWindow;
  try {
    for (let request = 0; request < 3; request++) {
      const answer = await call(enqueue, await customerToken(USER_A), { body: { leadId: a.campaign.leads[0]!.id, targetKeyword: KEYWORD } });
      assert.deepEqual([answer.status, answer.body.code, answer.body.auditId], [409, 'ALREADY_RUNNING', a.queued.auditId]);
    }
  } finally {
    Date.now = now;
  }
  assert.equal(database.tables.gmn_audits.length, total);
  assert.deepEqual(redis.jobs.map(({ data }) => data), [{ auditId: a.queued.auditId }], 'pedidos repetidos publicam um job só');
  assert.ok(isJobOfAudit(redis.jobs[0]?.jobId, a.queued.auditId));
});

test('MT-01/MT-03: a prospecção grava a campanha e os leads só na conta da sessão', async () => {
  const { prospect } = await routes();
  process.env.SERPER_API_KEY = 'chave-de-teste-serper-1234';
  database.external = async (_url, init) => {
    const { page = 1 } = JSON.parse(String(init?.body ?? '{}')) as { page?: number };
    return Response.json({ places: Array.from({ length: 20 }, (_, i) => ({ placeId: `ChIJ_P${page}_${i}`, cid: `${page}${i}`, title: `Empresa ${page}-${i}`, latitude: -16.33, longitude: -48.95 })) });
  };
  const before = database.rowsOf(ORG_B);
  const answer = await call(prospect, await customerToken(USER_A), { body: { city: 'Anápolis', stateCode: 'GO', nicheKeyword: 'Dentista', organizationId: ORG_B } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { campaignId } = answer.body as { campaignId: string };
  assert.equal(database.tables.prospecting_campaigns.find(({ id }) => id === campaignId)?.organization_id, ORG_A);
  assert.ok(database.tables.gmn_leads.filter((row) => row.campaign_id === campaignId).every((row) => row.organization_id === ORG_A));
  assert.deepEqual(database.rowsOf(ORG_B), before);
  database.externalCalls.length = 0; // só o Serper falso
});

test('MT-05: conta suspensa não lê nem enfileira nada', async () => {
  const { campaigns, enqueue } = await routes();
  const token = await customerToken(USER_A);
  accounts.change(USER_A, { organizationStatus: 'SUSPENDED', sessionVersion: 2 });
  database.requests.length = 0;
  assert.equal((await call(campaigns, token)).body.code, 'ACCOUNT_SUSPENDED');
  assert.equal((await call(enqueue, token, { body: { leadId: a.campaign.leads[0]!.id, targetKeyword: KEYWORD } })).body.code, 'ACCOUNT_SUSPENDED');
  assert.deepEqual([database.requests, redis.jobs], [[], []]);
});

test('middleware: o usuário de conta passa só nas APIs de cliente; com o login de contas desligado, em nenhuma', async () => {
  const visit = async (path: string): Promise<Response> => middleware(new NextRequest(requestWith(await customerToken(USER_A), path)));
  const open = ['/api/campaigns', `/api/campaigns/${a.campaign.campaignId}`, '/api/prospect', '/api/audit/enqueue', `/api/audit/${a.completed.auditId}/pdf`];
  for (const path of open) assert.equal((await visit(path)).headers.get('x-middleware-next'), '1', path);
  for (const path of ['/api/system/health', '/api/link-audit/evidence', '/api/auditoria', '/api/campaigns-x', '/api/audit/../link-audit/evidence', '/audits/x.pdf']) {
    assert.equal((await visit(path)).status, 403, path);
  }
  assert.equal((await visit('/')).status, 307, 'as páginas seguem fechadas até a onda S5');
  delete process.env.GMN_SAAS_CUSTOMER_LOGIN;
  for (const path of open) assert.equal((await visit(path)).status, 401, path);
});
