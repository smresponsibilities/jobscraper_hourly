/** Read-only dispatch audit. A recorded receipt is a review candidate, not independent proof. */
export type EvidenceVerdict = 'recorded_receipt_review' | 'uncertain_dispatch' | 'malformed_payload' | 'no_dispatch_evidence';

export function classifyDispatchEvidence(raw: string | null): EvidenceVerdict {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'malformed_payload';
    payload = parsed as Record<string, unknown>;
  } catch { return 'malformed_payload'; }
  const receipt = payload.receipt;
  if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
    const value = receipt as Record<string, unknown>;
    if (typeof value.verifiedAt === 'string' && Number.isFinite(Date.parse(value.verifiedAt)) &&
        (typeof value.applicationId === 'string' && value.applicationId.trim() ||
         typeof value.emailConfirmationId === 'string' && value.emailConfirmationId.trim() ||
         typeof value.text === 'string' && /\b(?:application (?:was |has been )?(?:received|submitted)|thank(?:s| you) for applying)\b/i.test(value.text))) {
      return 'recorded_receipt_review';
    }
  }
  if (payload.submissionAttempted === true || payload.submissionPhase === 'q02_dispatch_sent' ||
      payload.reasonCode === 'AMBIGUOUS_DISPATCH' || payload.reason === 'q02_dispatch_unconfirmed') {
    return 'uncertain_dispatch';
  }
  return 'no_dispatch_evidence';
}
