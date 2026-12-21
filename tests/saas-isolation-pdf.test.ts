import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { accountDependencies } from '../src/lib/accounts/store';
import { issueTenantScope, type TenantScope } from '../src/lib/accounts/tenant-scope';
import { buildPdfFileName, persistReportPdf } from '../src/lib/pdf/persist';
import { safeDownloadName } from '../src/lib/pdf/serve';
import { gmnRepository } from '../src/lib/supabase';
import { FAKE_SUPABASE_URL, FakePostgrest } from './helpers/fake-postgrest';
import { customerToken, InMemoryAccounts, INTERNAL_ORG, OPERATOR_EMAIL, ORG_A, ORG_B, requestWith, SAAS_ENV, SESSION_SECRET, USER_A, USER_B } from './helpers/saas-accounts-fixtures';
import { OPERATOR_USER_ID, operatorToken } from './helpers/session-tokens';
import { otherScope, testScope } from './helpers/tenant-scopes';
import { campaignOf, inputOf, seedTwoAccounts, uuid, type AccountData } from './helpers/two-accounts';

/* SaaS S2c — PDFs por conta (MT-21): da sessão até o arquivo, em disco e no bucket privado. Sem rede. */

const BUCKET = 'bucket-privado-de-teste';
const SAME_NAME = 'auditoria-gmn-mesma-empresa.pdf';
const internalScope = issueTenantScope(INTERNAL_ORG, OPERATOR_USER_ID);
const pdfOf = (owner: string): Buffer => Buffer.from(`%PDF-1.4 relatorio de ${owner}`);
const originalLog = console.log;
const original = { store: accountDependencies.store, env: { ...process.env } };
let database: FakePostgrest;
let root: string;
let a: AccountData;
let b: AccountData;
/** Objetos do bucket privado, pela chave; cada leitura fica em `database.externalCalls`. */
let objects: Map<string, Buffer>;

beforeEach(async () => {
  console.log = () => undefined;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'gmn-pdf-contas-'));
  objects = new Map();
  database = new FakePostgrest(async (url) => {
    const object = objects.get(decodeURIComponent(new URL(url).pathname).replace(`/storage/v1/object/${BUCKET}/`, ''));
    return object ? new Response(new Uint8Array(object)) : Response.json({ message: 'Object not found' }, { status: 400 });
  });
  Object.assign(process.env, SAAS_ENV, { GMN_PDF_OUTPUT_DIR: root });
  delete process.env.SUPABASE_PRIVATE_AUDIT_BUCKET;
  accountDependencies.store = new InMemoryAccounts();
  ({ a, b } = await seedTwoAccounts());
});
afterEach(async () => {
  console.log = originalLog;
  accountDependencies.store = original.store;
  database.restore();
  for (const key of [...Object.keys(SAAS_ENV), 'GMN_PDF_OUTPUT_DIR', 'SUPABASE_PRIVATE_AUDIT_BUCKET']) delete process.env[key];
  Object.assign(process.env, original.env);
  await fs.rm(root, { recursive: true, force: true });
});

/** Registra na auditoria o PDF que ela diz ter. */
function point(auditId: string, stored: string, pdfFileName = SAME_NAME): void {
  const row = database.tables.gmn_audits.find(({ id }) => id === auditId)!;
  row.diagrammer_payload = { ...(row.diagrammer_payload as object), auditId, pdfFileName, pdfStoragePath: stored };
}

async function download(token: string, auditId: string): Promise<{ readonly status: number; readonly text: string; readonly source: string | null }> {
  const { GET } = await import('../src/app/api/audit/[id]/pdf/route');
  const response = await GET(requestWith(token), { params: Promise.resolve({ id: auditId }) });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, text: await response.text(), source: response.headers.get('x-gmn-pdf-source') };
}

async function internalAudit(): Promise<string> {
  const campaign = campaignOf('c');
  const input = inputOf(uuid(5, 'c', 1), campaign);
  await gmnRepository.saveProspectingCampaign(internalScope, campaign);
  await gmnRepository.createAuditJob(internalScope, input);
  await gmnRepository.updateAuditProgress(internalScope, input.auditId, 'COMPLETED', 100, 'MAESTRO');
  return input.auditId;
}

test('MT-21: mesma empresa em duas contas gera arquivos em pastas próprias, com o UUID completo no nome', async () => {
  // Os 8 primeiros caracteres iguais eram o que bastava para dois arquivos se confundirem antes da S2.
  const ids = ['abcdef12-0000-4000-8000-00000000000a', 'abcdef12-0000-4000-8000-00000000000b'] as const;
  const names = ids.map((id) => buildPdfFileName('Clínica Exemplo', id));
  assert.ok(names[0] !== names[1] && names.every((name, i) => name.endsWith(`-${ids[i]}.pdf`)));

  const save = (scope: TenantScope, owner: string) => persistReportPdf({ scope, auditId: ids[0], pdfFileName: SAME_NAME, buffer: pdfOf(owner), outputDir: root });
  const [first, second] = [await save(testScope, 'A'), await save(otherScope, 'B')];
  assert.deepEqual([first.localPath, second.localPath], [path.join(root, ORG_A, SAME_NAME), path.join(root, ORG_B, SAME_NAME)]);
  assert.deepEqual([await fs.readFile(first.localPath), await fs.readFile(second.localPath)], [pdfOf('A'), pdfOf('B')]);

  const longest = buildPdfFileName('Nome de empresa muito comprido '.repeat(10), ids[0]).replace(/\.pdf$/, '-regenerado.pdf');
  assert.equal(safeDownloadName(longest), longest, 'o nome mais longo não é cortado no download');
});

test('MT-21: cada conta baixa o próprio arquivo; sumindo o dela, o de mesmo nome da outra conta não é servido', async () => {
  for (const [scope, account] of [[testScope, a], [otherScope, b]] as const) {
    const saved = await persistReportPdf({ scope, auditId: account.completed.auditId, pdfFileName: SAME_NAME, buffer: pdfOf(scope.organizationId), outputDir: root });
    point(account.completed.auditId, saved.localPath);
  }
  const [tokenA, tokenB] = [await customerToken(USER_A), await customerToken(USER_B)];
  assert.deepEqual(await download(tokenA, a.completed.auditId), { status: 200, text: pdfOf(ORG_A).toString(), source: 'local' });
  assert.deepEqual(await download(tokenB, b.completed.auditId), { status: 200, text: pdfOf(ORG_B).toString(), source: 'local' });
  assert.equal((await download(tokenA, b.completed.auditId)).status, 404);

  await fs.rm(path.join(root, ORG_A), { recursive: true });
  // Mesmo que a linha aponte para o arquivo da outra conta, ou para um caminho com `..`, só a pasta da própria conta é lida.
  for (const stored of [path.join(root, ORG_A, SAME_NAME), path.join(root, ORG_B, SAME_NAME), `${root}/${ORG_A}/../${ORG_B}/${SAME_NAME}`, `D:\\audits\\${ORG_B}\\${SAME_NAME}`]) {
    point(a.completed.auditId, stored);
    const answer = await download(tokenA, a.completed.auditId);
    assert.deepEqual([answer.status, answer.text.includes(ORG_B)], [404, false], stored);
  }
});

test('MT-21: arquivo anterior à S2 (solto na pasta) só é servido à conta interna', async () => {
  await fs.writeFile(path.join(root, SAME_NAME), pdfOf('historico'));
  const internalId = await internalAudit();
  for (const auditId of [internalId, a.completed.auditId]) point(auditId, path.join(root, SAME_NAME));
  assert.equal((await download(await customerToken(USER_A), a.completed.auditId)).status, 404);
  assert.deepEqual(await download(await operatorToken(OPERATOR_EMAIL, SESSION_SECRET), internalId), { status: 200, text: pdfOf('historico').toString(), source: 'local' });
});

test('MT-21: no bucket, a conta só pede chaves com o próprio identificador; a chave antiga é só da conta interna', async () => {
  process.env.SUPABASE_PRIVATE_AUDIT_BUCKET = BUCKET;
  const internalId = await internalAudit();
  for (const auditId of [internalId, a.completed.auditId]) {
    point(auditId, path.join(root, SAME_NAME));
    objects.set(`audits/${auditId}/${SAME_NAME}`, pdfOf('historico'));
  }
  const token = await customerToken(USER_A);
  assert.equal((await download(token, a.completed.auditId)).status, 404);
  assert.ok(database.externalCalls.length > 0);
  assert.deepEqual([...new Set(database.externalCalls)], [`${FAKE_SUPABASE_URL}/storage/v1/object/${BUCKET}/audits/${ORG_A}/${a.completed.auditId}/${SAME_NAME}`]);

  objects.set(`audits/${ORG_A}/${a.completed.auditId}/${SAME_NAME}`, pdfOf(ORG_A));
  assert.deepEqual(await download(token, a.completed.auditId), { status: 200, text: pdfOf(ORG_A).toString(), source: 'private-bucket' });
  assert.deepEqual(await download(await operatorToken(OPERATOR_EMAIL, SESSION_SECRET), internalId), { status: 200, text: pdfOf('historico').toString(), source: 'private-bucket' });
});
