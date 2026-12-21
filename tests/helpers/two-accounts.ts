import { buildReportFixture, buildReportFixtureLead } from '../../src/dev/report-fixture';
import type { TenantScope } from '../../src/lib/accounts/tenant-scope';
import { gmnRepository } from '../../src/lib/supabase';
import type { AuditRunInput, BattlefieldMetrics, DiagrammerOutput, ProspectingOutput } from '../../src/types/gmn';
import { otherScope, testScope } from './tenant-scopes';

/* Duas contas fictícias com a MESMA empresa e a MESMA palavra-chave: só o dono distingue uma da outra. */
export const PLACE = 'ChIJ_DUAS_CONTAS_0';
export const KEYWORD = 'dentista';

export interface AccountData {
  readonly scope: TenantScope;
  readonly campaign: ProspectingOutput;
  readonly completed: AuditRunInput;
  readonly queued: AuditRunInput;
  readonly round: BattlefieldMetrics;
}

export const uuid = (kind: number, owner: 'a' | 'b' | 'c', index = 0): string => `${kind}0000000-0000-4000-8000-0000000000${owner}${index.toString(16)}`;

export function campaignOf(owner: 'a' | 'b' | 'c'): ProspectingOutput {
  const campaignId = uuid(3, owner);
  const leads = Array.from({ length: 10 }, (_, i) =>
    buildReportFixtureLead({
      id: uuid(4, owner, i), campaignId, placeId: `ChIJ_DUAS_CONTAS_${i}`, businessName: `Empresa ${i} da conta ${owner}`, frontierRank: 11 + i,
      websiteStatus: 'MISSING', websiteUrl: null, provenance: { claimedByOwner: 'UNKNOWN', rating: 'COLLECTED', totalReviews: 'COLLECTED' },
    })
  );
  return { campaignId, city: `Cidade ${owner}`, stateCode: 'GO', nicheKeyword: KEYWORD, centerCoordinates: leads[0]!.coordinates, leads, executedAt: '2026-12-01T12:00:00.000Z' };
}

export const inputOf = (auditId: string, campaign: ProspectingOutput): AuditRunInput => ({
  auditId, lead: campaign.leads[0]!, targetKeyword: KEYWORD, interestCenter: campaign.leads[0]!.coordinates, gridZoom: '15z', gridStepMeters: 500,
});

export const roundOf = async (roundId: string): Promise<BattlefieldMetrics> => {
  const { battlefield } = await buildReportFixture({ dataStyle: 'phase4' });
  return { ...battlefield, roundId, placeId: PLACE, pureKeyword: KEYWORD, historicalEvolution: { ...battlefield.historicalEvolution, previousRoundId: null } };
};

async function seed(owner: 'a' | 'b', scope: TenantScope): Promise<AccountData> {
  const campaign = campaignOf(owner);
  const completed = inputOf(uuid(5, owner, 1), campaign);
  const queued = inputOf(uuid(5, owner, 2), campaign);
  const round = await roundOf(uuid(6, owner));
  await gmnRepository.saveProspectingCampaign(scope, campaign);
  await gmnRepository.createAuditJob(scope, completed);
  await gmnRepository.createAuditJob(scope, queued);
  await gmnRepository.saveBattlefieldRound(scope, completed.auditId, completed.lead.id, round);
  const diagrammer = { auditId: completed.auditId, pdfFileName: `relatorio-${owner}.pdf`, pdfStoragePath: '', pdfDownloadUrl: '', pageCount: 1, fileSizeBytes: 1, generatedAt: '2026-12-01T12:00:00.000Z' };
  await gmnRepository.updateAuditProgress(scope, completed.auditId, 'COMPLETED', 100, 'MAESTRO', { battlefield: round, diagrammer: diagrammer as DiagrammerOutput });
  return { scope, campaign, completed, queued, round };
}

export const seedTwoAccounts = async (): Promise<{ readonly a: AccountData; readonly b: AccountData }> => ({ a: await seed('a', testScope), b: await seed('b', otherScope) });
