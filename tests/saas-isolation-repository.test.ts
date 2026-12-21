import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { DiagrammerOutput } from '../src/types/gmn';
import { GmnRepository, gmnRepository } from '../src/lib/supabase';
import { FakePostgrest, type RecordedRequest } from './helpers/fake-postgrest';
import { ORG_A, ORG_B } from './helpers/saas-accounts-fixtures';
import { otherScope, testScope } from './helpers/tenant-scopes';
import { campaignOf, inputOf, KEYWORD, PLACE, roundOf, seedTwoAccounts, uuid, type AccountData } from './helpers/two-accounts';

/* SaaS S2b — o repositório com duas contas (MT-01, MT-02, MT-09, MT-11, MT-20). O cliente do banco é o real; só a rede é falsa. */

const originalLog = console.log;
let database: FakePostgrest;
let a: AccountData;
let b: AccountData;

beforeEach(async () => {
  console.log = () => undefined;
  database = new FakePostgrest();
  ({ a, b } = await seedTwoAccounts());
  database.requests.length = 0;
});
afterEach(() => {
  console.log = originalLog;
  database.restore();
  assert.deepEqual(database.externalCalls, []);
});
after(() => { console.log = originalLog; });

const idsOf = (rows: unknown): string[] => (rows as { id: string }[]).map(({ id }) => id).sort();
const NEW_ID = uuid(7, 'c');
const pdf = { pdfFileName: 'novo.pdf', pdfStoragePath: 'novo', pdfDownloadUrl: 'novo' } as DiagrammerOutput;

interface Probe {
  /** Executa como a conta A, sobre os recursos de `target`. */
  readonly run: (target: AccountData) => Promise<unknown>;
  /** O que A recebe com os recursos da própria conta e com os da conta B (`rejects` = erro). */
  readonly own: (result: never) => void;
  readonly foreign: ((result: never) => void) | 'rejects';
}
const isNull = (result: unknown): void => assert.equal(result, null);
const isFalse = (result: unknown): void => assert.equal(result, false);
const isTrue = (result: unknown): void => assert.equal(result, true);
const exists = (result: unknown): void => assert.ok(result);
const nothing = (result: unknown): void => assert.equal(result, undefined);

const seenOf = (auditId: string): { status: string; updatedAt: string } => {
  const row = database.tables.gmn_audits.find(({ id }) => id === auditId)!;
  return { status: String(row.status), updatedAt: String(row.updated_at) };
};

/** Um caso por função pública. Função nova sem caso aqui faz a varredura falhar. */
const PROBES: Record<string, Probe> = {
  saveProspectingCampaign: { run: ({ campaign }) => gmnRepository.saveProspectingCampaign(testScope, { ...campaignOf('c'), leads: campaignOf('c').leads.map((lead, i) => (campaign === b.campaign && i === 0 ? { ...lead, id: b.campaign.leads[0]!.id } : lead)) }), own: nothing, foreign: 'rejects' },
  listRecentAuditActivity: { run: () => gmnRepository.listRecentAuditActivity(testScope), own: (rows) => assert.deepEqual(idsOf(rows), [a.completed.auditId, a.queued.auditId]), foreign: (rows) => assert.deepEqual(idsOf(rows), [a.completed.auditId, a.queued.auditId]) },
  listRecentCampaigns: { run: () => gmnRepository.listRecentCampaigns(testScope), own: (rows) => assert.deepEqual(idsOf(rows), [a.campaign.campaignId]), foreign: (rows) => assert.deepEqual(idsOf(rows), [a.campaign.campaignId]) },
  getCampaignWithLeads: { run: ({ campaign }) => gmnRepository.getCampaignWithLeads(testScope, campaign.campaignId), own: (found: { leads: unknown[] }) => assert.equal(found.leads.length, 10), foreign: isNull },
  getLeadById: { run: ({ campaign }) => gmnRepository.getLeadById(testScope, campaign.leads[0]!.id), own: exists, foreign: isNull },
  getBattlefieldRoundCandidates: { run: () => gmnRepository.getBattlefieldRoundCandidates(testScope, PLACE, KEYWORD), own: (rows: { roundId: string }[]) => assert.deepEqual(rows.map(({ roundId }) => roundId), [a.round.roundId]), foreign: (rows: { roundId: string }[]) => assert.deepEqual(rows.map(({ roundId }) => roundId), [a.round.roundId]) },
  saveBattlefieldRound: { run: async ({ queued }) => gmnRepository.saveBattlefieldRound(testScope, queued.auditId, queued.lead.id, await roundOf(NEW_ID)), own: nothing, foreign: 'rejects' },
  createAuditJob: { run: ({ campaign }) => gmnRepository.createAuditJob(testScope, inputOf(NEW_ID, campaign)), own: nothing, foreign: 'rejects' },
  updateAuditProgress: { run: ({ queued }) => gmnRepository.updateAuditProgress(testScope, queued.auditId, 'RUNNING_REVIEWER', 80, 'REVIEWER'), own: nothing, foreign: 'rejects' },
  claimAudit: { run: ({ queued }) => gmnRepository.claimAudit(testScope, queued.auditId), own: isTrue, foreign: isFalse },
  requeueAuditForResume: { run: async (target) => { await gmnRepository.claimAudit(target.scope, target.queued.auditId); return gmnRepository.requeueAuditForResume(testScope, target.queued.auditId, seenOf(target.queued.auditId)); }, own: isTrue, foreign: isFalse },
  listAuditsForLeadKeyword: { run: () => gmnRepository.listAuditsForLeadKeyword(testScope, PLACE, KEYWORD), own: (rows) => assert.deepEqual(idsOf(rows), [a.completed.auditId, a.queued.auditId]), foreign: (rows) => assert.deepEqual(idsOf(rows), [a.completed.auditId, a.queued.auditId]) },
  getAuditRunInput: { run: ({ queued }) => gmnRepository.getAuditRunInput(testScope, queued.auditId), own: (input: { lead: { id: string } }) => assert.equal(input.lead.id, a.queued.lead.id), foreign: isNull },
  failUnclaimedAudit: { run: ({ queued }) => gmnRepository.failUnclaimedAudit(testScope, queued.auditId, 'falha de teste'), own: isTrue, foreign: isFalse },
  markAuditFailed: { run: ({ queued }) => gmnRepository.markAuditFailed(testScope, queued.auditId, 'falha de teste'), own: nothing, foreign: 'rejects' },
  getAuditState: { run: ({ completed }) => gmnRepository.getAuditState(testScope, completed.auditId), own: exists, foreign: isNull },
  getAuditForReport: { run: ({ completed }) => gmnRepository.getAuditForReport(testScope, completed.auditId), own: exists, foreign: isNull },
  getCampaignSummary: { run: ({ campaign }) => gmnRepository.getCampaignSummary(testScope, campaign.campaignId), own: exists, foreign: isNull },
  saveRegeneratedPdf: { run: ({ completed }) => gmnRepository.saveRegeneratedPdf(testScope, completed.auditId, pdf), own: nothing, foreign: 'rejects' },
  getLatestCompletedAudits: { run: () => gmnRepository.getLatestCompletedAudits(testScope, [PLACE], KEYWORD), own: (found) => assert.ok(JSON.stringify(found).includes(a.completed.auditId) && !JSON.stringify(found).includes(b.completed.auditId)), foreign: (found) => assert.ok(!JSON.stringify(found).includes(b.completed.auditId)) },
};

/** Toda leitura e escrita filtra pela conta, e toda linha gravada leva a conta. */
function assertScoped(requests: readonly RecordedRequest[], organizationId: string, name: string): void {
  assert.ok(requests.length > 0, `${name}: nenhuma consulta`);
  for (const { method, table, filters, rows } of requests) {
    const where = `${name}: ${method} ${table}`;
    if (method === 'POST') assert.ok(rows.length > 0 && rows.every((row) => row.organization_id === organizationId), where);
    else assert.deepEqual(filters.filter(({ column }) => column === 'organization_id'), [{ column: 'organization_id', operator: 'eq', value: organizationId }], where);
  }
}

test('MT-11: toda função pública do repositório tem um caso de duas contas', () => {
  const methods = Object.getOwnPropertyNames(GmnRepository.prototype).filter((name) => name !== 'constructor');
  assert.deepEqual(Object.keys(PROBES).sort(), methods.sort());
});

for (const [name, probe] of Object.entries(PROBES)) {
  test(`MT-01/MT-02: ${name} atende a própria conta e não lê nem altera a outra`, async () => {
    const before = database.rowsOf(ORG_B);
    probe.own((await probe.run(a)) as never);
    assertScoped(database.requests, ORG_A, name);
    assert.deepEqual(database.rowsOf(ORG_B), before, `${name}: com recursos próprios, a outra conta não muda`);
  });

  test(`MT-02: ${name} com recursos de outra conta`, async () => {
    if (name === 'requeueAuditForResume') await gmnRepository.claimAudit(otherScope, b.queued.auditId);
    database.requests.length = 0;
    const before = database.rowsOf(ORG_B);
    if (probe.foreign === 'rejects') await assert.rejects(probe.run(b));
    else probe.foreign((await probe.run(b)) as never);
    assertScoped(database.requests.filter((_, index) => name !== 'requeueAuditForResume' || index > 0), ORG_A, name);
    assert.deepEqual(database.rowsOf(ORG_B), before, `${name}: a outra conta não muda`);
  });
}

test('falha ao gravar os leads desfaz só a campanha da própria conta', async () => {
  const campaign = campaignOf('c');
  const leads = campaign.leads.map((lead, index) => (index === 3 ? { ...lead, id: b.campaign.leads[3]!.id } : lead));
  await assert.rejects(gmnRepository.saveProspectingCampaign(testScope, { ...campaign, leads }), /leads de fronteira/);
  assert.deepEqual(database.tables.prospecting_campaigns.map(({ id }) => id), [a.campaign.campaignId, b.campaign.campaignId]);
});

test('falha ao gravar os 49 pontos desfaz só a rodada, com o filtro da conta', async () => {
  const round = await roundOf(NEW_ID);
  const [first] = round.points;
  await assert.rejects(gmnRepository.saveBattlefieldRound(testScope, a.queued.auditId, a.queued.lead.id, { ...round, points: [first!, first!] }), /49 pontos/);
  assert.equal(database.requests.at(-1)?.method, 'DELETE');
  assertScoped(database.requests, ORG_A, 'limpeza da rodada');
  assert.deepEqual(database.tables.gmn_battlefield_rounds.map(({ id }) => id), [a.round.roundId, b.round.roundId]);
});

test('retomada: quem leu um estado que já mudou não devolve a auditoria para a fila', async () => {
  const { auditId } = a.queued;
  await gmnRepository.markAuditFailed(testScope, auditId, 'falha de teste');
  const seen = seenOf(auditId);
  assert.equal(await gmnRepository.requeueAuditForResume(testScope, auditId, seen), true);
  await gmnRepository.claimAudit(testScope, auditId);
  assert.equal(await gmnRepository.requeueAuditForResume(testScope, auditId, seen), false, 'a segunda retomada não derruba a execução em curso');
  const running = seenOf(auditId);
  assert.equal(await gmnRepository.requeueAuditForResume(testScope, auditId, { ...running, updatedAt: '2020-01-01T00:00:00.000Z' }), false, 'a execução deu sinal depois da leitura');
  assert.equal(seenOf(auditId).status, 'RUNNING_EXTRACTION');
});

test('dedupe: a auditoria da mesma palavra é encontrada mesmo atrás de dezenas de outras da mesma empresa', async () => {
  const [oldest] = database.tables.gmn_audits.filter(({ id }) => id === a.queued.auditId);
  oldest!.created_at = '2026-01-01T00:00:00.000Z';
  for (let i = 0; i < 40; i++) await gmnRepository.createAuditJob(testScope, { ...a.queued, auditId: randomUUID(), targetKeyword: `outra palavra ${i}` });
  const found = await gmnRepository.listAuditsForLeadKeyword(testScope, PLACE, KEYWORD.toUpperCase());
  assert.deepEqual(found.map(({ id, hasBattlefield }) => [id, hasBattlefield]).sort(), [[a.completed.auditId, true], [a.queued.auditId, false]].sort());
});

test('MT-09: a rodada anterior de outra conta nunca vira base de comparação', async () => {
  database.tables.gmn_battlefield_rounds = database.tables.gmn_battlefield_rounds.filter((row) => row.organization_id !== ORG_A);
  assert.deepEqual(await gmnRepository.getBattlefieldRoundCandidates(testScope, PLACE, KEYWORD), []);
  assert.equal((await gmnRepository.getBattlefieldRoundCandidates(otherScope, PLACE, KEYWORD)).length, 1);
});

test('rodadas anteriores indisponíveis não derrubam a auditoria (a coleta paga já terminou)', async () => {
  const fetchWithDatabase = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ code: 'XX000', message: 'banco fora do ar', details: null, hint: null }, { status: 400 })) as typeof fetch;
  try {
    assert.deepEqual(await gmnRepository.getBattlefieldRoundCandidates(testScope, PLACE, KEYWORD), []);
    await assert.rejects(gmnRepository.getLeadById(testScope, a.campaign.leads[0]!.id), /Falha ao consultar lead/, 'erro do banco não vira "não existe"');
  } finally {
    globalThis.fetch = fetchWithDatabase;
  }
});

test('a procedência dos campos do lead sobrevive ao banco; lead antigo volta sem ela', async () => {
  const leadId = a.campaign.leads[0]!.id;
  assert.deepEqual((await gmnRepository.getLeadById(testScope, leadId))?.provenance, a.campaign.leads[0]!.provenance);
  for (const stored of [null, { claimedByOwner: 'INVENTADO' }]) {
    database.tables.gmn_leads.find(({ id }) => id === leadId)!.field_provenance = stored;
    assert.equal((await gmnRepository.getLeadById(testScope, leadId))?.provenance, undefined);
  }
});
