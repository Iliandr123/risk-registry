import {
  ifVisible, type Api, type Proposal, type ProposalDetails, type ProposalOccurrenceSet, type PublishedRisk,
  type RiskHistory, type RiskOccurrencePage,
} from "./api";

export type Selection = { riskId: string; versionId?: string };
export type Card =
  { proposal: ProposalDetails | null; currentDraft: Proposal | null; history: RiskHistory | null;
    proposalOccurrences: ProposalOccurrenceSet | null; published: PublishedRisk | null;
    occurrences: RiskOccurrencePage | null };

export async function readCard(api: Api, { riskId, versionId }: Selection): Promise<Card> {
  const [published, currentDraft, history, proposal] = await Promise.all([
    ifVisible(api.risk(riskId)), versionId === undefined ? ifVisible(api.draft(riskId)) : null,
    versionId === undefined ? ifVisible(api.history(riskId)) : null,
    versionId === undefined ? null : ifVisible(api.proposal({ riskId, versionId })),
  ]);
  const [proposalOccurrences, occurrences] = await Promise.all([
    proposal?.kind === "FIRST" && proposal.editableFields ? api.proposalOccurrences(proposal) : null,
    published && (versionId === undefined || proposal?.kind === "EDIT") ? api.occurrences(riskId) : null,
  ]);
  return { proposal, currentDraft, history, proposalOccurrences, published, occurrences };
}
