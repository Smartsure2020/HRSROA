export const CANCELLATION_REASONS = {
  policy_not_accepted: 'Client did not accept the policy',
  client_requested: 'Client asked to withdraw',
  duplicate: 'Duplicate ROA',
  created_in_error: 'Created in error',
};

export function canCancelRoa(submission) {
  return Boolean(submission && !submission.completedAt && !submission.supersededBySubmissionId
    && ['submitted', 'signature_failed', 'awaiting_signature'].includes(submission.status));
}

export function cancellationErrorMessage(code) {
  const messages = {
    cancellation_completed: 'This ROA has already been signed and cannot be cancelled. Refresh My ROAs to see its signed record.',
    cancellation_not_allowed: 'This ROA cannot be cancelled in its current state. Refresh My ROAs and review the latest revision.',
    cancellation_send_unconfirmed: 'The signature request is still being prepared or its send is unconfirmed. Refresh My ROAs and try again. If this persists, contact HRS support.',
    cancellation_provider_unsupported: 'This request uses DocuSign. Ask HRS support to void it in DocuSign, then refresh My ROAs.',
    cancellation_unverified: 'Cancellation could not be confirmed. Reminders may still be active. Please retry; if this persists, contact HRS support.',
    cancellation_changed: 'The ROA changed while cancellation was processing. Refresh My ROAs and try again.',
    cancellation_reason_required: 'Please select a cancellation reason.',
  };
  return messages[code] || 'Cancellation could not be confirmed. Please retry or contact HRS support. Reminders may still be active.';
}
