import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeMockSupabase } from './testUtils/mockSupabase.js';
import { makeFakeDocumenso } from './testUtils/fakeDocumenso.js';
import { TEST_TOKENS } from './testUtils/testJwt.js';
import { generateSubmissionId } from '../src/lib/roaSubmissionSnapshot.js';
import { canCancelRoa } from '../src/lib/roaCancellation.js';
import { canOfferSignatureReminder } from '../src/lib/signatureReminder.js';
import { revisionStateLabel } from '../src/lib/roaAmendment.js';

const mock = makeMockSupabase();
vi.mock('@supabase/supabase-js', () => ({ createClient: () => mock.client }));
const route = (await import('../api/send-for-signature.js')).default;
const reminder = (await import('../api/roa-submissions/send-reminder.js')).default;
const send = (await import('../api/roa-submissions/send-for-signature.js')).default;
const { reserveSigningSlot } = await import('../api/_lib/submissionRepo.js');
const { _resetServerSupabaseForTests } = await import('../api/_lib/supabaseServer.js');
const broker = { normalizedEmail: 'andrew@hrsinsurance.co.za', email: 'andrew@hrsinsurance.co.za' };
let fake;
let id;
const envId = 'env-cancel';
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
function res() {
  return { statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
async function cancel({ token = TEST_TOKENS.andrew, method = 'POST', reason = 'policy_not_accepted', submissionId = id } = {}) {
  const result = res();
  await route({ method, query: { operation: 'cancel-roa' }, headers: token ? { authorization: `Bearer ${token}` } : {}, body: { submissionId, reason } }, result);
  return result;
}
const current = () => mock.fixtures.getRow(id);
const cancels = () => fake.callsTo('POST', '/envelope/cancel');
const isCancel = call => call.path === '/envelope/cancel';
const isGet = call => call.method === 'GET' && call.path === `/envelope/${envId}`;

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', 'https://project.supabase.co');
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-test');
  vi.stubEnv('DOCUMENSO_BASE_URL', 'https://sign.example.test');
  vi.stubEnv('DOCUMENSO_API_TOKEN', 'api-test');
  _resetServerSupabaseForTests();
  mock.fixtures.reset();
  mock.fixtures.addAuthUser(TEST_TOKENS.andrew, { id: 'user-andrew', email: broker.email });
  mock.fixtures.addAuthUser(TEST_TOKENS.werner, { id: 'user-werner', email: 'werner@hrsinsurance.co.za' });
  id = generateSubmissionId();
  mock.fixtures.insertRow({ id, advisor_email: broker.email, status: 'awaiting_signature', roa_type: 'Personal',
    snapshot_json: { firstName: 'Jane', surname: 'Doe', email: 'client@example.test' },
    signing_provider: 'documenso', signing_envelope_id: envId, signing_status: 'pending',
    signing_meta: { externalId: id }, pdf_storage_path: `${id}/canonical.pdf` });
  mock.fixtures.putStorage(`${id}/canonical.pdf`, Buffer.from('%PDF-original-kept'));
  fake = makeFakeDocumenso();
  fake.seedEnvelope({ id: envId, externalId: id });
  vi.spyOn(global, 'fetch').mockImplementation((...args) => fake.fetch(...args));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('Cancel ROA', () => {
  it('cancels at the provider, retains history, records who/why/when and stops reminders', async () => {
    fake.signRecipient(envId, 1);
    const result = await cancel();
    expect(result.statusCode).toBe(200);
    expect(result.headers['Cache-Control']).toBe('private, no-store');
    expect(fake.envelope(envId)).toMatchObject({ status: 'CANCELLED', deleted: false });
    expect(fake.envelope(envId).recipients[0].signingStatus).toBe('SIGNED');
    expect(fake.callsTo('POST', '/envelope/delete')).toHaveLength(0);
    expect(cancels()[0].body).toEqual({ envelopeId: envId, reason: 'Client did not accept the policy' });
    expect(current()).toMatchObject({ status: 'voided', pdf_storage_path: `${id}/canonical.pdf`, signing_envelope_id: envId });
    expect(current().signing_meta.cancellation).toMatchObject({ reason: 'policy_not_accepted', requestedBy: broker.email, confirmedAt: expect.any(String) });
    expect(result.body.submission).not.toHaveProperty('snapshot_json');
    expect(revisionStateLabel(result.body.submission)).toBe('Cancelled');
    expect(canOfferSignatureReminder(result.body.submission)).toBe(false);
    expect(canCancelRoa(result.body.submission)).toBe(false);
    const reminded = res();
    await reminder({ method: 'POST', headers: { authorization: `Bearer ${TEST_TOKENS.andrew}` }, body: { submissionId: id } }, reminded);
    expect(reminded.statusCode).toBe(409);
    expect(fake.callsTo('POST', '/envelope/redistribute')).toHaveLength(0);
  });

  it('is idempotent without rewriting the original reason', async () => {
    await cancel();
    const before = structuredClone(current());
    expect((await cancel({ reason: 'duplicate' })).statusCode).toBe(200);
    expect(cancels()).toHaveLength(1);
    expect(current()).toEqual(before);
  });

  it.each(['submitted', 'signature_failed'])('cancels unsent %s and prevents a later send reservation', async status => {
    mock.fixtures.putRow(id, { status, signing_envelope_id: null });
    expect((await cancel()).statusCode).toBe(200);
    expect(fake.calls).toHaveLength(0);
    expect((await reserveSigningSlot(id, broker, 'documenso')).reserved).toBe(false);
  });

  it('does not cancel an unsent record if sending reserves it first', async () => {
    mock.fixtures.putRow(id, { status: 'submitted', signing_envelope_id: null });
    mock.fixtures.onUpdate(patch => patch.status === 'voided', () => {
      mock.fixtures.putRow(id, { status: 'awaiting_signature' });
    });
    expect((await cancel()).statusCode).toBe(409);
    expect(current().status).toBe('awaiting_signature');
  });

  it.each([
    [{ token: null }, 401], [{ token: TEST_TOKENS.werner }, 404],
    [{ method: 'GET' }, 405], [{ submissionId: 'bad-id' }, 400],
    [{ reason: '' }, 400], [{ reason: '__proto__' }, 400],
  ])('rejects unauthorised or invalid requests %j', async (options, status) => {
    expect((await cancel(options)).statusCode).toBe(status);
    expect(fake.calls).toHaveLength(0);
    expect(current().status).toBe('awaiting_signature');
  });

  it.each(['completed', 'declined', 'expired'])('protects terminal %s records', async status => {
    mock.fixtures.putRow(id, { status });
    expect((await cancel()).statusCode).toBe(409);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses legacy DocuSign, superseded and unconfirmed sends', async () => {
    mock.fixtures.putRow(id, { signing_provider: 'docusign' });
    expect((await cancel()).body.error).toBe('cancellation_provider_unsupported');
    mock.fixtures.putRow(id, { signing_provider: 'documenso', superseded_by_submission_id: generateSubmissionId() });
    expect((await cancel()).body.error).toBe('cancellation_not_allowed');
    mock.fixtures.putRow(id, { superseded_by_submission_id: null, signing_envelope_id: null });
    expect((await cancel()).body.error).toBe('cancellation_send_unconfirmed');
    expect(fake.calls).toHaveLength(0);
  });

  it('protects a provider completion not yet stored locally', async () => {
    fake.complete(envId);
    expect((await cancel()).body.error).toBe('cancellation_completed');
    expect(current().status).toBe('completed');
    expect(cancels()).toHaveLength(0);
  });

  it('preserves completion racing the provider cancellation', async () => {
    fake.override(isCancel, () => { fake.complete(envId); return response({ error: 'already completed' }, 400); });
    expect((await cancel()).body.error).toBe('cancellation_completed');
    expect(current().status).toBe('completed');
    expect(fake.envelope(envId).deleted).toBe(false);
  });

  it('does not overwrite a concurrent database completion', async () => {
    mock.fixtures.onUpdate(patch => patch.status === 'voided', () => {
      mock.fixtures.putRow(id, { status: 'completed', completed_at: '2026-12-10T08:00:00Z' });
    });
    expect((await cancel()).statusCode).toBe(409);
    expect(current().status).toBe('completed');
  });

  it('accepts cancellation after a lost response only when GET verifies it', async () => {
    fake.override(isCancel, () => { fake.envelope(envId).status = 'CANCELLED'; throw new Error('timeout'); });
    expect((await cancel()).statusCode).toBe(200);
    expect(current().status).toBe('voided');
  });

  it('does not report success for a 2xx that leaves the envelope pending', async () => {
    fake.override(isCancel, () => response({ success: true }));
    expect((await cancel()).statusCode).toBe(503);
    expect(current().status).toBe('awaiting_signature');
    expect(current().signing_meta.cancellation.confirmedAt).toBeUndefined();
    expect((await cancel()).statusCode).toBe(200);
  });

  it('does not treat a missing envelope as proof of cancellation', async () => {
    fake.envelope(envId).deleted = true;
    expect((await cancel()).statusCode).toBe(503);
    expect(current().status).toBe('awaiting_signature');
    expect(cancels()).toHaveLength(0);
  });

  it('keeps a recoverable intent when verification is unavailable', async () => {
    fake.override(isCancel, () => {
      fake.envelope(envId).status = 'CANCELLED';
      fake.override(isGet, () => response({}, 503));
      return response({ success: true });
    });
    expect((await cancel()).statusCode).toBe(503);
    expect(current().status).toBe('awaiting_signature');
    expect((await cancel()).statusCode).toBe(200);
    expect(cancels()).toHaveLength(1);
  });

  it('recovers after local finalisation fails without cancelling twice', async () => {
    mock.fixtures.onUpdate(patch => patch.status === 'voided', () => ({ error: { message: 'db unavailable' } }));
    expect((await cancel()).statusCode).toBe(500);
    expect(fake.envelope(envId).status).toBe('CANCELLED');
    expect((await cancel()).statusCode).toBe(200);
    expect(cancels()).toHaveLength(1);
  });

  it('leaves an unfinished provider draft untouched', async () => {
    fake.envelope(envId).status = 'DRAFT';
    expect((await cancel()).body.error).toBe('cancellation_send_unconfirmed');
    expect(cancels()).toHaveLength(0);
  });

  it('rejects sending a cancelled amendment before touching its predecessor', async () => {
    mock.fixtures.putRow(id, { status: 'voided', signing_envelope_id: null, supersedes_submission_id: generateSubmissionId() });
    const result = res();
    await send({ method: 'POST', headers: { authorization: `Bearer ${TEST_TOKENS.andrew}` }, body: { submissionId: id } }, result);
    expect(result.statusCode).toBe(409);
    expect(result.body.error).toBe('submission_cancelled');
    expect(fake.calls).toHaveLength(0);
  });

  it('blocks manual reminders while a cancellation is unconfirmed', async () => {
    fake.override(isCancel, () => response({ success: true }));
    expect((await cancel()).statusCode).toBe(503);
    const result = res();
    await reminder({ method: 'POST', headers: { authorization: `Bearer ${TEST_TOKENS.andrew}` }, body: { submissionId: id } }, result);
    expect(result.statusCode).toBe(409);
    expect(result.body.error).toBe('cancellation_requested');
    expect(fake.callsTo('POST', '/envelope/redistribute')).toHaveLength(0);
  });

  it('keeps the cancellation audit when an earlier reminder finishes in another tab', async () => {
    // Interleave after the reminder builds its metadata, just before its write lands.
    mock.fixtures.onUpdate(patch => Boolean(patch.signing_meta?.lastReminderAt), () => {
      fake.envelope(envId).status = 'CANCELLED';
      mock.fixtures.putRow(id, { status: 'voided', signing_meta: { externalId: id, cancellation: {
        reason: 'policy_not_accepted', requestedBy: broker.email, confirmedAt: '2026-12-10T08:00:00Z',
      } } });
    });
    const result = res();
    await reminder({ method: 'POST', headers: { authorization: `Bearer ${TEST_TOKENS.andrew}` }, body: { submissionId: id } }, result);
    expect(current().status).toBe('voided');
    expect(current().signing_meta.cancellation).toMatchObject({ reason: 'policy_not_accepted', confirmedAt: expect.any(String) });
    expect(result.body.submission.status).toBe('voided');
  });

  it('converges on one cancelled record when two requests run concurrently', async () => {
    const results = await Promise.all([cancel(), cancel()]);
    expect(results.every(result => result.statusCode === 200)).toBe(true);
    expect(current().status).toBe('voided');
    expect(fake.envelope(envId).status).toBe('CANCELLED');
  });
});
