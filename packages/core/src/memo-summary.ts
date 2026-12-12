import type { AiMemoSummary } from "./ai-memo.js";
import type { ReconciliationResult } from "./reconciler.js";

export function buildAiMemoSummary(result: ReconciliationResult): AiMemoSummary {
  return {
    currency: result.currency,
    period: result.period,
    transactionCount: result.transactionCount,
    payoutCount: result.payoutCount,
    varianceCauseCount: result.varianceCauses.length,
    openingClearingBalanceCents: String(result.openingClearingBalanceCents),
    grossSalesCents: String(result.grossSalesCents),
    gatewayFeesCents: String(result.gatewayFeesCents),
    refundsCents: String(result.refundsCents),
    disputePrincipalCents: String(result.disputePrincipalCents),
    disputeFeesCents: String(result.disputeFeesCents),
    disputeReversalsCents: String(result.disputeReversalsCents),
    rollingReserveHoldCents: String(result.rollingReserveHoldCents),
    rollingReserveReleaseCents: String(result.rollingReserveReleaseCents),
    cutoverInTransitCents: String(result.cutoverInTransitCents),
    expectedPayoutNetCents: String(result.expectedPayoutNetCents),
    reportedPayoutNetCents: String(result.reportedPayoutNetCents),
    endingClearingBalanceCents: String(result.endingClearingBalanceCents),
    bankVarianceCents: result.bankWasProvided ? String(result.bankVarianceCents) : undefined,
  };
}
