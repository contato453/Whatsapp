import type { Complaint, ComplaintRun } from "@azvchat/database";
import type {
  ComplaintArea,
  ComplaintDto,
  ComplaintFailureReason,
  ComplaintImpact,
  ComplaintReviewStatus,
  ComplaintRunDto,
  ComplaintRunKind,
  ComplaintRunStatus,
  ComplaintSeverity,
  ComplaintSituation,
} from "@azvchat/shared";

export const complaintInclude = {
  reviewedBy: { select: { name: true } },
  conversation: { select: { instance: { select: { name: true } } } },
} as const;

export type ComplaintRow = Complaint & {
  reviewedBy: { name: string } | null;
  conversation: { instance: { name: string } | null } | null;
};

/** `companyKey` vai junto só no servidor: é a chave do ranking de empresas. */
export function serializeComplaint(row: ComplaintRow): ComplaintDto & { companyKey: string } {
  return {
    id: row.id,
    area: row.area as ComplaintArea,
    areaUncertain: row.areaUncertain,
    severity: row.severity as ComplaintSeverity,
    impact: row.impact as ComplaintImpact,
    situation: row.situation as ComplaintSituation,
    reviewStatus: row.reviewStatus as ComplaintReviewStatus,
    reviewNote: row.reviewNote,
    reviewedByName: row.reviewedBy?.name ?? null,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    companyKey: row.companyKey,
    companyName: row.companyName,
    complainantName: row.complainantName,
    reason: row.reason,
    excerpt: row.excerpt,
    handledByName: row.handledByName,
    outcome: row.outcome,
    repeatCount: row.repeatCount,
    fromAudio: row.fromAudio,
    occurredAt: row.occurredAt.toISOString(),
    conversationId: row.conversationId,
    instanceName: row.conversation?.instance?.name ?? null,
  };
}

export function serializeComplaintRun(run: ComplaintRun): ComplaintRunDto {
  return {
    id: run.id,
    kind: run.kind as ComplaintRunKind,
    status: run.status as ComplaintRunStatus,
    failureReason: run.failureReason as ComplaintFailureReason | null,
    periodFrom: run.periodFrom.toISOString(),
    periodTo: run.periodTo.toISOString(),
    conversationCount: run.conversationCount,
    processedCount: run.processedCount,
    failedCount: run.failedCount,
    complaintCount: run.complaintCount,
    costMicros: run.costMicros,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
  };
}
