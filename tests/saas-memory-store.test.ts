import assert from 'node:assert/strict';
import test from 'node:test';
import { gmnRepository } from '../src/lib/supabase';
import { FakePostgrest } from './helpers/fake-postgrest';
import { otherScope, testScope } from './helpers/tenant-scopes';
import { campaignOf } from './helpers/two-accounts';

/* Arquivo próprio porque o cliente do banco, uma vez criado, vale para o processo inteiro. */
test('MT-20: a memória é separada por conta e, com o banco configurado, nunca é lida nem gravada', async () => {
  const originalLog = console.log;
  console.log = () => undefined;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const local = campaignOf('a');
  const leadId = local.leads[0]!.id;
  await gmnRepository.saveProspectingCampaign(testScope, local);
  assert.ok(await gmnRepository.getLeadById(testScope, leadId));
  assert.equal(await gmnRepository.getLeadById(otherScope, leadId), null);
  assert.equal(await gmnRepository.getCampaignSummary(otherScope, local.campaignId), null);

  const database = new FakePostgrest();
  try {
    assert.equal(await gmnRepository.getLeadById(testScope, leadId), null, 'o que só está na memória não existe para quem usa o banco');
    assert.equal(await gmnRepository.getCampaignSummary(testScope, local.campaignId), null);
    assert.deepEqual(await gmnRepository.listRecentCampaigns(testScope), []);
    const stored = campaignOf('b');
    await gmnRepository.saveProspectingCampaign(otherScope, stored);
    database.tables.gmn_leads = [];
    assert.equal(await gmnRepository.getLeadById(otherScope, stored.leads[0]!.id), null, 'nada do banco fica guardado no processo');
  } finally {
    database.restore();
    console.log = originalLog;
  }
});
