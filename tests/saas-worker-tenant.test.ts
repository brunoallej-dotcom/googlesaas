import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { scopeForAudit } from '../src/lib/accounts/audit-scope';
import { handleJobFailure, processAuditJob } from '../src/workers/audit-worker';
import { FakePostgrest } from './helpers/fake-postgrest';
import { ORG_A, ORG_B } from './helpers/saas-accounts-fixtures';
import { PLACE, seedTwoAccounts, uuid, type AccountData } from './helpers/two-accounts';

/* SaaS S2b — o Worker com duas contas (MT-08, MT-09): o Maestro inteiro, com banco e Serper falsos. Nenhuma consulta paga. */

const POINTS = 49;
const originalLog = console.log;
let database: FakePostgrest;
let outputDir = '';
let a: AccountData;
let b: AccountData;

const serper = async (): Promise<Response> =>
  Response.json({ places: [
    { position: 1, placeId: 'ChIJ_CONCORRENTE', title: 'Concorrente Teste', type: 'Dentista', rating: 4.7, ratingCount: 210, website: 'https://exemplo.invalid' },
    { position: 5, placeId: PLACE, title: 'Empresa' },
  ] });

beforeEach(async () => {
  console.log = () => undefined;
  for (const key of ['GMN_DEMO_MODE', 'GMN_REVIEWS_PROVIDER', 'GMN_PDF_BASEMAP', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'SUPABASE_PRIVATE_AUDIT_BUCKET']) delete process.env[key];
  outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmn-worker-contas-'));
  Object.assign(process.env, { GMN_PDF_OUTPUT_DIR: outputDir, SERPER_API_KEY: 'chave-de-teste-serper-1234', SERPER_MAPS_URL: 'https://google.serper.dev/maps', BATTLEFIELD_POINT_RETRIES: '1' });
  database = new FakePostgrest(serper);
  ({ a, b } = await seedTwoAccounts());
});
afterEach(async () => {
  console.log = originalLog;
  database.restore();
  await fs.rm(outputDir, { recursive: true, force: true });
});

const job = (data: unknown, id = String((data as { auditId?: unknown } | null)?.auditId)): never => ({ id, data, updateProgress: async () => undefined }) as never;
const audit = (id: string) => database.tables.gmn_audits.find((row) => row.id === id)!;

test('MT-08: job adulterado (outra conta, outra empresa, outra palavra) executa só com os dados do banco', async () => {
  const before = database.rowsOf(ORG_B);
  const result = await processAuditJob(job({ auditId: a.queued.auditId, organizationId: ORG_B, lead: { ...b.queued.lead, placeId: 'ChIJ_ADULTERADO' }, targetKeyword: 'palavra adulterada', resume: true }));
  assert.deepEqual(result, { auditId: a.queued.auditId, status: 'COMPLETED' }, 'o Redis não recebe o dossiê');
  assert.equal(database.externalCalls.length, POINTS);
  const row = audit(a.queued.auditId);
  assert.equal(row.organization_id, ORG_A);
  assert.equal(row.target_keyword, a.queued.targetKeyword);
  assert.equal((row.battlefield_payload as { placeId: string }).placeId, PLACE);
  assert.deepEqual(database.rowsOf(ORG_B), before);
});

test('MT-08: job com o auditId trocado pelo de outra conta não executa nem marca falha', async () => {
  const before = [database.rowsOf(ORG_A), database.rowsOf(ORG_B)];
  for (const id of [a.queued.auditId, `${a.queued.auditId}-resume-1`, `${b.queued.auditId}-resume-x`, 'qualquer']) {
    const tampered = job({ auditId: b.queued.auditId }, id);
    assert.deepEqual(await processAuditJob(tampered), { skipped: true, reason: 'INVALID_JOB' }, id);
    await handleJobFailure(tampered, new Error('falha de teste'));
  }
  assert.deepEqual([database.rowsOf(ORG_A), database.rowsOf(ORG_B)], before);
  assert.deepEqual(database.externalCalls, []);
});

test('entrega duplicada que falha antes da reivindicação não derruba a execução em curso; a que está na fila vira falha', async () => {
  const lead = database.tables.gmn_leads.find(({ id }) => id === a.queued.lead.id)!;
  lead.place_id = 'ChIJ_DIVERGENTE'; // o banco responde, mas os dados não fecham: erro antes do claim
  const duplicated = job({ auditId: a.queued.auditId }, `${a.queued.auditId}-resume-1766000000000`);
  const failure = await processAuditJob(duplicated).then(() => null, (error: Error) => error);
  assert.match(String(failure?.message), /incompletos/);
  audit(a.queued.auditId).status = 'RUNNING_EXTRACTION';
  await handleJobFailure(duplicated, failure!);
  assert.equal(audit(a.queued.auditId).status, 'RUNNING_EXTRACTION');
  audit(a.queued.auditId).status = 'QUEUED';
  await handleJobFailure(duplicated, failure!);
  assert.equal(audit(a.queued.auditId).status, 'FAILED');
  assert.deepEqual(database.externalCalls, []);
});

test('MT-08: job sem auditoria válida, inexistente ou repetido termina sem nenhuma chamada paga', async () => {
  for (const data of [null, {}, { auditId: 'a-1' }, { auditId: { $ne: null } }]) {
    assert.deepEqual(await processAuditJob(job(data)), { skipped: true, reason: 'INVALID_JOB' });
  }
  assert.deepEqual(await processAuditJob(job({ auditId: uuid(9, 'c') })), { skipped: true, reason: 'AUDIT_NOT_FOUND' });
  assert.deepEqual(await processAuditJob(job({ auditId: a.completed.auditId })), { skipped: true, reason: 'AUDIT_NOT_QUEUED' });
  assert.deepEqual(database.externalCalls, []);
});

test('MT-09: as duas contas auditam a mesma empresa ao mesmo tempo, cada uma com a sua coleta e o seu histórico', async () => {
  // só a conta B tem uma rodada anterior desta empresa e palavra
  database.tables.gmn_battlefield_points = database.tables.gmn_battlefield_points.filter((row) => row.organization_id !== ORG_A);
  database.tables.gmn_battlefield_rounds = database.tables.gmn_battlefield_rounds.filter((row) => row.organization_id !== ORG_A);
  const results = await Promise.all([a, b].map(({ queued }) => processAuditJob(job({ auditId: queued.auditId }))));
  assert.deepEqual(results.map((result) => 'status' in result && result.status), ['COMPLETED', 'COMPLETED']);
  assert.equal(database.externalCalls.length, 2 * POINTS, 'nenhuma conta aproveita a coleta da outra');
  for (const [organizationId, { queued }] of [[ORG_A, a], [ORG_B, b]] as const) {
    const [round, ...others] = database.tables.gmn_battlefield_rounds.filter((row) => row.audit_id === queued.auditId);
    assert.equal(others.length, 0);
    assert.equal(round?.organization_id, organizationId);
    const points = database.tables.gmn_battlefield_points.filter((row) => row.round_id === round?.id);
    assert.ok(points.length === POINTS && points.every((row) => row.organization_id === organizationId));
  }
  const evolution = (audit(a.queued.auditId).battlefield_payload as { historicalEvolution: { hasPreviousRound: boolean } }).historicalEvolution;
  assert.equal(evolution.hasPreviousRound, false, 'a rodada da conta B não aparece no relatório da conta A');
});

test('falha do job marca só a auditoria dele, na conta dona da linha', async () => {
  const before = database.rowsOf(ORG_A);
  await handleJobFailure({ id: b.queued.auditId, data: { auditId: b.queued.auditId, organizationId: ORG_A } }, new Error('falha de teste'));
  assert.equal(audit(b.queued.auditId).status, 'FAILED');
  assert.deepEqual(database.rowsOf(ORG_A), before);
});

test('scopeForAudit devolve a conta da linha; auditoria inexistente não tem escopo', async () => {
  assert.equal((await scopeForAudit(a.queued.auditId))?.organizationId, ORG_A);
  assert.equal((await scopeForAudit(b.queued.auditId))?.organizationId, ORG_B);
  assert.equal(await scopeForAudit(uuid(9, 'c')), null);
});
