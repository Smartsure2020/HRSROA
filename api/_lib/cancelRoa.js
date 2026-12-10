import { requireAuthenticatedBroker } from './auth.js';
import { loadSubmissionForBroker, writeCancellation } from './submissionRepo.js';
import { cancelDocumensoEnvelope, getDocumensoEnvelope } from './documensoClient.js';
import { refreshViaDocumenso } from './documensoSigning.js';
import { hasSigningEnvelope, signingProviderFor } from './signingLifecycle.js';
import { toClientView } from '../roa-submissions/get.js';
import { isSubmissionId } from '../../src/lib/roaSubmissionSnapshot.js';
import { CANCELLATION_REASONS, canCancelRoa } from '../../src/lib/roaCancellation.js';

function refusal(code, status = 409) {
  return Object.assign(new Error(code), { status });
}

async function observe(row, broker) {
  let envelope;
  try { envelope = await getDocumensoEnvelope(row.signing_envelope_id); }
  catch { throw refusal('cancellation_unverified', 503); }
  const status = String(envelope?.status || '').toUpperCase();
  if (status === 'COMPLETED') {
    // Preserve the signed record and retrieve its evidence; never withdraw a completion.
    await refreshViaDocumenso({ submissionId: row.id, row, broker }).catch(() => {});
    throw refusal('cancellation_completed');
  }
  return status;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const broker = await requireAuthenticatedBroker(req, res);
  if (!broker) return;
  const { submissionId, reason } = req.body || {};
  if (!isSubmissionId(submissionId)) return res.status(400).json({ error: 'Invalid submissionId' });
  if (typeof reason !== 'string' || !Object.prototype.hasOwnProperty.call(CANCELLATION_REASONS, reason)) {
    return res.status(400).json({ error: 'cancellation_reason_required' });
  }
  let row;
  try {
    row = await loadSubmissionForBroker(submissionId, broker);
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.status === 'completed' || row.completed_at) throw refusal('cancellation_completed');
    if (row.status === 'voided') return res.status(200).json({ ok: true, submission: toClientView(row) });
    if (!canCancelRoa(toClientView(row))) throw refusal('cancellation_not_allowed');

    let cancellation = row.signing_meta?.cancellation || {
      reason, requestedAt: new Date().toISOString(), requestedBy: broker.normalizedEmail,
    };
    if (hasSigningEnvelope(row)) {
      if (signingProviderFor(row) !== 'documenso') throw refusal('cancellation_provider_unsupported');
      let status = await observe(row, broker);
      if (status === 'DRAFT') throw refusal('cancellation_send_unconfirmed');
      if (!['PENDING', 'CANCELLED'].includes(status)) throw refusal('cancellation_not_allowed');
      row = await writeCancellation(row, broker, cancellation);
      if (!row) throw refusal('cancellation_changed');
      cancellation = row.signing_meta.cancellation;
      if (status === 'PENDING') {
        // A failed response is ambiguous. Only the subsequent provider read decides success.
        await cancelDocumensoEnvelope(row.signing_envelope_id, CANCELLATION_REASONS[cancellation.reason]).catch(() => {});
        status = await observe(row, broker);
      }
      if (status !== 'CANCELLED') throw refusal('cancellation_unverified', 503);
    } else if (row.status === 'awaiting_signature') {
      // Never infer that an ambiguous/in-flight send has no live envelope.
      throw refusal('cancellation_send_unconfirmed');
    }

    const updated = await writeCancellation(row, broker, {
      ...cancellation, confirmedAt: new Date().toISOString(),
    }, { confirmed: true });
    if (!updated) throw refusal('cancellation_changed');
    return res.status(200).json({ ok: true, submission: toClientView(updated) });
  } catch (err) {
    // Return fresh owner-scoped state so a completion race is visible immediately.
    const latest = await loadSubmissionForBroker(submissionId, broker).catch(() => null);
    return res.status(err?.status || 500).json({
      error: err?.status ? err.message : 'cancellation_unverified',
      submission: toClientView(latest),
    });
  }
}
